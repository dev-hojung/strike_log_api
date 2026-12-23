import { Injectable, Logger } from '@nestjs/common';
import { AuthSessionService } from '../auth/auth-session.service';
import { DiscordNotifierService } from '../common/discord-notifier.service';
import { EmailService } from '../email/email.service';
import { GameRoomsService } from '../game-rooms/game-rooms.service';
import { ClubEventReminderService } from '../groups/club-event-reminder.service';
import { CreationRequestReminderService } from '../groups/creation-request-reminder.service';
import { TrialReminderService } from '../groups/trial-reminder.service';
import { SystemNoticesService } from '../system-notices/system-notices.service';
import { DeletedAccountTrialCleanupService } from '../users/deleted-account-trial-cleanup.service';
import { ScheduledJobId } from './job-schedule';

export interface JobExecutionResult {
  id: ScheduledJobId;
  ok: boolean;
  ms: number;
  error?: string;
}

interface JobHandler {
  run: () => Promise<unknown>;
  /**
   * 실패 시 Discord 오류 채널 제목. #564 이전 각 서비스 cron 래퍼(handle*)와 같은 제목을 쓴다.
   * J1·J5·J6·J7·game-rooms-sweep은 원래 함수 안에서 오류를 삼키므로 `{ rethrow: true }`로 불러
   * 실패가 여기까지 올라오게 한다(#564 QA: 러너 종료 코드·Railway 실행 기록에 실패로 남기기).
   */
  failureTitle: string;
}

/**
 * 예약 작업 1회 실행기 (#564).
 *
 * API 내부 실행(SchedulerBootstrap)과 Cron 러너(cron-runner.ts)가 같은 실행기를 쓴다.
 * - 작업 로직·중복 발송 방지 플래그는 각 서비스의 "한 번 실행하고 끝나는" 함수에 그대로 있다.
 * - execute()는 예외를 던지지 않는다. 실패하면 error 로그 + Discord 오류 알림(await)을 남기고
 *   { ok: false }를 돌려준다. 러너는 이 값으로 종료 코드를 정한다.
 */
@Injectable()
export class ScheduledJobExecutor {
  private readonly logger = new Logger(ScheduledJobExecutor.name);
  private readonly handlers: Record<ScheduledJobId, JobHandler>;

  constructor(
    clubEventReminder: ClubEventReminderService,
    creationRequestReminder: CreationRequestReminderService,
    trialReminder: TrialReminderService,
    authSession: AuthSessionService,
    deletedAccountTrialCleanup: DeletedAccountTrialCleanupService,
    email: EmailService,
    systemNotices: SystemNoticesService,
    gameRooms: GameRoomsService,
    private readonly discord: DiscordNotifierService,
  ) {
    this.handlers = {
      'club-event-reminder': {
        run: () => clubEventReminder.run(),
        failureTitle: 'Cron failed: club-event reminder',
      },
      'creation-request-reminder': {
        run: () => creationRequestReminder.run(),
        failureTitle: 'Cron failed: club creation request reminder',
      },
      'email-auth-purge': {
        run: () => email.purgeOldAuthRecords({ rethrow: true }),
        failureTitle: 'Cron failed: purgeOldAuthRecords',
      },
      'auth-session-cleanup': {
        run: () => authSession.cleanupExpired({ rethrow: true }),
        failureTitle: 'Cron failed: auth session cleanup',
      },
      'deleted-account-trial-purge': {
        run: () => deletedAccountTrialCleanup.purgeExpired(undefined, { rethrow: true }),
        failureTitle: 'Cron failed: deleted account trial purge',
      },
      'trial-reminder': {
        run: () => trialReminder.run(),
        failureTitle: 'Cron failed: handleDailyReminders',
      },
      'system-notice-daily': {
        run: () => systemNotices.runDailyBroadcasts({ rethrow: true }),
        failureTitle: 'Cron failed: runDailyBroadcasts',
      },
      'game-rooms-sweep': {
        run: () => gameRooms.sweepStale({ rethrow: true }),
        failureTitle: 'Cron failed: game-rooms sweep',
      },
    };
  }

  async execute(id: ScheduledJobId): Promise<JobExecutionResult> {
    const handler = this.handlers[id];
    const started = Date.now();
    try {
      await handler.run();
      return { id, ok: true, ms: Date.now() - started };
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.logger.error(`[${id}] job failed: ${error.message}`, error.stack);
      await this.discord.notifyError({
        source: 'cron',
        title: handler.failureTitle,
        message: error.message,
        stack: error.stack,
      });
      return { id, ok: false, ms: Date.now() - started, error: error.message };
    }
  }
}
