import { ScheduledJobExecutor } from './scheduled-job-executor.service';
import { SCHEDULED_JOB_IDS, ScheduledJobId } from './job-schedule';
import { runJobs, exitCodeOf, RunJobItem } from './cron-runner-cli';

const at = new Date('2026-12-24T00:00:00Z');
const items = (...ids: ScheduledJobId[]): RunJobItem[] =>
  ids.map((id) => ({ id, dueSlot: at, reason: 'manual' }));

/**
 * #564: 실행기 — 작업 id마다 기존 "한 번 실행하고 끝나는" 함수를 부르는지,
 * 실패하면 기존 제목으로 Discord 알림 1번(await) 후 ok:false를 돌려주는지.
 * 러너 경로(runJobs → executor.execute)로 각 작업을 1번씩 실행해 확인한다.
 */
describe('ScheduledJobExecutor (#564)', () => {
  const make = () => {
    const svc = {
      clubEventReminder: { run: jest.fn().mockResolvedValue(undefined) },
      creationRequestReminder: { run: jest.fn().mockResolvedValue(0) },
      trialReminder: { run: jest.fn().mockResolvedValue(undefined) },
      authSession: { cleanupExpired: jest.fn().mockResolvedValue(undefined) },
      deletedTrial: { purgeExpired: jest.fn().mockResolvedValue(0) },
      email: { purgeOldAuthRecords: jest.fn().mockResolvedValue(0) },
      systemNotices: { runDailyBroadcasts: jest.fn().mockResolvedValue(undefined) },
      gameRooms: { sweepStale: jest.fn().mockResolvedValue(0) },
      discord: { notifyError: jest.fn().mockResolvedValue(undefined) },
    };
    const executor = new ScheduledJobExecutor(
      svc.clubEventReminder as never,
      svc.creationRequestReminder as never,
      svc.trialReminder as never,
      svc.authSession as never,
      svc.deletedTrial as never,
      svc.email as never,
      svc.systemNotices as never,
      svc.gameRooms as never,
      svc.discord as never,
    );
    return { svc, executor };
  };

  const expectedCall: Record<ScheduledJobId, (s: ReturnType<typeof make>['svc']) => jest.Mock> = {
    'club-event-reminder': (s) => s.clubEventReminder.run,
    'creation-request-reminder': (s) => s.creationRequestReminder.run,
    'email-auth-purge': (s) => s.email.purgeOldAuthRecords,
    'auth-session-cleanup': (s) => s.authSession.cleanupExpired,
    'deleted-account-trial-purge': (s) => s.deletedTrial.purgeExpired,
    'trial-reminder': (s) => s.trialReminder.run,
    'system-notice-daily': (s) => s.systemNotices.runDailyBroadcasts,
    'game-rooms-sweep': (s) => s.gameRooms.sweepStale,
  };

  it.each(SCHEDULED_JOB_IDS.map((id) => [id]))('러너 경유 %s → 해당 함수 1번', async (id) => {
    const { svc, executor } = make();
    const results = await runJobs(items(id), 'manual', {
      jobTimeoutMs: 1000,
      totalBudgetMs: 10_000,
      execute: (j) => executor.execute(j),
      log: () => {},
    });
    expect(results[0].ok).toBe(true);
    const target = expectedCall[id](svc);
    expect(target).toHaveBeenCalledTimes(1);
    // 다른 작업 함수는 부르지 않는다
    for (const other of SCHEDULED_JOB_IDS.filter((o) => o !== id)) {
      if (expectedCall[other](svc) !== target)
        expect(expectedCall[other](svc)).not.toHaveBeenCalled();
    }
  });

  it('실패: 나머지 작업은 실행, 종료 코드 1, 기존 제목으로 Discord 알림 1번', async () => {
    const { svc, executor } = make();
    svc.clubEventReminder.run.mockRejectedValue(new Error('db down'));
    const results = await runJobs(items('club-event-reminder', 'email-auth-purge'), 'slot', {
      jobTimeoutMs: 1000,
      totalBudgetMs: 10_000,
      execute: (j) => executor.execute(j),
      log: () => {},
    });
    expect(results.map((r) => r.ok)).toEqual([false, true]);
    expect(exitCodeOf(results)).toBe(1);
    expect(svc.email.purgeOldAuthRecords).toHaveBeenCalledTimes(1);
    expect(svc.discord.notifyError).toHaveBeenCalledTimes(1);
    expect(svc.discord.notifyError).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'cron',
        title: 'Cron failed: club-event reminder',
        message: 'db down',
      }),
    );
  });

  it('체험판·생성 신청 재알림 실패 제목도 #564 이전 래퍼와 같다', async () => {
    const { svc, executor } = make();
    svc.trialReminder.run.mockRejectedValue(new Error('x'));
    svc.creationRequestReminder.run.mockRejectedValue(new Error('y'));
    await executor.execute('trial-reminder');
    await executor.execute('creation-request-reminder');
    const titles = svc.discord.notifyError.mock.calls.map((c: [{ title: string }]) => c[0].title);
    expect(titles).toEqual([
      'Cron failed: handleDailyReminders',
      'Cron failed: club creation request reminder',
    ]);
  });

  // QA #564 중간: 원래 오류를 삼키던 작업도 러너에서는 실패(exit 1)로 끝나야 한다.
  const rethrowArgs: Partial<Record<ScheduledJobId, unknown[]>> = {
    'email-auth-purge': [{ rethrow: true }],
    'auth-session-cleanup': [{ rethrow: true }],
    'deleted-account-trial-purge': [undefined, { rethrow: true }],
    'system-notice-daily': [{ rethrow: true }],
    'game-rooms-sweep': [{ rethrow: true }],
  };
  it.each(Object.entries(rethrowArgs))(
    '%s는 rethrow 옵션으로 부르고, 실패하면 ok:false·종료 코드 1·Discord 1번',
    async (id, args) => {
      const { svc, executor } = make();
      const target = expectedCall[id as ScheduledJobId](svc);
      expect((await executor.execute(id as ScheduledJobId)).ok).toBe(true);
      expect(target).toHaveBeenCalledWith(...args);
      target.mockRejectedValueOnce(new Error('db down'));
      const results = await runJobs(items(id as ScheduledJobId), 'slot', {
        jobTimeoutMs: 1000,
        totalBudgetMs: 10_000,
        execute: (j) => executor.execute(j),
        log: () => {},
      });
      expect(exitCodeOf(results)).toBe(1);
      expect(svc.discord.notifyError).toHaveBeenCalledTimes(1);
    },
  );
});
