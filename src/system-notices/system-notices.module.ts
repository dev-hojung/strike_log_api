import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { NotificationsModule } from '../notifications/notifications.module';
import { SystemNotice } from './entities/system-notice.entity';
import { SystemNoticesController } from './system-notices.controller';
import { SystemNoticesService } from './system-notices.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([SystemNotice]),
    NotificationsModule, // PushService 의존
  ],
  controllers: [SystemNoticesController],
  providers: [SystemNoticesService],
  // 매일 반복 공지 푸시를 예약 작업(#564 ScheduledJobsModule)에서 실행
  exports: [SystemNoticesService],
})
export class SystemNoticesModule {}
