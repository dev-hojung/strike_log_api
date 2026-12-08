import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

/**
 * 탈퇴한 계정의 클럽 무료 체험 기록 (#209, #208 통합).
 *
 * 탈퇴(`UsersService.deleteMe`) 후 같은 이메일로 다시 가입해 계정 체험 30일을 새로 받는 것을 막는다.
 * - 이메일 원문·user id·닉네임은 저장하지 않는다. `email_hash`는 HMAC-SHA256(키: DELETED_ACCOUNT_HASH_KEY) hex.
 * - 체험을 시작한 일반 계정만 남긴다(체험 미시작·플랫폼 관리자는 남기지 않음).
 * - 재가입 때는 값을 새 계정에 복사만 하고 행은 지우지 않는다(가입 직후 롤백돼도 기록이 남게).
 * - `deleted_at` + 보관 기간(365일)이 지나면 매일 04:40 파기 작업이 삭제한다.
 */
@Entity('deleted_account_trials')
export class DeletedAccountTrial {
  @PrimaryColumn({ type: 'char', length: 64 })
  email_hash: string;

  /** 탈퇴 시점의 users.club_trial_started_at */
  @Column({ type: 'timestamp' })
  trial_started_at: Date;

  /** 탈퇴 시점의 users.club_trial_expires_at */
  @Column({ type: 'timestamp' })
  trial_expires_at: Date;

  /** 마지막 탈퇴 시각. 보관 기간·파기 기준 */
  @Index('IDX_deleted_account_trials_deleted_at')
  @Column({ type: 'timestamp' })
  deleted_at: Date;
}
