import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  ManyToOne,
  JoinColumn,
} from 'typeorm';
import { User } from '../../users/entities/user.entity';

/**
 * 클럽 생성 신청 상태
 */
export enum CreationRequestStatus {
  PENDING = 'pending',
  APPROVED = 'approved',
  REJECTED = 'rejected',
  CANCELLED = 'cancelled',
}

/**
 * 반려 사유 (고정 선택지)
 */
export enum CreationRejectReason {
  INAPPROPRIATE_NAME = 'inappropriate_name',
  DUPLICATE = 'duplicate',
  INCOMPLETE_INFO = 'incomplete_info',
  OTHER = 'other',
}

/**
 * 클럽 생성 신청(기록) 엔티티.
 * #206 이후 새 요청은 클럽 생성과 같은 트랜잭션에서 `approved` 상태로 저장된다(생성 이력·24시간 제한 카운트용).
 * `pending`은 승인제 시절 남은 신청뿐이며, 승인 전까지 `groups` row가 없다.
 */
@Entity('group_creation_requests')
export class GroupCreationRequest {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: 'uuid' })
  requester_id: string;

  @Column({ length: 100 })
  name: string;

  @Column({ type: 'text', nullable: true })
  description: string | null;

  /**
   * 활동 지역 ("시/도 시/군/구"). 승인 시 Group으로 그대로 복사.
   */
  @Column({ type: 'varchar', length: 100, nullable: true })
  activity_region: string | null;

  @Column({ type: 'varchar', length: 500, nullable: true })
  cover_image_url: string | null;

  @Column({
    type: 'enum',
    enum: CreationRequestStatus,
    default: CreationRequestStatus.PENDING,
  })
  status: CreationRequestStatus;

  @Column({
    type: 'enum',
    enum: CreationRejectReason,
    nullable: true,
  })
  reject_reason: CreationRejectReason | null;

  /**
   * 승인 시 생성된 `groups.id`. 신청자가 바로 진입할 수 있게 추적.
   */
  @Column({ type: 'int', nullable: true })
  approved_group_id: number | null;

  /**
   * 미처리(PENDING) 신청 재알림을 마지막으로 보낸 시각 (#123).
   * 재알림 cron이 같은 건을 24시간에 최대 1회만 보내도록 사용한다.
   */
  @Column({ type: 'datetime', precision: 6, nullable: true })
  admin_reminded_at: Date | null;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'requester_id' })
  requester: User;

  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;
}
