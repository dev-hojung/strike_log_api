import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { ClubEvent, ClubEventStatus, LaneMode } from './entities/club-event.entity';
import { ClubEventParticipant } from './entities/club-event-participant.entity';
import { GroupMember } from './entities/group-member.entity';
import { Game } from '../games/entities/game.entity';
import { CreateClubEventDto } from './dto/create-club-event.dto';
import { UpdateClubEventDto } from './dto/update-club-event.dto';
import { AssignLanesDto } from './dto/assign-lanes.dto';
import { AddParticipantsDto } from './dto/add-participants.dto';
import { GroupsService } from './groups.service';

@Injectable()
export class ClubEventsService {
  constructor(
    @InjectRepository(ClubEvent)
    private readonly eventRepository: Repository<ClubEvent>,
    @InjectRepository(ClubEventParticipant)
    private readonly participantRepository: Repository<ClubEventParticipant>,
    @InjectRepository(GroupMember)
    private readonly memberRepository: Repository<GroupMember>,
    @InjectRepository(Game)
    private readonly gameRepository: Repository<Game>,
    @Inject(forwardRef(() => GroupsService))
    private readonly groupsService: GroupsService,
  ) {}

  // ── 권한 헬퍼 ────────────────────────────────────────────

  /** 호출자가 운영진(STAFF) 이상인지 검증. GroupsService에 위임. */
  private async assertStaffOrAbove(groupId: number, userId: string): Promise<void> {
    await this.groupsService.assertStaffOrAbove(groupId, userId);
  }

  /** 정기전이 해당 클럽 소속인지 확인하고 반환. */
  private async getEventOfGroup(eventId: number, groupId: number): Promise<ClubEvent> {
    const event = await this.eventRepository.findOne({
      where: { id: eventId, group_id: groupId },
    });
    if (!event) throw new NotFoundException('정기전을 찾을 수 없습니다.');
    return event;
  }

  // ── 정기전 CRUD ──────────────────────────────────────────

  /**
   * 정기전 생성. ADMIN 전용.
   * participantUserIds 가 있으면 즉시 참가자로 추가한다.
   */
  async createEvent(
    groupId: number,
    creatorId: string,
    dto: CreateClubEventDto,
  ): Promise<ClubEvent> {
    await this.assertStaffOrAbove(groupId, creatorId);

    const event = this.eventRepository.create({
      group_id: groupId,
      name: dto.name.trim(),
      event_date: dto.event_date,
      status: ClubEventStatus.SCHEDULED,
      lane_mode: null,
      game_target: dto.game_target ?? null,
      created_by: creatorId,
    });
    const saved = await this.eventRepository.save(event);

    // 초기 참가자 추가
    if (dto.participantUserIds && dto.participantUserIds.length > 0) {
      await this._addParticipants(saved.id, groupId, dto.participantUserIds);
    }

    return saved;
  }

  /**
   * 정기전 목록 조회. status 필터 지원.
   */
  async listEvents(groupId: number, status?: ClubEventStatus) {
    const where: Record<string, unknown> = { group_id: groupId };
    if (status) where.status = status;

    const events = await this.eventRepository.find({
      where,
      order: { event_date: 'DESC', created_at: 'DESC' },
    });

    // 참가자 수를 카운트해 함께 반환
    const counts = await Promise.all(
      events.map((e) => this.participantRepository.count({ where: { event_id: e.id } })),
    );

    return events.map((e, i) => ({ ...e, participant_count: counts[i] }));
  }

  /**
   * 정기전 상세 조회. 참가자 + 유저 정보 + 레인·팀 포함.
   */
  async getEvent(eventId: number, groupId: number) {
    const event = await this.getEventOfGroup(eventId, groupId);
    const participants = await this.participantRepository.find({
      where: { event_id: eventId },
      relations: ['user'],
      order: { lane_no: 'ASC' },
    });

    return {
      ...event,
      participants: participants.map((p) => ({
        user_id: p.user_id,
        nickname: p.user?.nickname ?? null,
        profile_image_url: p.user?.profile_image_url ?? null,
        lane_no: p.lane_no,
        team_no: p.team_no,
        handicap: p.handicap,
      })),
    };
  }

  /**
   * 정기전 수정 (이름/날짜/상태/목표게임수). ADMIN 전용.
   * completeEvent 로 완료 처리 시에는 status=completed 로 직접 patch 해도 된다.
   */
  async updateEvent(
    eventId: number,
    groupId: number,
    actorId: string,
    dto: UpdateClubEventDto,
  ): Promise<ClubEvent> {
    await this.assertStaffOrAbove(groupId, actorId);
    const event = await this.getEventOfGroup(eventId, groupId);

    if (dto.name !== undefined) event.name = dto.name.trim();
    if (dto.event_date !== undefined) event.event_date = dto.event_date;
    if (dto.game_target !== undefined) event.game_target = dto.game_target;

    if (dto.status !== undefined) {
      // 완료 전환 시 스냅샷 기록 로직은 completeEvent 로 분리하지만,
      // 단순 상태 변경(scheduled↔in_progress↔cancelled)도 여기서 처리한다.
      event.status = dto.status;
      if (dto.status === ClubEventStatus.COMPLETED) {
        // 완료 시 결과 집계를 별도 호출(completeEvent)로 처리 가능.
        // 여기서는 상태만 전환하고 스냅샷은 completeEvent 전용 메서드에서 처리한다.
      }
    }

    return this.eventRepository.save(event);
  }

  /**
   * 정기전 완료 처리. ADMIN 전용.
   * status 를 completed 로 변경하고, 참가자별 순위·평균 집계 결과를 함께 반환한다.
   * (스냅샷 저장 컬럼은 현재 엔티티에 없으므로 집계 결과를 응답에 포함하는 것으로 대신한다)
   */
  async completeEvent(eventId: number, groupId: number, actorId: string) {
    await this.assertStaffOrAbove(groupId, actorId);
    const event = await this.getEventOfGroup(eventId, groupId);

    if (event.status === ClubEventStatus.COMPLETED) {
      throw new BadRequestException('이미 완료된 정기전입니다.');
    }

    event.status = ClubEventStatus.COMPLETED;
    await this.eventRepository.save(event);

    // 완료 직후 결과 집계 반환 (호출자가 공유 등에 활용)
    return this.getEventResult(eventId, groupId);
  }

  // ── 참가자 관리 ──────────────────────────────────────────

  /**
   * 멤버 본인 참석 신청 (self-RSVP). 클럽 멤버이면 누구나 호출 가능.
   * 이미 참가 중이면 idempotent하게 성공.
   */
  async attendEvent(
    eventId: number,
    groupId: number,
    userId: string,
  ): Promise<{ ok: true }> {
    // 클럽 멤버 검증
    const member = await this.memberRepository.findOne({
      where: { group_id: groupId, user_id: userId },
    });
    if (!member) {
      throw new ForbiddenException('클럽 멤버만 참석 신청할 수 있습니다.');
    }

    await this.getEventOfGroup(eventId, groupId); // 404 체크

    // 이미 참가 중이면 idempotent하게 성공
    const existing = await this.participantRepository.findOne({
      where: { event_id: eventId, user_id: userId },
    });
    if (!existing) {
      const row = this.participantRepository.create({
        event_id: eventId,
        user_id: userId,
        lane_no: null,
        team_no: null,
        handicap: 0,
      });
      await this.participantRepository.save(row);
    }

    return { ok: true };
  }

  /**
   * 멤버 본인 참석 취소 (self-RSVP). 클럽 멤버이면 누구나 호출 가능.
   */
  async unattendEvent(
    eventId: number,
    groupId: number,
    userId: string,
  ): Promise<{ ok: true }> {
    // 클럽 멤버 검증
    const member = await this.memberRepository.findOne({
      where: { group_id: groupId, user_id: userId },
    });
    if (!member) {
      throw new ForbiddenException('클럽 멤버만 참석 취소할 수 있습니다.');
    }

    await this.getEventOfGroup(eventId, groupId); // 404 체크

    await this.participantRepository.delete({
      event_id: eventId,
      user_id: userId,
    });

    return { ok: true };
  }

  /**
   * 내부 참가자 추가 헬퍼. groupId 내 멤버인지 검증 후 삽입.
   */
  private async _addParticipants(
    eventId: number,
    groupId: number,
    userIds: string[],
  ): Promise<void> {
    if (userIds.length === 0) return;

    // 클럽 멤버 검증
    const members = await this.memberRepository.find({
      where: { group_id: groupId, user_id: In(userIds) },
    });
    const validIds = new Set(members.map((m) => m.user_id));
    const invalid = userIds.filter((id) => !validIds.has(id));
    if (invalid.length > 0) {
      throw new BadRequestException(
        `클럽 멤버가 아닌 사용자가 포함되어 있습니다: ${invalid.join(', ')}`,
      );
    }

    // 기존 참가자 제외하고 삽입 (중복 무시)
    const existing = await this.participantRepository.find({
      where: { event_id: eventId },
      select: ['user_id'],
    });
    const existingIds = new Set(existing.map((p) => p.user_id));
    const toAdd = userIds.filter((id) => !existingIds.has(id));

    if (toAdd.length === 0) return;

    const rows = toAdd.map((uid) =>
      this.participantRepository.create({
        event_id: eventId,
        user_id: uid,
        lane_no: null,
        team_no: null,
        handicap: 0,
      }),
    );
    await this.participantRepository.save(rows);
  }

  /**
   * 참가자 추가. ADMIN 전용.
   */
  async addParticipants(
    eventId: number,
    groupId: number,
    actorId: string,
    dto: AddParticipantsDto,
  ) {
    await this.assertStaffOrAbove(groupId, actorId);
    await this.getEventOfGroup(eventId, groupId); // 404 체크
    await this._addParticipants(eventId, groupId, dto.userIds);
    return this.getEvent(eventId, groupId);
  }

  /**
   * 참가자 제거. ADMIN 전용.
   */
  async removeParticipant(
    eventId: number,
    groupId: number,
    actorId: string,
    targetUserId: string,
  ): Promise<{ ok: true }> {
    await this.assertStaffOrAbove(groupId, actorId);
    await this.getEventOfGroup(eventId, groupId);

    const result = await this.participantRepository.delete({
      event_id: eventId,
      user_id: targetUserId,
    });
    if (result.affected === 0) {
      throw new NotFoundException('참가자를 찾을 수 없습니다.');
    }
    return { ok: true };
  }

  // ── 레인 배치 ────────────────────────────────────────────

  /**
   * 레인/팀 배치. ADMIN 전용.
   *
   * 방식:
   *  - random: 셔플 후 레인당 라운드로빈
   *  - balanced: 평균 내림차순 → 스네이크 드래프트 (레인 평균 합 균형)
   *  - team: 평균 내림차순 → 스네이크 팀 분배 + team_no 기록, 레인은 팀 내 라운드로빈
   *
   * 평균 없는 멤버는 클럽 평균으로 대입.
   */
  async assignLanes(
    eventId: number,
    groupId: number,
    actorId: string,
    dto: AssignLanesDto,
  ) {
    await this.assertStaffOrAbove(groupId, actorId);
    const event = await this.getEventOfGroup(eventId, groupId);

    const participants = await this.participantRepository.find({
      where: { event_id: eventId },
      select: ['user_id'],
    });
    if (participants.length === 0) {
      throw new BadRequestException('참가자가 없습니다. 먼저 참가자를 추가해주세요.');
    }

    const userIds = participants.map((p) => p.user_id);

    // 클럽 전체 게임에서 사용자별 평균 계산
    const allGames = await this.gameRepository.find({
      where: { user_id: In(userIds) },
      select: ['user_id', 'total_score'],
    });

    const statMap = new Map<string, { sum: number; count: number }>();
    for (const g of allGames) {
      const cur = statMap.get(g.user_id) ?? { sum: 0, count: 0 };
      cur.sum += g.total_score;
      cur.count++;
      statMap.set(g.user_id, cur);
    }

    // 클럽 평균 (전체 멤버 평균 — 평균 없는 신규 멤버 폴백용)
    let clubAvg = 0;
    {
      const allMemberGames = await this.gameRepository
        .createQueryBuilder('g')
        .innerJoin(GroupMember, 'm', 'm.user_id = g.user_id AND m.group_id = :gid', {
          gid: groupId,
        })
        .select('AVG(g.total_score)', 'avg')
        .getRawOne<{ avg: string | null }>();
      clubAvg = allMemberGames?.avg ? Math.round(Number(allMemberGames.avg)) : 0;
    }

    // 참가자별 평균 (없으면 클럽 평균 폴백)
    const withAvg: Array<{ user_id: string; avg: number }> = userIds.map((uid) => {
      const s = statMap.get(uid);
      const avg = s && s.count > 0 ? Math.round(s.sum / s.count) : clubAvg;
      return { user_id: uid, avg };
    });

    const laneCount = dto.laneCount;
    let assignments: Array<{ user_id: string; lane_no: number; team_no: number | null }> = [];

    if (dto.mode === LaneMode.RANDOM) {
      // 셔플 후 라운드로빈
      const shuffled = [...withAvg].sort(() => Math.random() - 0.5);
      assignments = shuffled.map((p, i) => ({
        user_id: p.user_id,
        lane_no: (i % laneCount) + 1,
        team_no: null,
      }));
    } else if (dto.mode === LaneMode.BALANCED) {
      // 스네이크 드래프트 — 평균 내림차순 후 좌→우, 우→좌 지그재그
      const sorted = [...withAvg].sort((a, b) => b.avg - a.avg);
      assignments = sorted.map((p, i) => {
        const round = Math.floor(i / laneCount);
        const pos = i % laneCount;
        const lane = round % 2 === 0 ? pos + 1 : laneCount - pos;
        return { user_id: p.user_id, lane_no: lane, team_no: null };
      });
    } else {
      // TEAM: 팀 수 = 레인 수, 스네이크로 팀 분배 후 팀 내 레인 라운드로빈
      const teamCount = laneCount;
      const sorted = [...withAvg].sort((a, b) => b.avg - a.avg);

      // 팀 배정 (스네이크)
      const teamAssigned = sorted.map((p, i) => {
        const round = Math.floor(i / teamCount);
        const pos = i % teamCount;
        const team = round % 2 === 0 ? pos + 1 : teamCount - pos;
        return { user_id: p.user_id, team_no: team };
      });

      // 팀별 레인 배정 (팀 번호 = 레인 번호)
      assignments = teamAssigned.map((p) => ({
        user_id: p.user_id,
        lane_no: p.team_no,
        team_no: p.team_no,
      }));
    }

    // 배치 결과 저장
    await Promise.all(
      assignments.map((a) =>
        this.participantRepository.update(
          { event_id: eventId, user_id: a.user_id },
          { lane_no: a.lane_no, team_no: a.team_no },
        ),
      ),
    );

    // lane_mode 갱신
    event.lane_mode = dto.mode;
    await this.eventRepository.save(event);

    return this.getEvent(eventId, groupId);
  }

  // ── 결과 집계 ────────────────────────────────────────────

  /**
   * 정기전 결과 집계. 참가자별/팀별 합계·평균·게임수·순위.
   * games where event_id = eventId 를 기반으로 집계.
   */
  async getEventResult(eventId: number, groupId: number) {
    const event = await this.getEventOfGroup(eventId, groupId);
    const participants = await this.participantRepository.find({
      where: { event_id: eventId },
      relations: ['user'],
    });

    // event_id 로 태깅된 게임 조회
    const games = await this.gameRepository.find({
      where: { event_id: eventId },
      select: ['user_id', 'total_score', 'club_rank'],
    });

    // 참가자별 집계
    const gamesByUser = new Map<string, number[]>();
    for (const g of games) {
      const arr = gamesByUser.get(g.user_id) ?? [];
      arr.push(g.total_score);
      gamesByUser.set(g.user_id, arr);
    }

    type ParticipantResult = {
      user_id: string;
      nickname: string | null;
      profile_image_url: string | null;
      lane_no: number | null;
      team_no: number | null;
      handicap: number;
      game_count: number;
      total_score: number;
      avg_score: number;
      rank: number;
    };

    const rows: ParticipantResult[] = participants.map((p) => {
      const scores = gamesByUser.get(p.user_id) ?? [];
      const total = scores.reduce((s, v) => s + v, 0);
      const avg = scores.length > 0 ? Number((total / scores.length).toFixed(1)) : 0;
      return {
        user_id: p.user_id,
        nickname: p.user?.nickname ?? null,
        profile_image_url: p.user?.profile_image_url ?? null,
        lane_no: p.lane_no,
        team_no: p.team_no,
        handicap: p.handicap,
        game_count: scores.length,
        total_score: total,
        avg_score: avg,
        rank: 0, // 아래에서 채움
      };
    });

    // 개인 순위: 게임 있는 멤버 우선, avg desc
    rows.sort((a, b) => {
      const aHas = a.game_count > 0 ? 1 : 0;
      const bHas = b.game_count > 0 ? 1 : 0;
      if (aHas !== bHas) return bHas - aHas;
      return b.avg_score - a.avg_score;
    });
    rows.forEach((r, i) => {
      r.rank = i + 1;
    });

    // 팀 집계 (팀전인 경우)
    let teamResults: Array<{
      team_no: number;
      game_count: number;
      total_score: number;
      avg_score: number;
      rank: number;
    }> | null = null;

    if (event.lane_mode === LaneMode.TEAM) {
      const teamMap = new Map<number, { total: number; count: number; games: number }>();
      for (const r of rows) {
        if (r.team_no == null) continue;
        const cur = teamMap.get(r.team_no) ?? { total: 0, count: 0, games: 0 };
        cur.total += r.total_score;
        cur.count++;
        cur.games += r.game_count;
        teamMap.set(r.team_no, cur);
      }
      const teams = Array.from(teamMap.entries()).map(([team_no, s]) => ({
        team_no,
        game_count: s.games,
        total_score: s.total,
        avg_score: s.count > 0 ? Number((s.total / s.count).toFixed(1)) : 0,
        rank: 0,
      }));
      teams.sort((a, b) => b.avg_score - a.avg_score);
      teams.forEach((t, i) => {
        t.rank = i + 1;
      });
      teamResults = teams;
    }

    return {
      event_id: event.id,
      event_name: event.name,
      event_date: event.event_date,
      status: event.status,
      lane_mode: event.lane_mode,
      participants: rows,
      teams: teamResults,
    };
  }
}
