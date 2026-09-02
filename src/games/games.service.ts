import {
  Injectable,
  NotFoundException,
  GoneException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { Game } from './entities/game.entity';
import { Frame } from './entities/frame.entity';
import { GroupMember } from '../groups/entities/group-member.entity';
import { Group, SubscriptionStatus } from '../groups/entities/group.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationType } from '../notifications/entities/notification.entity';
import { BadgesService, BadgeEvalContext } from '../badges/badges.service';
import { BADGE_BY_KEY } from '../badges/badge-catalog';
import { isPlatformAdmin } from '../common/admin';

@Injectable()
export class GamesService {
  constructor(
    @InjectRepository(Game)
    private readonly gameRepository: Repository<Game>,
    @InjectRepository(Frame)
    private readonly frameRepository: Repository<Frame>,
    @InjectRepository(GroupMember)
    private readonly groupMemberRepository: Repository<GroupMember>,
    @InjectRepository(Group)
    private readonly groupRepository: Repository<Group>,
    private readonly notificationsService: NotificationsService,
    private readonly badgesService: BadgesService,
  ) {}

  /**
   * 통계 조회 권한 검증.
   * - 본인 또는 플랫폼 관리자: 무조건 허용
   * - 둘 다 아니면 actor와 target이 같은 클럽 멤버인지 확인 (어떤 클럽이라도 공유)
   *
   * 클럽 기능의 자연스러운 확장: 같은 클럽 멤버끼리 서로의 통계를 비교할 수 있어야 한다.
   * 다른 곳(게임 상세 등)에는 적용하지 않고 통계 endpoint 전용.
   *
   * @throws ForbiddenException 공유 클럽이 없는 경우
   */
  async assertSelfOrAdminOrClubMate(
    actorId: string,
    targetId: string,
  ): Promise<void> {
    if (actorId === targetId) return;
    if (isPlatformAdmin(actorId)) return;

    const shared = await this.groupMemberRepository
      .createQueryBuilder('m1')
      .innerJoin(
        GroupMember,
        'm2',
        'm2.group_id = m1.group_id AND m2.user_id = :target',
        { target: targetId },
      )
      .where('m1.user_id = :actor', { actor: actorId })
      .getCount();

    if (shared === 0) {
      throw new ForbiddenException(
        '같은 클럽 멤버의 통계만 조회할 수 있습니다.',
      );
    }
  }

  /**
   * 클럽 게임 생성 허용 여부 검증.
   * 유저가 속한 모든 클럽이 EXPIRED면 GoneException.
   * 하나라도 TRIAL/ACTIVE면 허용.
   */
  private async _assertClubGameAllowed(user_id: string): Promise<void> {
    const memberships = await this.groupMemberRepository.find({
      where: { user_id },
    });
    if (memberships.length === 0) {
      // 클럽에 소속되지 않았는데 클럽 게임을 만들려는 경우: 서비스 레벨에서 막을지는
      // 기존 정책을 따름 (알림 전송만 누락됨). 여기서는 허용.
      return;
    }
    const groupIds = memberships.map((m) => m.group_id);
    const groups = await this.groupRepository.find({
      where: { id: In(groupIds) },
    });
    const hasActive = groups.some(
      (g) =>
        g.subscription_status === SubscriptionStatus.ACTIVE ||
        g.subscription_status === SubscriptionStatus.TRIAL,
    );
    if (!hasActive) {
      throw new GoneException(
        '소속된 모든 클럽의 체험판이 만료되어 새 클럽 게임을 생성할 수 없습니다.',
      );
    }
  }

  /**
   * 새로운 볼링 게임 기록 생성
   * 클럽 게임이면 해당 클럽 멤버 전원에게 알림을 보낸다.
   */
  async createGame(
    user_id: string,
    createData: {
      total_score: number;
      play_date?: Date;
      location?: string;
      frames?: Frame[];
      is_club_game?: boolean;
      is_bet_game?: boolean;
      room_id?: string | null;
      club_rank?: number | null;
      started_at?: string | null;
      ended_at?: string | null;
      series_id?: number | null;
      series_index?: number | null;
      event_id?: number | null;
    },
  ) {
    // 클럽 게임이면 체험판 만료 여부 확인: 유저가 속한 클럽 중 하나라도
    // active/trial이어야 허용. 전부 expired면 GoneException.
    if (createData.is_club_game) {
      await this._assertClubGameAllowed(user_id);
    }

    const game = this.gameRepository.create({
      user_id,
      total_score: createData.total_score,
      play_date: createData.play_date || new Date(),
      location: createData.location,
      frames: createData.frames,
      is_club_game: createData.is_club_game ?? false,
      is_bet_game: createData.is_bet_game ?? false,
      room_id: createData.room_id ?? null,
      club_rank: createData.club_rank ?? null,
      started_at: createData.started_at ? new Date(createData.started_at) : null,
      ended_at: createData.ended_at ? new Date(createData.ended_at) : null,
      series_id: createData.series_id ?? null,
      series_index: createData.series_index ?? null,
      event_id: createData.event_id ?? null,
    });
    const saved = await this.gameRepository.save(game);

    // 클럽 게임인 경우 같은 클럽 멤버들에게 알림 (비동기, 실패해도 게임 저장은 성공)
    if (createData.is_club_game) {
      this.notifyClubGameCreated(user_id, saved.id).catch((err) =>
        console.error('[Games] 클럽 게임 알림 전송 실패:', err),
      );
    }

    // 퍼펙트 게임(300점) 달성 시 같은 클럽 멤버 전원에게 알림.
    // 클럽 비가입자도 가능하지만 알림은 클럽원에게만 의미가 있으므로 클럽 가입자만 발송.
    if (saved.total_score >= 300) {
      this.notifyClubPerfectGame(user_id, saved.id).catch((err) =>
        console.error('[Games] 퍼펙트 게임 알림 전송 실패:', err),
      );
    }

    // 개인 최고 점수 갱신 알림 (비동기, 게임 저장 흐름과 격리)
    this.notifyIfNewBestScore(user_id, saved.id, saved.total_score).catch(
      (err) => console.error('[Games] 베스트 갱신 알림 전송 실패:', err),
    );

    // 배지 평가는 동기로 수행해 신규 키를 응답에 동봉(클라 모달 트리거).
    // 알림 발송은 평가 후 fire-and-forget.
    let newlyEarnedBadges: Array<{ key: string; name: string; description: string; category: string }> = [];
    try {
      const keys = await this.badgesService.checkAndAward(user_id, {
        savedGame: {
          id: saved.id,
          total_score: saved.total_score,
          frames: createData.frames,
          is_club_game: saved.is_club_game,
          club_rank: saved.club_rank,
        },
      });
      for (const key of keys) {
        const def = BADGE_BY_KEY.get(key);
        this.notificationsService
          .create({
            userId: user_id,
            type: NotificationType.BADGE_EARNED,
            title: '새 배지 획득!',
            body: def
              ? `${def.name} 배지를 획득했어요. ${def.description}`
              : `${key} 배지를 획득했어요.`,
            targetId: key,
          })
          .catch((err) =>
            console.error('[Games] 배지 알림 전송 실패:', err),
          );
      }
      newlyEarnedBadges = keys.map((k) => {
        const d = BADGE_BY_KEY.get(k);
        return {
          key: k,
          name: d?.name ?? k,
          description: d?.description ?? '',
          category: d?.category ?? '',
        };
      });
    } catch (err) {
      console.error('[Games] 배지 평가 실패:', err);
    }

    // Game 엔티티 + 신규 배지 메타데이터 동봉.
    return { ...saved, newly_earned_badges: newlyEarnedBadges };
  }

  /**
   * 배지 평가 + 신규 획득 시 알림 발송.
   * 시리즈 완료 훅에서도 호출되도록 public 노출.
   */
  async evaluateBadgesAndNotify(
    userId: string,
    context: BadgeEvalContext,
  ): Promise<void> {
    const newlyEarned = await this.badgesService.checkAndAward(userId, context);
    if (newlyEarned.length === 0) return;
    for (const key of newlyEarned) {
      const def = BADGE_BY_KEY.get(key);
      await this.notificationsService.create({
        userId,
        type: NotificationType.BADGE_EARNED,
        title: '새 배지 획득!',
        body: def
          ? `${def.name} 배지를 획득했어요. ${def.description}`
          : `${key} 배지를 획득했어요.`,
        targetId: key,
      });
    }
  }

  /**
   * 방금 저장한 게임이 사용자의 개인 최고점을 갱신했는지 검사하고, 그렇다면 알림 발송.
   * 첫 게임(이전 기록 없음)은 베스트로 보지 않는다.
   */
  private async notifyIfNewBestScore(
    userId: string,
    savedGameId: number,
    savedScore: number,
  ): Promise<void> {
    // 방금 저장한 게임을 제외한 이전 최고점 조회.
    const prevBestRow = await this.gameRepository
      .createQueryBuilder('g')
      .select('MAX(g.total_score)', 'max')
      .where('g.user_id = :userId', { userId })
      .andWhere('g.id != :savedGameId', { savedGameId })
      .getRawOne<{ max: number | null }>();

    const prevBest = prevBestRow?.max != null ? Number(prevBestRow.max) : null;

    // 첫 게임이거나 갱신이 아니면 알림 생략.
    if (prevBest == null) return;
    if (savedScore <= prevBest) return;

    await this.notificationsService.create({
      userId,
      type: NotificationType.NEW_BEST_SCORE,
      title: '새 베스트 점수 달성!',
      body: `이번 게임 ${savedScore}점으로 개인 최고 기록을 갱신했어요. (이전 ${prevBest}점)`,
      targetId: String(savedGameId),
    });
  }

  /**
   * 클럽 게임 생성 알림을 해당 클럽 멤버 전원(생성자 제외)에게 전송
   */
  private async notifyClubGameCreated(creatorId: string, gameId: number) {
    // 생성자가 속한 클럽 목록
    const creatorMemberships = await this.groupMemberRepository.find({
      where: { user_id: creatorId },
      relations: ['user', 'group'],
    });

    if (creatorMemberships.length === 0) return;

    const creatorNickname = creatorMemberships[0].user?.nickname ?? '알 수 없는 유저';

    for (const membership of creatorMemberships) {
      const clubMembers = await this.groupMemberRepository.find({
        where: { group_id: membership.group_id },
      });

      const recipientIds = clubMembers.map((m) => m.user_id).filter((id) => id !== creatorId);

      if (recipientIds.length === 0) continue;

      const clubName = membership.group?.name ?? '클럽';

      await this.notificationsService.createBulk(recipientIds, {
        type: NotificationType.CLUB_GAME_CREATED,
        title: '새로운 클럽 게임',
        body: `${creatorNickname}님이 ${clubName}에서 새 게임을 시작했습니다.`,
        targetId: String(gameId),
        actorId: creatorId,
        actorNickname: creatorNickname,
      });
    }
  }

  /**
   * 300점 퍼펙트 게임 달성 시 같은 클럽 멤버 전원에게 알림.
   * 본인은 제외. 다중 클럽 가입자는 클럽별로 한 번씩 발송 (UI에서 동일 게임 ID로 중복 표시 가능).
   */
  private async notifyClubPerfectGame(achieverId: string, gameId: number) {
    const memberships = await this.groupMemberRepository.find({
      where: { user_id: achieverId },
      relations: ['user', 'group'],
    });
    if (memberships.length === 0) return;
    const achieverNickname =
      memberships[0].user?.nickname ?? '클럽 멤버';

    for (const m of memberships) {
      const peers = await this.groupMemberRepository.find({
        where: { group_id: m.group_id },
      });
      const recipientIds = peers
        .map((p) => p.user_id)
        .filter((id) => id !== achieverId);
      if (recipientIds.length === 0) continue;

      const clubName = m.group?.name ?? '클럽';
      await this.notificationsService.createBulk(recipientIds, {
        type: NotificationType.CLUB_PERFECT_GAME,
        title: '퍼펙트 게임 달성! 🎳',
        body: `${achieverNickname}님이 ${clubName}에서 퍼펙트(300점)를 달성하셨습니다!`,
        targetId: String(gameId),
        actorId: achieverId,
        actorNickname: achieverNickname,
      });
    }
  }

  /**
   * 같은 방 코드(room_id)로 저장된 모든 참가자의 클럽 게임 기록 조회
   */
  async getClubGameByRoom(room_id: string) {
    const games = await this.gameRepository.find({
      where: { room_id, is_club_game: true },
      relations: ['user', 'frames'],
      order: { total_score: 'DESC', created_at: 'ASC' },
    });
    if (games.length === 0) {
      throw new NotFoundException('해당 방의 저장된 클럽 게임 기록이 없습니다.');
    }
    return games;
  }

  /**
   * 유저의 볼링 통계 정보 (평균, 최고 점수, 최근 10경기) 조회
   */
  async getUserStatistics(user_id: string, trendLimit = 10) {
    const safeTrend = Math.min(Math.max(Math.trunc(trendLimit) || 10, 1), 50);
    const allGames = await this.gameRepository.find({
      where: { user_id },
      order: { play_date: 'DESC', created_at: 'DESC' },
    });

    if (allGames.length === 0) {
      return {
        averageScore: 0,
        // 개인/클럽 분리 평균. 게임이 없으면 모두 0.
        personalAverageScore: 0,
        clubAverageScore: 0,
        personalGameCount: 0,
        clubGameCount: 0,
        highestScore: 0,
        highestScoreDate: null,
        recentTrend: [],
        monthlyTrend: { status: 'none' },
      };
    }

    const totalScoreSum = allGames.reduce((sum, game) => sum + game.total_score, 0);
    const averageScore = Math.round(totalScoreSum / allGames.length);

    // 개인 게임(is_club_game=false) / 클럽 게임(is_club_game=true) 분리 평균.
    const personalGames = allGames.filter((g) => !g.is_club_game);
    const clubGames = allGames.filter((g) => g.is_club_game);
    const personalAverageScore = personalGames.length > 0
      ? Math.round(
          personalGames.reduce((s, g) => s + g.total_score, 0) / personalGames.length,
        )
      : 0;
    const clubAverageScore = clubGames.length > 0
      ? Math.round(
          clubGames.reduce((s, g) => s + g.total_score, 0) / clubGames.length,
        )
      : 0;

    let highestScore = 0;
    let highestScoreDate: Date | null = null;
    allGames.forEach((game) => {
      if (game.total_score > highestScore) {
        highestScore = game.total_score;
        highestScoreDate = game.play_date;
      }
    });

    // 최근 N경기만 frames join (성능 위해 전체 allGames에 join하지 않음). N=trendLimit(기본 10, 최대 50).
    const recentGames = await this.gameRepository.find({
      where: { user_id },
      order: { play_date: 'DESC', created_at: 'DESC' },
      take: safeTrend,
      relations: ['frames'],
    });

    const recentTrend = recentGames
      .slice()
      .reverse()
      .map((game) => {
        const frames = game.frames ?? [];
        let strikes = 0, spares = 0, opens = 0;
        for (const frame of frames) {
          if (frame.frame_number <= 9) {
            if (frame.first_roll === 10) {
              strikes++;
            } else if (
              frame.first_roll != null &&
              frame.second_roll != null &&
              frame.first_roll + frame.second_roll === 10
            ) {
              spares++;
            } else {
              opens++;
            }
          } else {
            // 10프레임
            if (frame.first_roll === 10) {
              strikes++;
              if (frame.second_roll === 10) {
                strikes++;
                if (frame.third_roll === 10) {
                  strikes++;
                }
              } else if (frame.second_roll != null && frame.third_roll != null) {
                if (frame.second_roll + frame.third_roll === 10) {
                  spares++;
                } else {
                  opens++;
                }
              }
            } else if (
              frame.first_roll != null &&
              frame.second_roll != null &&
              frame.first_roll + frame.second_roll === 10
            ) {
              spares++;
              if (frame.third_roll === 10) {
                strikes++;
              }
            } else {
              opens++;
            }
          }
        }
        return { score: game.total_score, date: game.play_date, strikes, spares, opens };
      });

    const now = new Date();
    const currentMonth = now.getMonth();
    const currentYear = now.getFullYear();

    const lastMonth = currentMonth === 0 ? 11 : currentMonth - 1;
    const lastMonthYear = currentMonth === 0 ? currentYear - 1 : currentYear;

    const thisMonthGames = allGames.filter((game) => {
      const d = new Date(game.play_date);
      return d.getMonth() === currentMonth && d.getFullYear() === currentYear;
    });

    const lastMonthGames = allGames.filter((game) => {
      const d = new Date(game.play_date);
      return d.getMonth() === lastMonth && d.getFullYear() === lastMonthYear;
    });

    const thisMonthAvg =
      thisMonthGames.length > 0
        ? Math.round(
            thisMonthGames.reduce((sum, g) => sum + g.total_score, 0) / thisMonthGames.length,
          )
        : null;
    const lastMonthAvg =
      lastMonthGames.length > 0
        ? Math.round(
            lastMonthGames.reduce((sum, g) => sum + g.total_score, 0) / lastMonthGames.length,
          )
        : null;

    let monthlyTrend: Record<string, unknown>;

    if (thisMonthAvg !== null && lastMonthAvg !== null && lastMonthAvg > 0) {
      monthlyTrend = {
        status: 'both',
        currentMonthAvg: thisMonthAvg,
        lastMonthAvg: lastMonthAvg,
        percentage: parseFloat((((thisMonthAvg - lastMonthAvg) / lastMonthAvg) * 100).toFixed(1)),
        currentMonthGameCount: thisMonthGames.length,
      };
    } else if (thisMonthAvg !== null && lastMonthAvg === null) {
      monthlyTrend = {
        status: 'current_only',
        currentMonthAvg: thisMonthAvg,
        currentMonthGameCount: thisMonthGames.length,
      };
    } else if (thisMonthAvg === null && lastMonthAvg !== null) {
      monthlyTrend = {
        status: 'last_only',
        lastMonthAvg: lastMonthAvg,
      };
    } else {
      monthlyTrend = { status: 'none' };
    }

    return {
      averageScore,
      personalAverageScore,
      clubAverageScore,
      personalGameCount: personalGames.length,
      clubGameCount: clubGames.length,
      highestScore,
      highestScoreDate,
      recentTrend,
      monthlyTrend,
    };
  }

  /**
   * 볼링장(location)별 통계 집계.
   *
   * location은 free-text이므로 공백 정규화 + 소문자 통일로 그룹핑한다
   * ("강남 볼링장 " ↔ "강남볼링장 " 등 표기 흔들림 흡수). 표시명은 그룹 내
   * 가장 최근 표기를 사용한다. 비어있는 location은 "미지정" 버킷으로 분리.
   * 게임 수 내림차순 정렬.
   */
  async getCenterStats(user_id: string) {
    const games = await this.gameRepository.find({
      where: { user_id },
      select: { id: true, total_score: true, location: true, play_date: true },
      order: { play_date: 'DESC', created_at: 'DESC' },
    });

    const UNSPECIFIED = '미지정';
    const normalize = (loc: string | null): string =>
      (loc ?? '').replace(/\s+/g, ' ').trim();

    type Bucket = {
      center: string;
      gameCount: number;
      sum: number;
      highestScore: number;
      lastPlayed: Date | null;
    };
    const buckets = new Map<string, Bucket>();

    for (const g of games) {
      const display = normalize(g.location);
      const key = display === '' ? '__unspecified__' : display.toLowerCase();
      let b = buckets.get(key);
      if (!b) {
        // games가 play_date DESC 정렬이므로 first-seen 표기가 가장 최근 표기.
        b = {
          center: display === '' ? UNSPECIFIED : display,
          gameCount: 0,
          sum: 0,
          highestScore: 0,
          lastPlayed: null,
        };
        buckets.set(key, b);
      }
      b.gameCount += 1;
      b.sum += g.total_score;
      if (g.total_score > b.highestScore) b.highestScore = g.total_score;
      if (!b.lastPlayed || new Date(g.play_date) > new Date(b.lastPlayed)) {
        b.lastPlayed = g.play_date;
      }
    }

    return Array.from(buckets.values())
      .map((b) => ({
        center: b.center,
        gameCount: b.gameCount,
        averageScore: Math.round(b.sum / b.gameCount),
        highestScore: b.highestScore,
        lastPlayed: b.lastPlayed,
      }))
      .sort((a, b) => b.gameCount - a.gameCount);
  }

  /**
   * 최근 N개월(기본 6) 월별 평균 점수 + 게임 수.
   * 게임이 없는 달도 빈 버킷(averageScore=null, gameCount=0)으로 채워 그래프 연속성을 보장한다.
   * 오래된 → 최신 순으로 반환.
   */
  async getMonthlyAverages(user_id: string, months = 6) {
    const safeMonths = Math.min(Math.max(Math.trunc(months) || 6, 1), 24);
    const games = await this.gameRepository.find({
      where: { user_id },
      select: { id: true, total_score: true, play_date: true },
    });

    const map = new Map<string, { sum: number; count: number }>();
    for (const g of games) {
      const d = new Date(g.play_date);
      const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      const e = map.get(ym) ?? { sum: 0, count: 0 };
      e.sum += g.total_score;
      e.count += 1;
      map.set(ym, e);
    }

    const now = new Date();
    const out: {
      ym: string;
      averageScore: number | null;
      gameCount: number;
    }[] = [];
    for (let i = safeMonths - 1; i >= 0; i--) {
      // Date(y, m-i, 1)은 음수 월도 연도 롤오버로 정상 처리.
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      const e = map.get(ym);
      out.push({
        ym,
        averageScore: e && e.count > 0 ? Math.round(e.sum / e.count) : null,
        gameCount: e?.count ?? 0,
      });
    }
    return out;
  }

  /**
   * 최근 게임 1건 조회
   */
  async getRecentGame(user_id: string) {
    const game = await this.gameRepository.findOne({
      where: { user_id },
      order: { play_date: 'DESC', created_at: 'DESC' },
    });
    if (!game) {
      throw new NotFoundException('최근 게임 기록이 없습니다.');
    }
    return game;
  }

  /**
   * 내 게임 기록 목록 조회
   */
  async getMyGames(user_id: string) {
    return this.gameRepository.find({
      where: { user_id },
      order: { play_date: 'DESC', created_at: 'DESC' },
    });
  }

  /**
   * 특정 게임의 상세 정보(프레임 포함) 조회
   */
  async getGameDetail(id: number, user_id: string) {
    const game = await this.gameRepository.findOne({
      where: { id },
      relations: ['frames'],
    });

    if (!game) {
      throw new NotFoundException('해당 게임 기록을 찾을 수 없습니다.');
    }
    // 본인 / 플랫폼 어드민 / 공통 클럽 멤버이면 조회 허용. 그 외는 403.
    // (퍼펙트 알림 등으로 같은 클럽원의 게임 상세를 보러 오는 경우 지원)
    await this.assertSelfOrAdminOrClubMate(user_id, game.user_id);
    return game;
  }

  /**
   * 이번 달 프레임 통계 (스트라이크, 스페어, 오픈, 올커버 게임 수)
   */
  async getMonthlyFrameStats(user_id: string) {
    const now = new Date();
    const currentMonth = now.getMonth();
    const currentYear = now.getFullYear();

    const allGames = await this.gameRepository.find({
      where: { user_id },
      relations: ['frames'],
      order: { play_date: 'DESC' },
    });

    const thisMonthGames = allGames.filter((game) => {
      const d = new Date(game.play_date);
      return d.getMonth() === currentMonth && d.getFullYear() === currentYear;
    });

    let strikes = 0;
    let spares = 0;
    let opens = 0;
    let allCoverGames = 0;
    let perfectGames = 0;

    for (const game of thisMonthGames) {
      if (!game.frames || game.frames.length === 0) continue;

      let gameHasOpen = false;

      for (const frame of game.frames) {
        if (frame.frame_number <= 9) {
          if (frame.first_roll === 10) {
            strikes++;
          } else if (
            frame.first_roll != null &&
            frame.second_roll != null &&
            frame.first_roll + frame.second_roll === 10
          ) {
            spares++;
          } else {
            opens++;
            gameHasOpen = true;
          }
        } else {
          if (frame.first_roll === 10) {
            strikes++;
            if (frame.second_roll === 10) {
              strikes++;
              if (frame.third_roll === 10) {
                strikes++;
              }
            } else if (frame.second_roll != null && frame.third_roll != null) {
              if (frame.second_roll + frame.third_roll === 10) {
                spares++;
              } else {
                opens++;
                gameHasOpen = true;
              }
            }
          } else if (
            frame.first_roll != null &&
            frame.second_roll != null &&
            frame.first_roll + frame.second_roll === 10
          ) {
            spares++;
            if (frame.third_roll === 10) {
              strikes++;
            }
          } else {
            opens++;
            gameHasOpen = true;
          }
        }
      }

      // 퍼펙트 게임(300점)은 별도 카운트. 그 외 노 오픈 게임은 올커버.
      if (!gameHasOpen && game.frames.length >= 10) {
        if (game.total_score >= 300) {
          perfectGames++;
        } else {
          allCoverGames++;
        }
      }
    }

    return {
      strikes,
      spares,
      opens,
      perfectGames,
      allCoverGames,
      gameCount: thisMonthGames.length,
    };
  }

  /**
   * 볼링 특화 스킬 지표. 프레임 원본 투구 데이터로 계산한다.
   *
   * - 스페어 전환율: 스페어 기회(1구가 스트라이크가 아닌 프레임) 대비 성공률.
   *   볼러가 자기 실력을 판단할 때 에버리지 다음으로 보는 핵심 숫자.
   * - 어려운 스페어: 1구가 5핀 이하(= 5개 이상 남은) 상황의 처리율.
   *   핀 배치를 저장하지 않아 실제 스플릿 판정은 불가하므로 난이도 대용 지표.
   * - 1구 평균: 첫 투구 평균 핀 수(스트라이크 포함). 파워/정확도 지표.
   * - 더블/터키: 연속 스트라이크 2회/3회 발생 횟수.
   *
   * @param months 집계 기간(개월). 미지정 시 전체 기간.
   */
  async getSkillStats(user_id: string, months?: number) {
    const games = await this.gameRepository.find({
      where: { user_id },
      relations: ['frames'],
      order: { play_date: 'DESC' },
    });

    const since = months
      ? new Date(new Date().setMonth(new Date().getMonth() - months))
      : null;
    const target = since
      ? games.filter((g) => new Date(g.play_date) >= since)
      : games;

    let spareChances = 0; // 스페어 시도(1구 미스트라이크)
    let spareConverted = 0; // 그중 성공
    let hardChances = 0; // 1구 5핀 이하 → 5개 이상 남음
    let hardConverted = 0;
    let firstBallSum = 0;
    let firstBallCount = 0;
    let doubles = 0;
    let turkeys = 0;

    for (const game of target) {
      if (!game.frames?.length) continue;
      const frames = [...game.frames].sort(
        (a, b) => a.frame_number - b.frame_number,
      );

      // 연속 스트라이크: 투구 시퀀스로 환산해 10프레임 보너스까지 반영.
      const strikeSeq: boolean[] = [];

      for (const f of frames) {
        const isTenth = f.frame_number >= 10;

        if (f.first_roll != null) {
          firstBallSum += f.first_roll;
          firstBallCount++;
          strikeSeq.push(f.first_roll === 10);

          if (f.first_roll !== 10) {
            spareChances++;
            const converted =
              f.second_roll != null && f.first_roll + f.second_roll === 10;
            if (converted) spareConverted++;

            if (f.first_roll <= 5) {
              hardChances++;
              if (converted) hardConverted++;
            }
          }
        }

        // 10프레임 보너스 투구도 연속 스트라이크 판정에 포함.
        if (isTenth) {
          if (f.second_roll != null) strikeSeq.push(f.second_roll === 10);
          if (f.third_roll != null) strikeSeq.push(f.third_roll === 10);
        }
      }

      // 연속 구간 길이 n에서 더블 n-1개, 터키 n-2개가 나온다.
      let run = 0;
      for (const isStrike of strikeSeq) {
        if (isStrike) {
          run++;
          if (run >= 2) doubles++;
          if (run >= 3) turkeys++;
        } else {
          run = 0;
        }
      }
    }

    const rate = (num: number, den: number) =>
      den > 0 ? Math.round((num / den) * 1000) / 10 : null;

    return {
      gameCount: target.length,
      spareChances,
      spareConverted,
      spareConversionRate: rate(spareConverted, spareChances),
      hardSpareChances: hardChances,
      hardSpareConverted: hardConverted,
      hardSpareConversionRate: rate(hardConverted, hardChances),
      firstBallAverage:
        firstBallCount > 0
          ? Math.round((firstBallSum / firstBallCount) * 10) / 10
          : null,
      doubles,
      turkeys,
    };
  }
}
