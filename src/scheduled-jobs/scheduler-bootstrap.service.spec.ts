import { SchedulerRegistry } from '@nestjs/schedule';
import { SchedulerBootstrap } from './scheduler-bootstrap.service';
import { ScheduledJobExecutor } from './scheduled-job-executor.service';
import { resolveSchedulerMode } from './scheduler-mode';

/**
 * #564 T2 (F2): SCHEDULER_MODE에 따른 등록.
 * in_process 표현식은 #564 이전 각 서비스 @Cron 값과 같아야 한다 (git 4094c79 기준으로 고정).
 */
const LEGACY_CRONS: Record<string, { cron: string; timeZone?: string }> = {
  'club-event-reminder': { cron: '0 */10 * * * *' }, // club-event-reminder.service.ts @Cron('0 */10 * * * *')
  'creation-request-reminder': { cron: '0 0-23/1 * * *' }, // CronExpression.EVERY_HOUR
  'email-auth-purge': { cron: '0 0-23/1 * * *' }, // CronExpression.EVERY_HOUR
  'auth-session-cleanup': { cron: '0 30 4 * * *' },
  'deleted-account-trial-purge': { cron: '0 40 4 * * *' },
  'trial-reminder': { cron: '0 09 * * *' }, // CronExpression.EVERY_DAY_AT_9AM
  'system-notice-daily': { cron: '0 0 * * *', timeZone: 'UTC' },
};

describe('SchedulerBootstrap (#564)', () => {
  let registry: SchedulerRegistry;
  let executor: { execute: jest.Mock };
  let bootstrap: SchedulerBootstrap;

  beforeEach(() => {
    registry = new SchedulerRegistry();
    executor = { execute: jest.fn().mockResolvedValue({ ok: true }) };
    bootstrap = new SchedulerBootstrap(registry, executor as unknown as ScheduledJobExecutor);
  });

  afterEach(() => {
    for (const name of [...registry.getCronJobs().keys()]) registry.deleteCronJob(name);
  });

  it('in_process(기본): 7개를 #564 이전과 같은 이름·표현식·시간대로 등록한다', () => {
    const { mode, jobs } = bootstrap.register(undefined);
    expect(mode).toBe('in_process');
    expect(jobs.sort()).toEqual(Object.keys(LEGACY_CRONS).sort());
    for (const [name, { cron, timeZone }] of Object.entries(LEGACY_CRONS)) {
      const job = registry.getCronJob(name);
      expect(job.cronTime.source).toBe(cron);
      if (timeZone) expect(job.cronTime.timeZone).toBe(timeZone);
      // 시간대가 없던 작업은 프로세스 로컬(TZ)을 쓴다 — cron이 로컬 시간대로 채운다.
      expect(job.isActive).toBe(true);
    }
  });

  it('in_process 틱은 실행기로 그 작업을 실행한다', async () => {
    bootstrap.register('in_process');
    await registry.getCronJob('club-event-reminder').fireOnTick();
    expect(executor.execute).toHaveBeenCalledWith('club-event-reminder');
  });

  it('external: 아무것도 등록하지 않는다', () => {
    const { mode, jobs } = bootstrap.register('external');
    expect(mode).toBe('external');
    expect(jobs).toEqual([]);
    expect(registry.getCronJobs().size).toBe(0);
  });

  it('잘못된 값이면 경고 후 in_process (fail-safe)', () => {
    expect(resolveSchedulerMode('externl')).toEqual({
      mode: 'in_process',
      warning: expect.stringContaining('externl') as string,
    });
    expect(resolveSchedulerMode(' EXTERNAL ')).toEqual({ mode: 'external', warning: null });
    expect(bootstrap.register('bogus').jobs).toHaveLength(7);
  });
});
