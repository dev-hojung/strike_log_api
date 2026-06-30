import {
  Entity,
  PrimaryColumn,
  Column,
  ManyToOne,
  JoinColumn,
} from 'typeorm';
import { ClubEvent } from './club-event.entity';
import { User } from '../../users/entities/user.entity';

/**
 * 정기전 참가자 엔티티.
 *
 * 복합 PK (event_id, user_id).
 * 레인 배치 후 lane_no / team_no 가 채워진다.
 */
@Entity('club_event_participants')
export class ClubEventParticipant {
  @PrimaryColumn({ type: 'int' })
  event_id: number;

  @PrimaryColumn({ type: 'uuid' })
  user_id: string;

  @ManyToOne(() => ClubEvent, 'participants', { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'event_id' })
  event: ClubEvent;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'user_id' })
  user: User;

  /** 배정된 레인 번호. 배치 전은 null. */
  @Column({ type: 'int', nullable: true })
  lane_no: number | null;

  /** 팀전 시 팀 번호. 팀전 배치 전 또는 비팀전은 null. */
  @Column({ type: 'int', nullable: true })
  team_no: number | null;

  /** 핸디캡 점수. 기본 0. */
  @Column({ type: 'int', default: 0 })
  handicap: number;
}
