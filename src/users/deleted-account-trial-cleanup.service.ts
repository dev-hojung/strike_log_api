import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { DeletedAccountTrial } from './entities/deleted-account-trial.entity';
import {
  DELETED_ACCOUNT_TRIAL_RETENTION_MS,
  resolveDeletedAccountHashKey,
} from './deleted-account-hash';

/**
 * 탈퇴 계정 체험 기록 파기 (#209, #208 통합).
 * 매일 04:40 `deleted_at < now − 보관기간`인 행을 삭제한다(auth_sessions 정리 04:30과 겹치지 않게).
 * 키가 없어도 실행한다(키를 지운 뒤에도 남은 기록이 지워지게).
 * 실패해도 예외를 던지지 않고 error 로그만 남긴다(다음 날 다시 시도).
 */
@Injectable()
export class DeletedAccountTrialCleanupService implements OnModuleInit {
  private readonly logger = new Logger(DeletedAccountTrialCleanupService.name);

  constructor(
    @InjectRepository(DeletedAccountTrial)
    private readonly trials: Repository<DeletedAccountTrial>,
  ) {}

  /** 서버 시작 시 키가 없으면 경고를 1회 남긴다. */
  onModuleInit(): void {
    resolveDeletedAccountHashKey();
  }

  @Cron('0 40 4 * * *')
  async purgeExpired(now: Date = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - DELETED_ACCOUNT_TRIAL_RETENTION_MS);
    try {
      const res = await this.trials
        .createQueryBuilder()
        .delete()
        .from(DeletedAccountTrial)
        .where('deleted_at < :cutoff', { cutoff })
        .execute();
      const n = res.affected ?? 0;
      if (n) this.logger.log(`deleted_account_trials purged=${n}`);
      return n;
    } catch (e) {
      this.logger.error(`deleted_account_trials purge failed: ${(e as Error).message}`);
      return 0;
    }
  }
}
