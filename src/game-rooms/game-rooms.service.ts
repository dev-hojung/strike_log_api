import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, IsNull, LessThan, Repository } from 'typeorm';
import { DiscordNotifierService } from '../common/discord-notifier.service';

import { GroupMember } from '../groups/entities/group-member.entity';
import { Game } from '../games/entities/game.entity';
import {
  GameRoom,
  GameRoomMode,
  GameRoomStatus,
} from './entities/game-room.entity';
import { GameRoomParticipant } from './entities/game-room-participant.entity';

export interface RoomParticipant {
  nickname: string;
  score: number;
  strikes?: number;
  spares?: number;
  opens?: number;
}

export interface ParticipantStatsUpdate {
  strikes?: number;
  spares?: number;
  opens?: number;
}

export interface GameRoomState {
  roomId: string;
  hostId: string;
  status: GameRoomStatus;
  mode: GameRoomMode;
  betMemo: string | null;
  maxPlayers: number;
  /** 내기 팀전 여부 */
  teamMode: boolean;
  /** 팀 수 (2~3), 개인전이면 null */
  teamCount: number | null;
  participants: Record<
    string,
    RoomParticipant & { handicap?: number; teamNo?: number | null }
  >;
  createdAt: Date;
}

/** 팀전 결과 1팀 */
export interface TeamResult {
  teamNo: number;
  memberCount: number;
  /** 팀 점수 = 멤버 핸디 적용 점수 평균(반올림) */
  teamScore: number;
  rank: number;
  members: Array<{
    userId: string;
    nickname: string;
    score: number;
    handicap: number;
    adjustedScore: number;
  }>;
}

export interface FinishResult {
  rankings: Array<{
    userId: string;
    nickname: string;
    score: number;
    handicap: number;
    adjustedScore: number;
    rank: number;
  }>;
  /** 팀전이면 팀 순위, 아니면 null */
  teams: TeamResult[] | null;
}

/**
 * 클럽 게임 방 도메인 서비스.
 *
 * 영속화: game_rooms / game_room_participants 테이블.
 * 일시 disconnect는 participant 행을 즉시 지우지 않고 disconnected_at만 set하여
 * grace period 동안 재접속 허용. 정리 타이머(소켓 연결 중)·Cron 러너(연결 없음)가 만료된 행을 정리한다.
 */
@Injectable()
export class GameRoomsService {
  private readonly logger = new Logger(GameRoomsService.name);

  /** 일시 disconnect 후 자동 leave 까지 허용하는 grace period */
  static readonly DISCONNECT_GRACE_MS = 30 * 1000;
  /** Cron 러너가 끊긴 참가자를 정리하는 기준 (#564 QA 3차). API 타이머가 처리하지 못한 것만 맡는다 */
  static readonly RUNNER_STALE_PEER_MS = 2 * 60 * 1000;

  /** waiting 상태로 1시간 이상 방치된 방 자동 정리 */
  static readonly STALE_WAITING_ROOM_MS = 60 * 60 * 1000;

  /** finished/playing 상태로 6시간 이상 지난 방 정리 */
  static readonly STALE_FINISHED_ROOM_MS = 6 * 60 * 60 * 1000;

  constructor(
    @InjectRepository(GroupMember)
    private readonly groupMemberRepository: Repository<GroupMember>,
    @InjectRepository(GameRoom)
    private readonly roomRepository: Repository<GameRoom>,
    @InjectRepository(GameRoomParticipant)
    private readonly participantRepository: Repository<GameRoomParticipant>,
    @InjectRepository(Game)
    private readonly gameRepository: Repository<Game>,
    private readonly discord: DiscordNotifierService,
  ) {}

  async isClubUser(userId: string): Promise<boolean> {
    const count = await this.groupMemberRepository.count({
      where: { user_id: userId },
    });
    return count > 0;
  }

  /**
   * 새 방 생성. 호스트 1명을 participants에 함께 INSERT.
   * 코드 충돌 시 최대 5회 재시도.
   *
   * mode='club'은 클럽 가입자만 가능, mode='bet'은 누구나 가능.
   */
  async createRoom(
    userId: string,
    nickname: string,
    opts?: {
      mode?: GameRoomMode;
      betMemo?: string | null;
      maxPlayers?: number;
      teamMode?: boolean;
      teamCount?: number;
    },
  ): Promise<string> {
    const mode = opts?.mode ?? GameRoomMode.CLUB;
    if (mode === GameRoomMode.CLUB) {
      if (!(await this.isClubUser(userId))) {
        throw new UnauthorizedException(
          '클럽 유저만 클럽 게임 방을 생성할 수 있습니다.',
        );
      }
    }

    const maxPlayers = Math.min(
      Math.max(opts?.maxPlayers ?? 6, 2),
      6,
    );

    // 팀전은 내기 모드에서만. 팀 수는 2~3으로 클램프.
    const teamMode = mode === GameRoomMode.BET && opts?.teamMode === true;
    const teamCount = teamMode
      ? Math.min(Math.max(opts?.teamCount ?? 2, 2), 3)
      : null;

    for (let attempt = 0; attempt < 5; attempt++) {
      const id = this.generateRoomId();
      const exists = await this.roomRepository.findOne({ where: { id } });
      if (exists) continue;

      const room = this.roomRepository.create({
        id,
        host_id: userId,
        status: GameRoomStatus.WAITING,
        mode,
        bet_memo: mode === GameRoomMode.BET ? (opts?.betMemo ?? null) : null,
        max_players: maxPlayers,
        team_mode: teamMode,
        team_count: teamCount,
      });
      await this.roomRepository.save(room);

      await this.participantRepository.save(
        this.participantRepository.create({
          room_id: id,
          user_id: userId,
          nickname,
          score: 0,
        }),
      );
      return id;
    }
    throw new Error('방 ID 생성 실패 — 잠시 후 다시 시도해주세요.');
  }

  /**
   * 방 참가. 같은 사용자가 다시 들어오면 disconnected_at만 풀어준다(grace 재진입).
   * 신규 참가 시 정원 초과를 막기 위해 pessimistic write lock + transaction 사용.
   */
  async joinRoom(
    roomId: string,
    userId: string,
    nickname: string,
  ): Promise<void> {
    await this.roomRepository.manager.transaction(async (em) => {
      const room = await em.findOne(GameRoom, {
        where: { id: roomId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!room) {
        throw new Error('존재하지 않는 방입니다.');
      }
      if (room.status === GameRoomStatus.FINISHED) {
        throw new Error('이미 종료된 방입니다.');
      }

      const existing = await em.findOne(GameRoomParticipant, {
        where: { room_id: roomId, user_id: userId },
      });
      if (existing) {
        // 일시 disconnect 상태였다면 grace 해제 + 닉네임 갱신
        existing.disconnected_at = null;
        existing.nickname = nickname;
        await em.save(existing);
        return;
      }

      // 신규 참가 시 정원 체크 (lock 보유 중 count)
      const currentCount = await em.count(GameRoomParticipant, {
        where: { room_id: roomId },
      });
      if (currentCount >= room.max_players) {
        throw new Error('정원이 가득 찼습니다.');
      }

      await em.save(
        em.create(GameRoomParticipant, {
          room_id: roomId,
          user_id: userId,
          nickname,
          score: 0,
        }),
      );
    });
  }

  /**
   * 호스트만 가능. 게임 시작 전(status=waiting)까지만 핸디캡 수정 허용.
   */
  async updateHandicap(
    roomId: string,
    requesterId: string,
    targetUserId: string,
    handicap: number,
  ): Promise<void> {
    const room = await this.roomRepository.findOne({ where: { id: roomId } });
    if (!room) throw new Error('존재하지 않는 방입니다.');
    if (room.mode !== GameRoomMode.BET) {
      throw new Error('내기 모드 방에서만 핸디캡을 설정할 수 있습니다.');
    }
    if (room.host_id !== requesterId) {
      throw new Error('호스트만 핸디캡을 수정할 수 있습니다.');
    }
    if (room.status !== GameRoomStatus.WAITING) {
      throw new Error('게임 시작 후엔 핸디캡을 변경할 수 없습니다.');
    }
    const participant = await this.participantRepository.findOne({
      where: { room_id: roomId, user_id: targetUserId },
    });
    if (!participant) throw new Error('해당 참가자가 방에 없습니다.');

    participant.handicap = Math.max(-100, Math.min(100, Math.trunc(handicap)));
    await this.participantRepository.save(participant);
  }

  /**
   * 참가자별 자동 추천 핸디캡.
   * 룰: 참가자 중 최고 평균 점수 - 본인 평균 점수 (양수 = 더 받음).
   *     기록 없는 사용자는 0으로 처리.
   *     ±100 범위로 클램프.
   */
  async suggestHandicaps(
    roomId: string,
  ): Promise<Array<{ userId: string; suggestedHandicap: number; avg: number }>> {
    const participants = await this.participantRepository.find({
      where: { room_id: roomId },
    });
    if (participants.length === 0) return [];

    const stats = await Promise.all(
      participants.map(async (p) => {
        const row = await this.gameRepository
          .createQueryBuilder('g')
          .select('AVG(g.total_score)', 'avg')
          .where('g.user_id = :userId', { userId: p.user_id })
          .getRawOne<{ avg: string | null }>();
        return { userId: p.user_id, avg: Number(row?.avg ?? 0) };
      }),
    );
    const maxAvg = Math.max(...stats.map((s) => s.avg));
    return stats.map((s) => ({
      userId: s.userId,
      avg: s.avg,
      suggestedHandicap: Math.max(
        -100,
        Math.min(100, Math.round(maxAvg - s.avg)),
      ),
    }));
  }

  /**
   * 게임 종료 처리 + 핸디 적용 순위 계산.
   * roomState 그대로 두고 status만 finished로 전환 (cron이 6시간 후 정리).
   */
  async finishAndRank(roomId: string): Promise<FinishResult> {
    const room = await this.roomRepository.findOne({ where: { id: roomId } });
    if (!room) throw new Error('존재하지 않는 방입니다.');

    await this.setRoomStatus(roomId, GameRoomStatus.FINISHED);

    const participants = await this.participantRepository.find({
      where: { room_id: roomId },
      order: { joined_at: 'ASC' },
    });
    const isBet = room.mode === GameRoomMode.BET;
    const items = participants
      .map((p) => ({
        userId: p.user_id,
        nickname: p.nickname,
        score: p.score,
        handicap: isBet ? p.handicap : 0,
        adjustedScore: p.score + (isBet ? p.handicap : 0),
        teamNo: p.team_no,
      }))
      .sort((a, b) => b.adjustedScore - a.adjustedScore);

    // 개인 순위 (동점 공동 순위)
    let rank = 0;
    let lastScore: number | null = null;
    const rankings = items.map((item, idx) => {
      if (item.adjustedScore !== lastScore) {
        rank = idx + 1;
        lastScore = item.adjustedScore;
      }
      const { teamNo: _teamNo, ...rest } = item;
      return { ...rest, rank };
    });

    // 팀전이면 팀 집계 (팀 점수 = 멤버 핸디 적용 점수 평균, 반올림)
    let teams: TeamResult[] | null = null;
    if (isBet && room.team_mode) {
      const byTeam = new Map<number, typeof items>();
      for (const it of items) {
        if (it.teamNo == null) continue; // 미배정은 팀 집계 제외
        const arr = byTeam.get(it.teamNo) ?? [];
        arr.push(it);
        byTeam.set(it.teamNo, arr);
      }
      const rawTeams = Array.from(byTeam.entries()).map(([teamNo, members]) => {
        const sum = members.reduce((s, m) => s + m.adjustedScore, 0);
        const teamScore = Math.round(sum / members.length);
        return {
          teamNo,
          memberCount: members.length,
          teamScore,
          members: members
            .map((m) => ({
              userId: m.userId,
              nickname: m.nickname,
              score: m.score,
              handicap: m.handicap,
              adjustedScore: m.adjustedScore,
            }))
            .sort((a, b) => b.adjustedScore - a.adjustedScore),
        };
      });
      rawTeams.sort((a, b) => b.teamScore - a.teamScore);
      let trank = 0;
      let lastTeam: number | null = null;
      teams = rawTeams.map((t, idx) => {
        if (t.teamScore !== lastTeam) {
          trank = idx + 1;
          lastTeam = t.teamScore;
        }
        return { ...t, rank: trank };
      });
    }

    return { rankings, teams };
  }

  /**
   * 팀 배정 (호스트, 게임 시작 전, 내기 팀전 방만).
   * teamNo는 1..team_count 범위. null이면 배정 해제.
   */
  async assignTeam(
    roomId: string,
    requesterId: string,
    targetUserId: string,
    teamNo: number | null,
  ): Promise<void> {
    const room = await this.roomRepository.findOne({ where: { id: roomId } });
    if (!room) throw new Error('존재하지 않는 방입니다.');
    if (room.mode !== GameRoomMode.BET || !room.team_mode) {
      throw new Error('팀전 방에서만 팀을 배정할 수 있습니다.');
    }
    if (room.host_id !== requesterId) {
      throw new Error('호스트만 팀을 배정할 수 있습니다.');
    }
    if (room.status !== GameRoomStatus.WAITING) {
      throw new Error('게임 시작 후엔 팀을 변경할 수 없습니다.');
    }
    let normalized: number | null = null;
    if (teamNo != null) {
      const t = Math.trunc(teamNo);
      if (t < 1 || t > (room.team_count ?? 2)) {
        throw new Error('유효하지 않은 팀 번호입니다.');
      }
      normalized = t;
    }
    const participant = await this.participantRepository.findOne({
      where: { room_id: roomId, user_id: targetUserId },
    });
    if (!participant) throw new Error('해당 참가자가 방에 없습니다.');
    participant.team_no = normalized;
    await this.participantRepository.save(participant);
  }

  /**
   * 자동 팀 배정 (호스트, 시작 전). 참가자 평균 점수 내림차순 → 스네이크 분배로
   * 팀 실력 균형을 맞춘다 (정기전 TEAM 배치와 동일한 사상).
   */
  async autoAssignTeams(roomId: string, requesterId: string): Promise<void> {
    const room = await this.roomRepository.findOne({ where: { id: roomId } });
    if (!room) throw new Error('존재하지 않는 방입니다.');
    if (room.mode !== GameRoomMode.BET || !room.team_mode) {
      throw new Error('팀전 방에서만 팀을 배정할 수 있습니다.');
    }
    if (room.host_id !== requesterId) {
      throw new Error('호스트만 팀을 배정할 수 있습니다.');
    }
    if (room.status !== GameRoomStatus.WAITING) {
      throw new Error('게임 시작 후엔 팀을 변경할 수 없습니다.');
    }

    const teamCount = room.team_count ?? 2;
    const participants = await this.participantRepository.find({
      where: { room_id: roomId },
    });
    if (participants.length === 0) return;

    // 각 참가자 평균 점수 (기록 없으면 0)
    const withAvg = await Promise.all(
      participants.map(async (p) => {
        const row = await this.gameRepository
          .createQueryBuilder('g')
          .select('AVG(g.total_score)', 'avg')
          .where('g.user_id = :userId', { userId: p.user_id })
          .getRawOne<{ avg: string | null }>();
        return { p, avg: Number(row?.avg ?? 0) };
      }),
    );
    withAvg.sort((a, b) => b.avg - a.avg);

    // 스네이크: 0..teamCount-1, then teamCount-1..0, 반복
    for (let i = 0; i < withAvg.length; i++) {
      const cycle = Math.floor(i / teamCount);
      const posInCycle = i % teamCount;
      const teamIdx =
        cycle % 2 === 0 ? posInCycle : teamCount - 1 - posInCycle;
      withAvg[i].p.team_no = teamIdx + 1; // 1-based
    }
    await this.participantRepository.save(withAvg.map((w) => w.p));
  }

  /**
   * 팀전 시작 가능 여부 검증용: 모든 참가자가 팀 배정됐고, 각 팀에 최소 1명인지.
   * @returns 문제 없으면 null, 있으면 사용자 메시지.
   */
  async validateTeamsReady(roomId: string): Promise<string | null> {
    const room = await this.roomRepository.findOne({ where: { id: roomId } });
    if (!room || !room.team_mode) return null;
    const teamCount = room.team_count ?? 2;
    const participants = await this.participantRepository.find({
      where: { room_id: roomId },
    });
    const counts = new Array<number>(teamCount).fill(0);
    for (const p of participants) {
      if (p.team_no == null) {
        return '모든 참가자를 팀에 배정해야 시작할 수 있습니다.';
      }
      if (p.team_no >= 1 && p.team_no <= teamCount) {
        counts[p.team_no - 1] += 1;
      }
    }
    if (counts.some((c) => c === 0)) {
      return '각 팀에 최소 1명이 있어야 시작할 수 있습니다.';
    }
    return null;
  }

  /**
   * 점수/통계 업데이트. 참가자가 아니면 에러(silent fail 방지).
   */
  async updateScore(
    roomId: string,
    userId: string,
    score: number,
    stats?: ParticipantStatsUpdate,
  ): Promise<void> {
    const participant = await this.participantRepository.findOne({
      where: { room_id: roomId, user_id: userId },
    });
    if (!participant) {
      throw new Error('방에 참가 중이 아닙니다.');
    }
    participant.score = score;
    if (stats) {
      if (typeof stats.strikes === 'number') participant.strikes = stats.strikes;
      if (typeof stats.spares === 'number') participant.spares = stats.spares;
      if (typeof stats.opens === 'number') participant.opens = stats.opens;
    }
    participant.disconnected_at = null; // 활성 신호
    await this.participantRepository.save(participant);
  }

  async getRoomState(roomId: string): Promise<GameRoomState | undefined> {
    const room = await this.roomRepository.findOne({ where: { id: roomId } });
    if (!room) return undefined;
    const participants = await this.participantRepository.find({
      where: { room_id: roomId },
      order: { joined_at: 'ASC' },
    });
    const map: Record<
      string,
      RoomParticipant & { handicap?: number; teamNo?: number | null }
    > = {};
    for (const p of participants) {
      map[p.user_id] = {
        nickname: p.nickname,
        score: p.score,
        strikes: p.strikes ?? undefined,
        spares: p.spares ?? undefined,
        opens: p.opens ?? undefined,
        handicap: room.mode === GameRoomMode.BET ? p.handicap : undefined,
        teamNo: room.team_mode ? (p.team_no ?? null) : undefined,
      };
    }
    return {
      roomId: room.id,
      hostId: room.host_id,
      status: room.status,
      mode: room.mode,
      betMemo: room.bet_memo,
      maxPlayers: room.max_players,
      teamMode: room.team_mode,
      teamCount: room.team_count,
      participants: map,
      createdAt: room.created_at,
    };
  }

  /**
   * 사용자가 명시적으로 방에서 나감.
   * 호스트면 가장 먼저 들어온 다른 참가자에게 host 이전. 마지막 참가자면 방 삭제.
   * 방 행 잠금 → DELETE → SELECT remaining → host UPDATE 를 동일 트랜잭션 안에서 수행.
   * 방 행을 먼저 잠그는 순서는 joinRoom·leaveRoomIfAbandoned와 같다(#564 QA 3차, 잠금 순서 통일로 교착 예방).
   */
  async leaveRoom(roomId: string, userId: string): Promise<void> {
    await this.roomRepository.manager.transaction(async (em) => {
      const room = await this.lockRoom(em, roomId);
      await this.leaveInTx(em, room, roomId, userId);
    });
  }

  /**
   * Cron 러너(#564) 전용 퇴장 처리. 방 행을 잠근 뒤 다시 확인해서 아래를 모두 만족할 때만 leave한다.
   *  - 그 참가자가 아직 끊긴 상태이고 끊긴 시각이 cutoff보다 이르다
   *  - 같은 방에 연결된 참가자(disconnected_at IS NULL)가 한 명도 없다
   * 연결된 참가자가 있는 방은 API의 GameRoomsSweepTimer(30초)가 leave + roomStateUpdated broadcast를 맡는다.
   * 러너는 broadcast할 수 없으므로 그런 방을 건드리면 남은 참가자 화면이 갱신되지 않는다(QA #564 중간).
   * joinRoom도 같은 방 행을 pessimistic_write로 잠그므로, 재접속과 러너 정리가 겹치면 둘 중 하나가 먼저 끝난다:
   *  - 러너가 먼저 → 재접속한 사용자는 이미 정리된 상태를 joinRoom 뒤 broadcast로 받는다
   *  - 재접속이 먼저 → 러너는 연결된 참가자를 보고 건너뛴다
   * 반환값: leave했으면 true.
   */
  async leaveRoomIfAbandoned(roomId: string, userId: string, cutoff: Date): Promise<boolean> {
    return this.roomRepository.manager.transaction(async (em) => {
      const room = await this.lockRoom(em, roomId);
      const p = await em.findOne(GameRoomParticipant, {
        where: { room_id: roomId, user_id: userId },
      });
      if (!p || !p.disconnected_at) return false;
      if (new Date(p.disconnected_at).getTime() >= cutoff.getTime()) return false;
      const connected = await em.count(GameRoomParticipant, {
        where: { room_id: roomId, disconnected_at: IsNull() },
      });
      if (connected > 0) return false;
      await this.leaveInTx(em, room, roomId, userId);
      return true;
    });
  }

  private lockRoom(em: EntityManager, roomId: string): Promise<GameRoom | null> {
    return em.findOne(GameRoom, {
      where: { id: roomId },
      lock: { mode: 'pessimistic_write' },
    });
  }

  private async leaveInTx(
    em: EntityManager,
    room: GameRoom | null,
    roomId: string,
    userId: string,
  ): Promise<void> {
    await em.delete(GameRoomParticipant, {
      room_id: roomId,
      user_id: userId,
    });
    const remaining = await em.find(GameRoomParticipant, {
      where: { room_id: roomId },
      order: { joined_at: 'ASC' },
    });
    if (remaining.length === 0) {
      await em.delete(GameRoom, { id: roomId });
      return;
    }
    if (room && room.host_id === userId) {
      room.host_id = remaining[0].user_id;
      await em.save(room);
      this.logger.log(
        `host succession in room=${roomId}: → ${remaining[0].user_id}`,
      );
    }
  }

  /**
   * 일시 disconnect 표시. 즉시 leaveRoom하지 않고 grace period까지 대기.
   */
  async markDisconnected(roomId: string, userId: string): Promise<void> {
    await this.participantRepository.update(
      { room_id: roomId, user_id: userId },
      { disconnected_at: new Date() },
    );
  }

  async setRoomStatus(
    roomId: string,
    status: GameRoomStatus,
  ): Promise<GameRoom | null> {
    const room = await this.roomRepository.findOne({ where: { id: roomId } });
    if (!room) return null;
    room.status = status;
    return this.roomRepository.save(room);
  }

  // ─── Cleanup ──────────────────────────────────────────────
  //
  // 정리 작업 (#564에서 @Cron 30초 → 필요할 때만 실행으로 변경):
  //   1) grace period 지난 disconnected 참가자 leave (호스트 승계 / 빈 방 삭제)
  //   2) waiting 상태로 1시간 이상 방치된 방 삭제
  //   3) playing/finished 상태로 6시간 이상 지난 방 삭제
  //   4) 참가자 0명인 방 삭제
  // - 소켓 연결이 있을 때: gateway의 GameRoomsSweepTimer가 30초마다 1)+broadcast, 2~4)를 실행.
  // - 연결이 없을 때(서버 재시작·잠들기 뒤 남은 것): Cron 러너의 game-rooms-sweep이 10분마다
  //   sweepStale()로 1)~4)를 실행. broadcast할 수 없으므로 1)은 2분 넘게 끊겼고 방에 연결된 참가자가
  //   없는 경우만 처리한다 (leaveRoomIfAbandoned, 방 행 잠금 안에서 다시 확인).

  /**
   * 끊긴 시각이 cutoff보다 이른 참가자 목록 (기본 cutoff = 지금 - grace period).
   * gateway의 정리 타이머에서 leaveRoom + broadcast를 처리한다.
   */
  async getStalePeers(
    cutoff: Date = new Date(Date.now() - GameRoomsService.DISCONNECT_GRACE_MS),
  ): Promise<GameRoomParticipant[]> {
    return this.participantRepository.find({
      where: { disconnected_at: LessThan(cutoff) as unknown as Date },
    });
  }

  /**
   * 소켓 연결이 없을 때 쓰는 보조 정리 (#564, Cron 러너 game-rooms-sweep).
   * RUNNER_STALE_PEER_MS(2분)보다 오래 끊긴 참가자 중, 방에 연결된 참가자가 없는 경우만
   * leaveRoomIfAbandoned로 정리(broadcast 없음)한 뒤 오래된·빈 방을 지운다.
   * - 2분: API가 깨어 있으면 30초 타이머·마지막 정리(35초)가 먼저 처리하므로, 러너는 API가 처리하지 못한
   *   것(재시작·잠들기 뒤 남은 것)만 맡는다. 서로 다른 컨테이너 시계 차이에도 여유가 있다.
   * - 연결된 참가자가 있는 방은 건너뛴다(QA #564 중간: 러너가 먼저 leave하면 API가 broadcast하지 못함).
   * 참가자 1명 처리 실패는 건너뛰고 계속한다. 반환값은 leave 처리한 참가자 수.
   * opts.rethrow(예약 실행기, #564 QA): 방 정리가 실패했거나 leave 실패가 1건이라도 있으면
   * 끝까지 처리한 뒤 오류를 던져 러너가 실패(exit 1)로 기록하게 한다.
   */
  async sweepStale(opts: { rethrow?: boolean; now?: Date } = {}): Promise<number> {
    let left = 0;
    let skipped = 0;
    let leaveFailed = 0;
    let firstLeaveError = '';
    const cutoff = new Date(
      (opts.now ?? new Date()).getTime() - GameRoomsService.RUNNER_STALE_PEER_MS,
    );
    const stale = await this.getStalePeers(cutoff);
    for (const p of stale) {
      try {
        if (await this.leaveRoomIfAbandoned(p.room_id, p.user_id, cutoff)) left++;
        else skipped++;
      } catch (e) {
        leaveFailed++;
        firstLeaveError ||= (e as Error).message;
        this.logger.warn(`[sweepStale] leaveRoom failed: ${(e as Error).message}`);
      }
    }
    await this.cleanupStaleEntries(opts);
    if (left > 0 || skipped > 0) {
      this.logger.log(`[sweepStale] stale peers left=${left} skipped(active room)=${skipped}`);
    }
    if (opts.rethrow && leaveFailed > 0) {
      throw new Error(`[sweepStale] leaveRoom failed ${leaveFailed}건: ${firstLeaveError}`);
    }
    return left;
  }

  // opts.rethrow: 예약 실행기가 실패를 알 수 있게 오류를 다시 던진다(이때 Discord는 실행기가 보냄).
  // 게이트웨이 30초 타이머는 옵션 없이 불러 #564 이전처럼 로그·Discord만 남긴다.
  async cleanupStaleEntries(opts: { rethrow?: boolean } = {}): Promise<void> {
    try {
      const waitingCutoff = new Date(
        Date.now() - GameRoomsService.STALE_WAITING_ROOM_MS,
      );
      await this.roomRepository.delete({
        status: GameRoomStatus.WAITING,
        updated_at: LessThan(waitingCutoff) as unknown as Date,
      });

      const finishedCutoff = new Date(
        Date.now() - GameRoomsService.STALE_FINISHED_ROOM_MS,
      );
      await this.roomRepository
        .createQueryBuilder()
        .delete()
        .where('status != :waiting', { waiting: GameRoomStatus.WAITING })
        .andWhere('updated_at < :cutoff', { cutoff: finishedCutoff })
        .execute();

      // 빈 방(참가자 0명)이 어쩌다 남아 있으면 정리
      const orphanRooms = await this.roomRepository
        .createQueryBuilder('r')
        .leftJoin(GameRoomParticipant, 'p', 'p.room_id = r.id')
        .where('p.user_id IS NULL')
        .select('r.id', 'id')
        .getRawMany<{ id: string }>();
      if (orphanRooms.length > 0) {
        await this.roomRepository.delete(orphanRooms.map((r) => r.id));
      }
    } catch (err) {
      const error = err as Error;
      this.logger.error(`[cleanupStaleEntries] cron failed: ${error.message}`, error.stack);
      if (opts.rethrow) throw err;
      void this.discord.notifyError({
        source: 'cron',
        title: 'Cron failed: cleanupStaleEntries',
        message: error.message,
        stack: error.stack,
      });
    }
  }

  private generateRoomId(): string {
    return Math.random().toString(36).substring(2, 9);
  }
}
