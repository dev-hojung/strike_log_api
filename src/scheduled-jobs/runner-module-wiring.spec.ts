import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { TypeOrmModule } from '@nestjs/typeorm';
import { join } from 'path';
import { DiscordNotifierModule } from '../common/discord-notifier.module';
import { JobRunLedger } from './job-run-ledger.service';
import { ScheduledJobExecutor } from './scheduled-job-executor.service';
import { ScheduledJobsModule } from './scheduled-jobs.module';
import { markCronRunnerProcess, resetCronRunnerProcessForTest } from './runtime-role';

/**
 * #564: Cron 러너가 띄우는 모듈 그래프(ScheduledJobsModule)의 의존성 주입이 풀리는지 확인한다.
 * DB에는 접속하지 않는다(TypeORM manualInitialization). .env도 읽지 않는다(ignoreEnvFile).
 * CronRunnerModule과 같은 구성에서 ConfigModule·TypeORM 접속 옵션만 바꾼 것이다.
 */
@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
    TypeOrmModule.forRoot({
      type: 'mysql',
      manualInitialization: true,
      entities: [join(__dirname, '..') + '/**/*.entity{.ts,.js}'],
    }),
    DiscordNotifierModule,
    ScheduledJobsModule,
  ],
  providers: [JobRunLedger],
})
class RunnerWiringTestModule {}

describe('Cron 러너 모듈 구성 (#564)', () => {
  const saved = process.env.JWT_SECRET;
  beforeAll(() => {
    process.env.JWT_SECRET = 'test-secret';
    markCronRunnerProcess(); // GroupsService 부팅 backfill(DB 쿼리)을 건너뛰는지도 함께 확인
  });
  afterAll(() => {
    resetCronRunnerProcessForTest();
    if (saved === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = saved;
  });

  it('application context로 뜨고(HTTP 없음) 실행기를 꺼낼 수 있다', async () => {
    const app = await NestFactory.createApplicationContext(RunnerWiringTestModule, {
      logger: false,
    });
    try {
      expect(app.get(ScheduledJobExecutor)).toBeInstanceOf(ScheduledJobExecutor);
      expect(app.get(JobRunLedger)).toBeInstanceOf(JobRunLedger);
    } finally {
      await app.close();
    }
  });
});
