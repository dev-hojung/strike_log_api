import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

/**
 * 로그인 세션(기기 1대 = 행 1개). refresh 토큰 회전·폐기의 기준이 된다. (#124)
 *
 * - refresh 토큰 원문은 저장하지 않는다. SHA-256 hex 해시만 저장한다.
 * - access 토큰(v2)의 `sid` 클레임이 이 행의 `id`다.
 * - `user_id`는 FK가 아닌 일반 컬럼이다. `fcm_tokens` 와 같은 패턴으로
 *   회원 탈퇴(`UsersService.deleteMe`) 트랜잭션에서 직접 삭제한다.
 */
@Entity('auth_sessions')
export class AuthSession {
  @PrimaryColumn({ type: 'char', length: 36 })
  id: string;

  @Index('IDX_auth_sessions_user_id')
  @Column({ type: 'varchar', length: 255 })
  user_id: string;

  /** 현재 유효한 refresh 토큰의 SHA-256 hex */
  @Index('UQ_auth_sessions_current_token_hash', { unique: true })
  @Column({ type: 'char', length: 64 })
  current_token_hash: string;

  /** 직전 refresh 토큰 해시. 재시도 창 판정·재사용 감지에 쓴다. */
  @Index('IDX_auth_sessions_previous_token_hash')
  @Column({ type: 'char', length: 64, nullable: true })
  previous_token_hash: string | null;

  @Column({ type: 'datetime', precision: 6, nullable: true })
  rotated_at: Date | null;

  /** android / ios (선택) */
  @Column({ type: 'varchar', length: 16, nullable: true })
  platform: string | null;

  /** 레거시(7일) 토큰 교환 1회 제한용 해시 */
  @Index('UQ_auth_sessions_legacy_token_hash', { unique: true })
  @Column({ type: 'char', length: 64, nullable: true })
  legacy_token_hash: string | null;

  /** 절대 만료 기준 */
  @Column({ type: 'datetime', precision: 6 })
  created_at: Date;

  @Column({ type: 'datetime', precision: 6 })
  last_used_at: Date;

  @Column({ type: 'datetime', precision: 6 })
  idle_expires_at: Date;

  @Column({ type: 'datetime', precision: 6 })
  absolute_expires_at: Date;

  @Column({ type: 'datetime', precision: 6, nullable: true })
  revoked_at: Date | null;

  /** logout / reuse_detected / password_changed / password_reset / limit_exceeded / user_missing */
  @Column({ type: 'varchar', length: 32, nullable: true })
  revoke_reason: string | null;
}
