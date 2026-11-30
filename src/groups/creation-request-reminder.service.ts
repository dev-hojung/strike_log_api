import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, LessThanOrEqual, Repository } from 'typeorm';
import {
  CreationRequestStatus,
  GroupCreationRequest,
} from './entities/group-creation-request.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationType } from '../notifications/entities/notification.entity';
import { DiscordNotifierService } from '../common/discord-notifier.service';
import { platformAdminIds } from '../common/admin';

/**
 * 미처리 클럽 생성 신청 재알림 스케줄러 (#123).
 *
 * 매시 정각에 실행되어, 생성 후 24시간이 지났는데 아직 PENDING인 신청을
 * Discord 요약 1건 + 관리자 알림(알림함·FCM) 1건으로 다시 알린다.
 * 같은 신청은 `admin_reminded_at`으로 24시간에 최대 1회만 재알림한다.
 *
 * 중복 방지 (QA #123 지적 반영) — "먼저 선점, 그다음 발송":
 * 1) 후보 조회
 * 2) 행마다 조건부 UPDATE(`status=pending AND admin_reminded_at 이 조회 때와 같은 조건`)로
 *    `admin_reminded_at = now` 선점. affected=1 인 행만 이번 실행 몫이다.
 *    서버 인스턴스가 둘 이상이거나 배포 중 겹쳐 실행돼도 InnoDB 행 잠금으로
 *    한 인스턴스만 선점에 성공하므로 같은 건이 두 번 나가지 않는다.
 * 3) 선점한 건만 발송
 * 4) 어느 채널로도 전달되지 않았으면(Discord 실패·비활성 + 알림함 저장 실패)
 *    선점을 원래 값으로 되돌려 다음 정시에 다시 시도한다.
 *
 * 남는 한계: 2)와 3) 사이에 프로세스가 죽으면 그 건은 다음 24시간 주기까지 재알림이 빠진다
 * (신청 접수 시점 알림은 이미 나갔고, 관리자 화면 목록에는 남아 있음).
 *
 * 신청 상태는 절대 바꾸지 않는다 (자동 승인·반려 없음).
 */
@Injectable()
export class CreationRequestReminderService {
  private readonly logger = new Logger(CreationRequestReminderService.name);
  static readonly REMIND_AFTER_MS = 24 * 60 * 60 * 1000;

  constructor(
    @InjectRepository(GroupCreationRequest)
    private readonly creationRequestRepository: Repository<GroupCreationRequest>,
    private readonly notificationsService: NotificationsService,
    private readonly discord: DiscordNotifierService,
  ) {}

  @Cron(CronExpression.EVERY_HOUR)
  async handleHourly() {
    try {
      await this.run();
    } catch (err) {
      const error = err as Error;
      this.logger.error(
        `[handleHourly] cron failed: ${error.message}`,
        error.stack,
      );
      void this.discord.notifyError({
        source: 'cron',
        title: 'Cron failed: club creation request reminder',
        message: error.message,
        stack: error.stack,
      });
    }
  }

  /**
   * 테스트/수동 호출용 진입점. 실제로 재알림한 신청 수를 반환한다.
   */
  async run(now: Date = new Date()): Promise<number> {
    const cutoff = new Date(
      now.getTime() - CreationRequestReminderService.REMIND_AFTER_MS,
    );

    // (created_at <= cutoff) AND (admin_reminded_at IS NULL OR admin_reminded_at <= cutoff)
    const candidates = await this.creationRequestRepository.find({
      where: [
        {
          status: CreationRequestStatus.PENDING,
          created_at: LessThanOrEqual(cutoff),
          admin_reminded_at: IsNull(),
        },
        {
          status: CreationRequestStatus.PENDING,
          created_at: LessThanOrEqual(cutoff),
          admin_reminded_at: LessThanOrEqual(cutoff),
        },
      ],
      order: { created_at: 'ASC' },
    });
    if (candidates.length === 0) return 0;

    // 1) 선점: 조건부 UPDATE가 성공한 건만 이번 실행이 처리한다.
    const claimed: GroupCreationRequest[] = [];
    for (const c of candidates) {
      const res = await this.creationRequestRepository.update(
        {
          id: c.id,
          status: CreationRequestStatus.PENDING,
          admin_reminded_at:
            c.admin_reminded_at === null
              ? IsNull()
              : LessThanOrEqual(cutoff),
        },
        { admin_reminded_at: now },
      );
      if (res.affected === 1) claimed.push(c);
    }
    if (claimed.length === 0) {
      this.logger.log(
        `[CreationRequestReminder] 후보 ${candidates.length}건 모두 다른 실행이 선점 — 건너뜀`,
      );
      return 0;
    }

    this.logger.log(
      `[CreationRequestReminder] ${claimed.length} pending request(s) over 24h`,
    );

    // 2) Discord 요약 (실패해도 throw 하지 않음, 결과만 받음)
    let discordOk = false;
    try {
      discordOk = await this.discord.notifyClubCreationReminder(
        claimed.map((t) => ({ id: t.id, name: t.name, createdAt: t.created_at })),
        now,
      );
    } catch (err) {
      this.logger.warn(
        `[CreationRequestReminder] Discord 요약 실패: ${(err as Error).message}`,
      );
    }

    // 3) 관리자 알림함 + FCM (로그인 중일 때만 푸시 도달)
    let inboxOk = false;
    const admins = platformAdminIds();
    if (admins.length > 0) {
      try {
        await this.notificationsService.createBulk(admins, {
          type: NotificationType.CLUB_CREATION_REQUEST,
          title: `미처리 클럽 생성 신청 ${claimed.length}건`,
          body: '24시간 넘게 처리되지 않은 클럽 생성 신청이 있습니다.',
          targetId: String(claimed[0].id),
        });
        inboxOk = true;
      } catch (err) {
        this.logger.warn(
          `[CreationRequestReminder] 관리자 알림 저장 실패: ${(err as Error).message}`,
        );
      }
    }

    // 4) 아무 채널로도 전달되지 않았으면 선점을 되돌려 다음 정시에 재시도
    if (!discordOk && !inboxOk) {
      this.logger.warn(
        `[CreationRequestReminder] 전달 채널 없음 — ${claimed.length}건 선점 해제, 다음 정시 재시도`,
      );
      for (const c of claimed) {
        await this.creationRequestRepository.update(
          { id: c.id, admin_reminded_at: now },
          { admin_reminded_at: c.admin_reminded_at },
        );
      }
      return 0;
    }
    return claimed.length;
  }
}
