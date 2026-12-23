import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { CronJob } from 'cron';
import { inProcessJobSpecs } from './job-schedule';
import { ScheduledJobExecutor } from './scheduled-job-executor.service';
import { resolveSchedulerMode, SchedulerMode } from './scheduler-mode';

/**
 * API 내부 예약 작업 등록 (#564).
 *
 * - SCHEDULER_MODE=in_process(기본): job-schedule.ts의 inProcessCron 7개를 #564 이전 @Cron과 같은
 *   표현식·시간대로 SchedulerRegistry에 등록한다. 이름은 작업 id.
 * - SCHEDULER_MODE=external: 아무것도 등록하지 않는다 (Railway Cron 러너가 실행).
 * 부팅 로그 1줄: `[scheduler] mode=… jobs=n`.
 *
 * 등록한 CronJob은 ScheduleModule이 앱 종료(onApplicationShutdown) 때 함께 멈춘다.
 * Cron 러너(cron-runner.module.ts)는 이 provider를 넣지 않는다.
 */
@Injectable()
export class SchedulerBootstrap implements OnApplicationBootstrap {
  private readonly logger = new Logger(SchedulerBootstrap.name);

  constructor(
    private readonly registry: SchedulerRegistry,
    private readonly executor: ScheduledJobExecutor,
  ) {}

  onApplicationBootstrap(): void {
    this.register();
  }

  /** 등록한 작업 id 목록을 돌려준다 (테스트용으로 raw 값을 받을 수 있음). */
  register(rawMode: string | undefined = process.env.SCHEDULER_MODE): {
    mode: SchedulerMode;
    jobs: string[];
  } {
    const { mode, warning } = resolveSchedulerMode(rawMode);
    if (warning) this.logger.warn(warning);
    const jobs: string[] = [];
    if (mode === 'in_process') {
      for (const spec of inProcessJobSpecs()) {
        const job = CronJob.from({
          cronTime: spec.inProcessCron as string,
          onTick: () => void this.executor.execute(spec.id),
          start: true,
          ...(spec.timeZone ? { timeZone: spec.timeZone } : {}),
        });
        this.registry.addCronJob(spec.id, job);
        jobs.push(spec.id);
      }
    }
    this.logger.log(`[scheduler] mode=${mode} jobs=${jobs.length}`);
    return { mode, jobs };
  }
}
