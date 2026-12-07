import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, Index } from 'typeorm';

/**
 * 이메일 인증번호 저장 엔티티
 */
@Entity('email_auth')
@Index('IDX_email_auth_email', ['email'])
export class EmailAuth {
  @PrimaryGeneratedColumn()
  id: number;

  /**
   * 인증을 요청한 이메일 주소
   */
  @Column()
  email: string;

  /**
   * 발송된 6자리 인증 코드
   */
  @Column()
  code: string;

  /**
   * 인증 성공 여부 (회원가입 시 확인용)
   */
  @Column({ default: false })
  is_verified: boolean;

  /**
   * verify-otp 오답 횟수 (#171). OTP_MAX_FAILED_ATTEMPTS(5)에 닿으면 행을 지운다.
   * 마이그레이션 AddFailedAttemptsToEmailAuth(1808000000000)가 컬럼과 email 인덱스를 만든다.
   * ⚠ 이 마이그레이션 없이 배포하면 email_auth 조회·저장이 모두 실패한다(Unknown column).
   */
  @Column({ type: 'int', default: 0 })
  failed_attempts: number;

  /**
   * 생성일자 (이 값을 기준으로 만료시간 계산)
   */
  @CreateDateColumn()
  created_at: Date;
}
