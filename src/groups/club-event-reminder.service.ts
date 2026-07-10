import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThanOrEqual, MoreThanOrEqual, Repository } from 'typeorm';
import { ClubEvent, ClubEventStatus } from './entities/club-event.entity';
import { ClubEventParticipant } from './entities/club-event-participant.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationType } from '../notifications/entities/notification.entity';
import { DiscordNotifierService } from '../common/discord-notifier.service';

/**
 * 정기전 사전 알림 스케줄러.
 *
 * 10분마다 실행되어, 시작이 임박한(기본 60분 전) `scheduled` 정기전의
 * 참가자(RSVP 확정자) 전원에게 "곧 시작" 알림을 1회 발송한다.
 * 중복 발송은 `club_events.reminder_sent` 플래그로 방지한다.
 *
 * TZ 주의: event_date는 나이브 로컬 datetime(엔티티 규약, TZ 변환 없음)으로 저장된다.
 * 서버 로컬 시각(NOW())과 직접 비교하며, cron 주기(10분) 여유로 경계 오차를 흡수한다.
 */
@Injectable()
export class ClubEventReminderService {
  private readonly logger = new Logger(ClubEventReminderService.name);

  /** 시작 몇 분 전에 알림을 보낼지 (분). */
  private static readonly LEAD_MINUTES = 60;
  /** 이미 지난 정기전에 뒤늦게 알림 보내는 걸 막는 하한 (분). */
  private static readonly GRACE_PAST_MINUTES = 120;

  constructor(
    @InjectRepository(ClubEvent)
    private readonly eventRepository: Repository<ClubEvent>,
    @InjectRepository(ClubEventParticipant)
    private readonly participantRepository: Repository<ClubEventParticipant>,
    private readonly notificationsService: NotificationsService,
    private readonly discord: DiscordNotifierService,
  ) {}

  @Cron('0 */10 * * * *')
  async handleReminders() {
    try {
      await this.run();
    } catch (err) {
      const error = err as Error;
      this.logger.error(
        `[handleReminders] cron failed: ${error.message}`,
        error.stack,
      );
      void this.discord.notifyError({
        source: 'cron',
        title: 'Cron failed: club-event reminder',
        message: error.message,
        stack: error.stack,
      });
    }
  }

  /** 테스트/수동 호출용 진입점. cron 외부에서도 재사용 가능. */
  async run(): Promise<void> {
    const now = new Date();
    const windowEnd = new Date(
      now.getTime() + ClubEventReminderService.LEAD_MINUTES * 60_000,
    );
    const windowStart = new Date(
      now.getTime() - ClubEventReminderService.GRACE_PAST_MINUTES * 60_000,
    );

    // event_date(datetime 문자열)를 SQL BETWEEN으로 필터. reminder 미발송 + scheduled 만.
    const dueEvents = await this.eventRepository.find({
      where: {
        status: ClubEventStatus.SCHEDULED,
        reminder_sent: false,
        event_date: LessThanOrEqual(this._toSql(windowEnd)) as unknown as string,
      },
    });

    // MoreThanOrEqual를 별도 조건으로 두면 TypeORM find where 병합이 애매하므로
    // 하한(과거 grace)은 JS에서 필터.
    const targets = dueEvents.filter((e) => {
      const dt = new Date(e.event_date);
      return dt.getTime() >= windowStart.getTime();
    });

    this.logger.log(
      `[ClubEventReminder] scanning ${dueEvents.length} due, ${targets.length} in window`,
    );

    for (const event of targets) {
      const participants = await this.participantRepository.find({
        where: { event_id: event.id },
      });
      const userIds = participants.map((p) => p.user_id);

      if (userIds.length > 0) {
        await this.notificationsService.createBulk(userIds, {
          type: NotificationType.CLUB_EVENT_REMINDER,
          title: '정기전이 곧 시작됩니다',
          body: `"${event.name}" 정기전이 곧 시작됩니다. 준비해 주세요!`,
          // 앱에서 groupId:eventId 로 파싱해 정기전 상세로 이동.
          targetId: `${event.group_id}:${event.id}`,
        });
      }

      event.reminder_sent = true;
      await this.eventRepository.save(event);
      this.logger.log(
        `[ClubEventReminder] event #${event.id} "${event.name}" notified ${userIds.length} participants`,
      );
    }
    this.logger.log('[ClubEventReminder] done');
  }

  /** Date → 'YYYY-MM-DD HH:mm:ss' (나이브 로컬, event_date 저장 포맷과 일치). */
  private _toSql(d: Date): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    return (
      `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
      `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    );
  }
}
