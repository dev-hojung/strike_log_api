import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  OneToMany,
} from 'typeorm';
import type { GroupMember } from './group-member.entity';

/**
 * 구독/체험판 상태
 */
export enum SubscriptionStatus {
  TRIAL = 'trial',
  ACTIVE = 'active',
  EXPIRED = 'expired',
  CANCELLED = 'cancelled',
}

/**
 * 볼링 클럽(그룹) 엔티티
 */
@Entity('groups')
export class Group {
  @PrimaryGeneratedColumn()
  id: number;

  /**
   * 클럽 이름
   */
  @Column({ length: 100 })
  name: string;

  /**
   * 클럽 설명
   */
  @Column({ type: 'text', nullable: true })
  description: string;

  /**
   * 클럽 활동 지역 ("시/도 시/군/구" 단일 문자열, 예: "서울특별시 강남구").
   * 검색·필터링 용도. 클라이언트는 시/도·시/군/구 드롭다운 두 단계로 입력 후 합쳐 전송.
   */
  @Column({ type: 'varchar', length: 100, nullable: true })
  activity_region: string | null;

  /**
   * 클럽 대표(커버) 이미지
   */
  @Column({ nullable: true })
  cover_image_url: string;

  /**
   * 클럽 초대 코드 (대문자 영숫자, 혼동 문자 제외). 미발급 시 null.
   * 코드를 아는 사용자는 승인 없이 즉시 가입(1인 1클럽 정책은 유지).
   * 운영진(STAFF+)이 발급/회전. 회전 시 이전 코드 무효화.
   */
  @Column({ type: 'varchar', length: 12, nullable: true, unique: true })
  invite_code: string | null;

  /**
   * 소속 멤버 목록
   */
  @OneToMany('GroupMember', 'group', { cascade: true })
  members: GroupMember[];

  // ── 체험판/구독 ──
  /**
   * 현재 구독 상태. 체험판(trial) / 정식(active) / 만료(expired) / 해지(cancelled).
   * 관리자 계정이 생성한 클럽은 `active`로 고정.
   */
  @Column({
    type: 'enum',
    enum: SubscriptionStatus,
    default: SubscriptionStatus.TRIAL,
  })
  subscription_status: SubscriptionStatus;

  /**
   * 체험판 시작 시각. `active`로 시작한 클럽은 null.
   */
  @Column({ type: 'datetime', nullable: true })
  trial_started_at: Date | null;

  /**
   * 체험판 만료 시각. 보통 `trial_started_at + 30일`. active 클럽은 null.
   */
  @Column({ type: 'datetime', nullable: true })
  trial_expires_at: Date | null;

  /**
   * 체험 중간(잔여기간) 알림 전송 여부. cron에서 중복 발송 방지.
   */
  @Column({ type: 'boolean', default: false })
  reminder_mid_sent: boolean;

  /**
   * D-3 만료 예정 알림 전송 여부. cron에서 중복 발송 방지.
   */
  @Column({ type: 'boolean', default: false })
  reminder_d3_sent: boolean;

  /**
   * D-1 만료 예정 알림 전송 여부.
   */
  @Column({ type: 'boolean', default: false })
  reminder_d1_sent: boolean;

  /**
   * 만료 당일 알림 전송 여부.
   */
  @Column({ type: 'boolean', default: false })
  reminder_expired_sent: boolean;

  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;
}
