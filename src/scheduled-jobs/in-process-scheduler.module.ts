import { Module } from '@nestjs/common';
import { ScheduledJobsModule } from './scheduled-jobs.module';
import { SchedulerBootstrap } from './scheduler-bootstrap.service';

/**
 * API 프로세스 전용: SCHEDULER_MODE에 따라 예약 작업을 등록한다 (#564).
 * SchedulerRegistry는 AppModule의 ScheduleModule.forRoot()(global)에서 온다.
 */
@Module({
  imports: [ScheduledJobsModule],
  providers: [SchedulerBootstrap],
})
export class InProcessSchedulerModule {}
