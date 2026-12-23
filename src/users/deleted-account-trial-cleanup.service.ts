import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { DeletedAccountTrial } from './entities/deleted-account-trial.entity';
import {
  DELETED_ACCOUNT_HASH_KEY_ENV,
  DELETED_ACCOUNT_TRIALS_TABLE,
  DELETED_ACCOUNT_TRIAL_RETENTION_MS,
  isDeletedAccountTrialTableReady,
  resolveDeletedAccountHashKey,
  setDeletedAccountTrialTableReady,
} from './deleted-account-hash';

/**
 * 탈퇴 계정 체험 기록 파기 (#209, #208 통합).
 * 매일 04:40 `deleted_at < now − 보관기간`인 행을 삭제한다(auth_sessions 정리 04:30과 겹치지 않게).
 * 키가 없어도 실행한다(키를 지운 뒤에도 남은 기록이 지워지게).
 * 실패해도 예외를 던지지 않고 error 로그만 남긴다(다음 날 다시 시도).
 *
 * #209 QA 보완: 서버 시작 시 보관 테이블이 있는지 확인한다. 없으면(마이그레이션 미반영)
 * 보관·대조를 끄고 파기도 건너뛴다 → 키를 먼저 넣어도 탈퇴가 롤백되지 않고, 크론이 매일 error를 남기지 않는다.
 * 테이블이 없는 동안에는 크론이 돌 때마다 다시 확인해, 생기면 자동으로 켠다.
 */
@Injectable()
export class DeletedAccountTrialCleanupService implements OnModuleInit {
  private readonly logger = new Logger(DeletedAccountTrialCleanupService.name);

  constructor(
    @InjectRepository(DeletedAccountTrial)
    private readonly trials: Repository<DeletedAccountTrial>,
  ) {}

  /** 서버 시작 시: 키가 없으면 경고 1회, 보관 테이블 존재 여부 확정. */
  async onModuleInit(): Promise<void> {
    const key = resolveDeletedAccountHashKey();
    const ready = await this.refreshTableReady();
    if (!ready) {
      const msg =
        `${DELETED_ACCOUNT_TRIALS_TABLE} 테이블 없음 → 탈퇴 계정 체험 보관·대조를 끔 ` +
        `(마이그레이션 CreateDeletedAccountTrials 반영 필요, 탈퇴·가입은 정상 동작)`;
      // 키까지 넣은 상태라면 운영자가 켜려고 한 것이므로 error로 남긴다.
      if (key) this.logger.error(`${msg} [${DELETED_ACCOUNT_HASH_KEY_ENV} 설정됨]`);
      else this.logger.warn(msg);
    }
  }

  /** 보관 테이블이 실제로 있는지 확인해 전역 상태에 반영한다. DB 오류면 false(기능만 꺼짐). */
  async refreshTableReady(): Promise<boolean> {
    let ready = false;
    try {
      const qr = this.trials.manager.connection.createQueryRunner();
      try {
        ready = await qr.hasTable(DELETED_ACCOUNT_TRIALS_TABLE);
      } finally {
        await qr.release();
      }
    } catch (e) {
      this.logger.error(
        `${DELETED_ACCOUNT_TRIALS_TABLE} table check failed: ${(e as Error).message}`,
      );
      ready = false;
    }
    setDeletedAccountTrialTableReady(ready);
    return ready;
  }

  /** 매일 04:40 (주기: scheduled-jobs/job-schedule.ts `deleted-account-trial-purge`, #564) */
  // opts.rethrow: 예약 실행기(ScheduledJobExecutor)가 실패를 알 수 있게 오류를 다시 던진다 (#564 QA).
  async purgeExpired(now: Date = new Date(), opts: { rethrow?: boolean } = {}): Promise<number> {
    if (!isDeletedAccountTrialTableReady() && !(await this.refreshTableReady())) {
      return 0;
    }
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
      if (opts.rethrow) throw e;
      return 0;
    }
  }
}
