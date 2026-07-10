import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  ManyToOne,
  JoinColumn,
  OneToMany,
} from 'typeorm';
import { Group } from './group.entity';
import type { ClubEventParticipant } from './club-event-participant.entity';

/**
 * 정기전/모임 상태
 */
export enum ClubEventStatus {
  SCHEDULED = 'scheduled',
  IN_PROGRESS = 'in_progress',
  COMPLETED = 'completed',
  CANCELLED = 'cancelled',
}

/**
 * 레인/팀 배치 방식
 */
export enum LaneMode {
  RANDOM = 'random',
  BALANCED = 'balanced',
  TEAM = 'team',
}

/**
 * 클럽 정기전/모임 엔티티.
 *
 * 운영자(ADMIN)가 생성하며, 참가자 선택 → 레인 배치 → 게임 진행 → 완료 순서로 진행된다.
 * 완료 시 순위·평균 스냅샷이 저장된다.
 */
@Entity('club_events')
export class ClubEvent {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: 'int' })
  group_id: number;

  @ManyToOne(() => Group, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'group_id' })
  group: Group;

  /** 정기전 이름 (예: "6월 4주차 정모") */
  @Column({ length: 100 })
  name: string;

  /** 개최 일시 (나이브 로컬 datetime, TZ 변환 없음) */
  @Column({ type: 'datetime' })
  event_date: string;

  /** 진행 상태 */
  @Column({
    type: 'enum',
    enum: ClubEventStatus,
    default: ClubEventStatus.SCHEDULED,
  })
  status: ClubEventStatus;

  /** 배치 방식. 배치 전은 null. */
  @Column({ type: 'enum', enum: LaneMode, nullable: true })
  lane_mode: LaneMode | null;

  /** 목표 게임 수. null이면 미설정. */
  @Column({ type: 'int', nullable: true })
  game_target: number | null;

  /** 생성한 운영자 user_id */
  @Column({ type: 'uuid' })
  created_by: string;

  /**
   * 사전 알림(정기전 시작 임박) 발송 여부. cron에서 중복 발송 방지.
   * 참가자 전원에게 1회 발송 후 true로 마킹.
   */
  @Column({ type: 'boolean', default: false })
  reminder_sent: boolean;

  /** 참가자 목록 */
  @OneToMany('ClubEventParticipant', 'event', { cascade: true })
  participants: ClubEventParticipant[];

  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;
}
