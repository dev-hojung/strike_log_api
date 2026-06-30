import { Entity, Column, CreateDateColumn, ManyToOne, JoinColumn, PrimaryColumn } from 'typeorm';
import type { Group } from './group.entity';
import { User } from '../../users/entities/user.entity';

/**
 * 클럽 내 권한(역할) Enum
 *
 * 3단계 위계: OWNER(클럽장) > STAFF(운영진) > MEMBER(일반멤버)
 * - OWNER: 클럽당 정확히 1명. 인사(운영진 임명/해제), 소유권 이양, 클럽 삭제.
 * - STAFF: 다수 가능. 운영 전반(가입승인, 공지, 정기전, 일반멤버 추방).
 * - MEMBER: 기본 가입자.
 */
export enum GroupRole {
  OWNER = 'OWNER',
  STAFF = 'STAFF',
  MEMBER = 'MEMBER',
}

/**
 * 역할 위계 수치. 비교 연산에 사용.
 */
export const GROUP_ROLE_RANK: Record<GroupRole, number> = {
  [GroupRole.OWNER]: 3,
  [GroupRole.STAFF]: 2,
  [GroupRole.MEMBER]: 1,
};

/**
 * 클럽-사용자 연결 (가입) 관리 엔티티
 */
@Entity('group_members')
export class GroupMember {
  @PrimaryColumn()
  group_id: number;

  @PrimaryColumn({ type: 'uuid' })
  user_id: string;

  @ManyToOne('Group', 'members', { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'group_id' })
  group: Group;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'user_id' })
  user: User;

  /**
   * 멤버 권한 수준
   */
  @Column({ type: 'enum', enum: GroupRole, default: GroupRole.MEMBER })
  role: GroupRole;

  @CreateDateColumn()
  joined_at: Date;
}
