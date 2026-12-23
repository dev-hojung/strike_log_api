import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule, TypeOrmModuleOptions } from '@nestjs/typeorm';
import { DiscordNotifierModule } from './common/discord-notifier.module';
import { buildEnvFilePaths } from './common/runtime-env';
import { buildTypeOrmOptions } from './database/typeorm-options';
import { JobRunLedger } from './scheduled-jobs/job-run-ledger.service';
import { ScheduledJobsModule } from './scheduled-jobs/scheduled-jobs.module';

/**
 * Railway Cron 러너 전용 모듈 (#564). src/cron-runner.ts가 createApplicationContext로 띄운다.
 *
 * - HTTP·WebSocket을 열지 않는다 (application context라 어댑터가 없음).
 * - ScheduleModule·SchedulerBootstrap을 넣지 않는다 → 프로세스 안에 cron 타이머가 생기지 않는다.
 * - migrationsRun=false: 마이그레이션은 API만 적용한다 (배포 중 러너와 API가 동시에 적용하지 않게).
 * - 전역 가드·필터·Throttler는 HTTP 전용이라 넣지 않는다.
 * - JobRunLedger(실행 기록 scheduled_job_runs)는 러너만 쓴다. API는 이 테이블을 읽지도 쓰지도 않는다.
 */
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: buildEnvFilePaths(),
      cache: false,
    }),
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => buildCronRunnerTypeOrmOptions(configService),
    }),
    DiscordNotifierModule,
    ScheduledJobsModule,
  ],
  providers: [JobRunLedger],
})
export class CronRunnerModule {}

export function buildCronRunnerTypeOrmOptions(configService: ConfigService): TypeOrmModuleOptions {
  return buildTypeOrmOptions(configService, __dirname, {
    migrationsRun: false,
    // 러너는 작업을 순서대로 1개씩 돌리므로 연결이 많이 필요 없다.
    poolSize: 3,
  });
}
