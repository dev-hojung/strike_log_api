import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { UsersService } from './users.service';
import { UsersController } from './users.controller';
import { User } from './entities/user.entity';
import { FcmToken } from '../notifications/entities/fcm-token.entity';
import { AuthModule } from '../auth/auth.module';
import { EmailModule } from '../email/email.module';
import { DeletedAccountTrial } from './entities/deleted-account-trial.entity';
import { DeletedAccountTrialCleanupService } from './deleted-account-trial-cleanup.service';

@Module({
  // 계정 삭제 시 FK relation이 없는 FcmToken을 직접 정리하기 위해 함께 등록.
  // DeletedAccountTrial: 탈퇴 후 재가입 체험 중복 방지 기록 (#209, #208 통합)
  imports: [
    TypeOrmModule.forFeature([User, FcmToken, DeletedAccountTrial]),
    AuthModule,
    EmailModule, // 비밀번호 재설정 시 OTP 검증
  ],
  controllers: [UsersController],
  providers: [UsersService, DeletedAccountTrialCleanupService],
  // DeletedAccountTrialCleanupService: 예약 작업(#564 ScheduledJobsModule)에서 사용
  exports: [UsersService, DeletedAccountTrialCleanupService],
})
export class UsersModule {}
