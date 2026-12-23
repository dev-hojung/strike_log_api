import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { EmailModule } from '../email/email.module';
import { GameRoomsModule } from '../game-rooms/game-rooms.module';
import { GroupsModule } from '../groups/groups.module';
import { SystemNoticesModule } from '../system-notices/system-notices.module';
import { UsersModule } from '../users/users.module';
import { ScheduledJobExecutor } from './scheduled-job-executor.service';

/**
 * 예약 작업 실행기 모듈 (#564). API(AppModule)와 Cron 러너(CronRunnerModule)가 함께 쓴다.
 * DiscordNotifierModule은 @Global이라 따로 import하지 않는다.
 */
@Module({
  imports: [
    AuthModule,
    UsersModule,
    GroupsModule,
    EmailModule,
    GameRoomsModule,
    SystemNoticesModule,
  ],
  providers: [ScheduledJobExecutor],
  exports: [ScheduledJobExecutor],
})
export class ScheduledJobsModule {}
