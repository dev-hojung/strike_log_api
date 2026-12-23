import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  OnModuleInit,
  Inject,
  forwardRef,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, MoreThanOrEqual, Repository } from 'typeorm';
import { randomInt } from 'crypto';
import { Group, SubscriptionStatus } from './entities/group.entity';
import { GroupMember, GroupRole, GROUP_ROLE_RANK } from './entities/group-member.entity';
import { GroupJoinRequest, JoinRequestStatus } from './entities/group-join-request.entity';
import {
  GroupCreationRequest,
  CreationRequestStatus,
  CreationRejectReason,
} from './entities/group-creation-request.entity';
import { GroupAnnouncement } from './entities/group-announcement.entity';
import { Game } from '../games/entities/game.entity';
import { User } from '../users/entities/user.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationType } from '../notifications/entities/notification.entity';
import { BadgesService } from '../badges/badges.service';
import { UsersService } from '../users/users.service';
import { isPlatformAdmin } from '../common/admin';
import { DiscordNotifierService } from '../common/discord-notifier.service';
import { isCronRunnerProcess } from '../scheduled-jobs/runtime-role';

@Injectable()
export class GroupsService implements OnModuleInit {
  constructor(
    @InjectRepository(Group)
    private readonly groupRepository: Repository<Group>,
    @InjectRepository(GroupMember)
    private readonly groupMemberRepository: Repository<GroupMember>,
    @InjectRepository(GroupJoinRequest)
    private readonly joinRequestRepository: Repository<GroupJoinRequest>,
    @InjectRepository(GroupCreationRequest)
    private readonly creationRequestRepository: Repository<GroupCreationRequest>,
    @InjectRepository(GroupAnnouncement)
    private readonly announcementRepository: Repository<GroupAnnouncement>,
    @InjectRepository(Game)
    private readonly gameRepository: Repository<Game>,
    private readonly notificationsService: NotificationsService,
    private readonly badgesService: BadgesService,
    @Inject(forwardRef(() => UsersService))
    private readonly usersService: UsersService,
    private readonly discord: DiscordNotifierService,
  ) {}

  private readonly logger = new Logger(GroupsService.name);

  /**
   * 1인 1클럽 정책 검사용: 사용자가 어느 클럽이든 소속돼 있는지 (#169).
   */
  private async hasAnyMembership(userId: string): Promise<boolean> {
    const membership = await this.groupMemberRepository.findOne({
      where: { user_id: userId },
    });
    return !!membership;
  }

  /**
   * 1인 1클럽 동시성 보호 (#169 QA): 멤버십을 새로 만드는 구간을 사용자 단위로 직렬화한다.
   *
   * 트랜잭션 안에서 `users` row를 `SELECT … FOR UPDATE`로 잠근 뒤 `work`를 실행한다.
   * 같은 사용자에 대한 생성 승인·가입 승인·초대 코드 가입이 동시에 들어와도
   * 두 번째 요청은 첫 번째 커밋 뒤에 소속 검사를 하므로 409로 막힌다.
   * (MySQL REPEATABLE READ: 스냅샷은 잠금 획득 뒤 첫 일반 SELECT 시점에 만들어진다.)
   *
   * 주의: `work` 안에서는 다른 커넥션으로 같은 users row를 수정하는 호출
   * (예: usersService.ensureClubTrialStarted)을 하면 잠금 대기에 걸린다 → 커밋 뒤에 호출한다.
   */
  private async withMembershipLock<T>(
    userId: string,
    work: (manager: EntityManager) => Promise<T>,
  ): Promise<T> {
    return this.groupMemberRepository.manager.transaction(async (manager) => {
      await manager.findOne(User, {
        where: { id: userId },
        lock: { mode: 'pessimistic_write' },
      });
      return work(manager);
    });
  }

  /** 트랜잭션 안 소속 검사 (#169 QA). */
  private async hasAnyMembershipTx(manager: EntityManager, userId: string): Promise<boolean> {
    const membership = await manager.findOne(GroupMember, { where: { user_id: userId } });
    return !!membership;
  }

  /**
   * 멤버 row 저장. 유니크 충돌(ER_DUP_ENTRY)은 정책 409 문구로 바꾼다 (#169 QA).
   * 현재는 PK(group_id, user_id) 충돌만 해당하고, `group_members.user_id` 유니크 제약이
   * 추가되면(대표 확인 필요) 잠금을 거치지 않은 경로의 다중 소속도 같은 409로 막힌다.
   */
  private async insertMemberOrConflict(
    manager: EntityManager,
    member: GroupMember,
    conflictMessage: string,
  ): Promise<void> {
    try {
      await manager.save(GroupMember, member);
    } catch (e: unknown) {
      const err = e as { code?: string; errno?: number; driverError?: { code?: string } } | null;
      if (
        err?.code === 'ER_DUP_ENTRY' ||
        err?.errno === 1062 ||
        err?.driverError?.code === 'ER_DUP_ENTRY'
      ) {
        throw new ConflictException(conflictMessage);
      }
      throw e;
    }
  }

  // ---------- 클럽 생성 (#206: 승인제 → 즉시 생성) ----------

  /** 24시간 안에 일반 유저가 자동 생성할 수 있는 최대 클럽 수 (#206 D8, 남용 방지) */
  static readonly DAILY_CREATION_LIMIT = 2;
  private static readonly DAILY_LIMIT_WINDOW_MS = 24 * 60 * 60 * 1000;

  private static readonly ONE_CLUB_CONFLICT =
    '이미 가입된 클럽이 있어 새 클럽을 만들 수 없습니다. 먼저 탈퇴 후 시도해주세요.';

  /** 클럽 무료 체험 기간 (계정당 1회, #207) */
  static readonly CLUB_TRIAL_MS = 30 * 24 * 60 * 60 * 1000;

  /** #207 P2-E2: 계정 체험이 끝난 유저의 즉시 생성 차단 문구 */
  static readonly TRIAL_EXPIRED_CREATE_MESSAGE =
    '클럽 무료 체험(계정당 30일)이 이미 끝나 새 클럽을 만들 수 없어요. 계속 이용하려면 문의해주세요.';

  /** #207 D2: 관리자 승인 경로에서 신청자 계정 체험이 끝난 경우 (club_trial_expired 코드 없음) */
  static readonly TRIAL_EXPIRED_APPROVE_MESSAGE =
    '신청자의 클럽 무료 체험이 이미 끝나 승인할 수 없습니다. 신청을 반려해주세요.';

  /** 즉시 생성 차단 응답. ClubAccessGuard와 같은 형태라 앱이 체험 만료 다이얼로그를 띄운다. */
  private static trialExpiredForCreate(): ForbiddenException {
    return new ForbiddenException({
      statusCode: 403,
      message: GroupsService.TRIAL_EXPIRED_CREATE_MESSAGE,
      code: 'club_trial_expired',
    });
  }

  private static trialExpiredForApprove(): ConflictException {
    return new ConflictException(GroupsService.TRIAL_EXPIRED_APPROVE_MESSAGE);
  }

  /**
   * #207: 새 클럽이 물려받을 계정 단위 체험 창을 정한다 (users row 잠금 트랜잭션 안에서 호출).
   * - 계정 체험이 아직 없으면 지금 시작(now, now+30일)을 같은 트랜잭션에서 기록 → startedNow=true
   * - 계정 체험이 끝났으면(expires <= now, hasActiveClubAccess의 `> now`와 같은 경계) 'expired'
   * - 진행 중이면 계정 값을 그대로 쓴다 → 클럽을 지우고 다시 만들어도 만료일이 늘지 않는다
   * usersService를 부르지 않는다 (다른 커넥션 → 잠금 대기, withMembershipLock 주석 참고).
   */
  private async resolveOwnerTrialWindow(
    manager: EntityManager,
    userId: string,
  ): Promise<{ startedAt: Date; expiresAt: Date; startedNow: boolean } | 'expired'> {
    const user = await manager.findOne(User, { where: { id: userId } });
    if (!user) throw new NotFoundException('유저를 찾을 수 없습니다.');

    if (!user.club_trial_started_at || !user.club_trial_expires_at) {
      const now = new Date();
      user.club_trial_started_at = now;
      user.club_trial_expires_at = new Date(now.getTime() + GroupsService.CLUB_TRIAL_MS);
      await manager.save(User, user);
      return {
        startedAt: user.club_trial_started_at,
        expiresAt: user.club_trial_expires_at,
        startedNow: true,
      };
    }
    if (user.club_trial_expires_at.getTime() <= Date.now()) return 'expired';
    return {
      startedAt: user.club_trial_started_at,
      expiresAt: user.club_trial_expires_at,
      startedNow: false,
    };
  }

  /**
   * 클럽 생성 (#206). 엔드포인트 `POST /groups/creation-requests`는 구버전 앱 호환을 위해 유지하고,
   * 관리자 승인 없이 즉시 클럽을 만든다.
   * - 클럽 생성·OWNER 등록·신청 row(APPROVED, approved_group_id) 저장을 한 트랜잭션에서 처리
   * - 관리자 알림함(`CLUB_CREATION_REQUEST`)은 보내지 않고, Discord에는 생성 알림만(멘션 없음)
   * - 응답은 저장된 신청 row (기존 필드 그대로, status=approved)
   */
  async createCreationRequest(params: {
    requester_id: string;
    name: string;
    description?: string;
    activity_region?: string;
    cover_image_url?: string;
  }) {
    const trimmedName = params.name?.trim();
    if (!trimmedName) {
      throw new BadRequestException('클럽 이름이 필요합니다.');
    }

    // 1인 1클럽 정책 (#169): 가장 근본적인 사유를 먼저 보여 준다.
    if (await this.hasAnyMembership(params.requester_id)) {
      throw new ConflictException(GroupsService.ONE_CLUB_CONFLICT);
    }

    // 승인제 시절의 PENDING 신청이 남아 있으면 막는다 (#206 D9: 기존 데이터는 건드리지 않음)
    const existing = await this.creationRequestRepository.findOne({
      where: {
        requester_id: params.requester_id,
        status: CreationRequestStatus.PENDING,
      },
    });
    if (existing) {
      throw new ConflictException(
        '심사 중인 이전 신청이 있어요. 내 클럽 화면에서 신청을 취소한 뒤 다시 만들어주세요.',
      );
    }

    // #207: 계정 체험이 끝난 유저는 새 클럽을 만들 수 없다 (빠른 사전 검사, 최종 판정은 잠금 안).
    // 막힌 시도는 신청 row를 만들지 않으므로 24시간 카운트·Discord 알림에도 들어가지 않는다.
    if (!isPlatformAdmin(params.requester_id)) {
      const requester = await this.usersService.findById(params.requester_id);
      const expiresAt = requester?.club_trial_expires_at;
      if (expiresAt && expiresAt.getTime() <= Date.now()) {
        throw GroupsService.trialExpiredForCreate();
      }
    }

    // 클럽 이름 중복 차단
    const existingGroup = await this.groupRepository.findOne({
      where: { name: trimmedName },
    });
    if (existingGroup) {
      throw new ConflictException('이미 사용 중인 클럽 이름입니다.');
    }

    // 검토 중(PENDING)인 다른 사용자의 동일 이름 신청도 차단
    const conflictingRequest = await this.creationRequestRepository.findOne({
      where: {
        name: trimmedName,
        status: CreationRequestStatus.PENDING,
      },
    });
    if (conflictingRequest) {
      throw new ConflictException('동일한 이름으로 검토 중인 신청이 있습니다.');
    }

    // #206 D8: 24시간 생성 횟수 제한 (생성 → 탈퇴(클럽 삭제) → 재생성 반복·Discord 도배 방지)
    if (!isPlatformAdmin(params.requester_id)) {
      const since = new Date(Date.now() - GroupsService.DAILY_LIMIT_WINDOW_MS);
      const recent = await this.creationRequestRepository.count({
        where: {
          requester_id: params.requester_id,
          status: CreationRequestStatus.APPROVED,
          created_at: MoreThanOrEqual(since),
        },
      });
      if (recent >= GroupsService.DAILY_CREATION_LIMIT) {
        throw new ConflictException(
          `클럽은 하루 최대 ${GroupsService.DAILY_CREATION_LIMIT}번까지 만들 수 있어요. 내일 다시 시도해주세요.`,
        );
      }
    }

    const req = this.creationRequestRepository.create({
      requester_id: params.requester_id,
      name: trimmedName,
      description: params.description ?? null,
      activity_region: params.activity_region?.trim() || null,
      cover_image_url: params.cover_image_url ?? null,
      status: CreationRequestStatus.PENDING,
    });

    const {
      request: saved,
      group,
      trialStartedNow,
    } = await this.createGroupFromRequest(req, GroupsService.ONE_CLUB_CONFLICT, () =>
      GroupsService.trialExpiredForCreate(),
    );

    await this.afterCreationRequestApproved(saved, group, trialStartedNow, {
      title: '클럽 생성 완료',
      body: `"${saved.name}" 클럽이 생성되었습니다.`,
      actorId: null,
    });

    // Discord에는 생성 사실만 알린다 (조치 요청·멘션 없음). 실패해도 생성은 성공.
    void this.discord
      .notifyClubCreated({
        groupId: group.id,
        name: group.name,
        description: group.description ?? null,
        activityRegion: group.activity_region ?? null,
        createdAt: group.created_at ?? saved.created_at ?? new Date(),
      })
      .catch((err: Error) =>
        this.logger.warn(
          `[ClubCreated #${group.id}] Discord 알림 실패 (클럽은 생성됨): ${err.message}`,
        ),
      );

    return saved;
  }

  /**
   * 신청 row로부터 클럽을 만든다 (즉시 생성·기존 PENDING 승인 공통).
   * 신청자 잠금 트랜잭션 안에서 소속 재검사 → 계정 체험 확인·기록(#207) → 클럽 저장 → OWNER 등록
   * → 신청 APPROVED 저장. 하나라도 실패하면 계정 체험 기록까지 모두 롤백된다.
   * 계정 체험이 끝났으면 `expiredError()`를 던진다 (즉시 생성 403 / 관리자 승인 409).
   */
  private async createGroupFromRequest(
    req: GroupCreationRequest,
    conflictMessage: string,
    expiredError: () => Error,
  ): Promise<{ request: GroupCreationRequest; group: Group; trialStartedNow: boolean }> {
    return this.withMembershipLock(req.requester_id, async (manager) => {
      if (await this.hasAnyMembershipTx(manager, req.requester_id)) {
        throw new ConflictException(conflictMessage);
      }
      let trialWindow: { startedAt: Date; expiresAt: Date } | undefined;
      let trialStartedNow = false;
      if (!isPlatformAdmin(req.requester_id)) {
        const resolved = await this.resolveOwnerTrialWindow(manager, req.requester_id);
        if (resolved === 'expired') throw expiredError();
        trialWindow = resolved;
        trialStartedNow = resolved.startedNow;
      }
      const created = this.buildGroupEntity(
        req.requester_id,
        {
          name: req.name,
          description: req.description ?? undefined,
          activity_region: req.activity_region,
          cover_image_url: req.cover_image_url ?? undefined,
        },
        trialWindow,
      );
      await manager.save(Group, created);
      await this.insertMemberOrConflict(
        manager,
        this.groupMemberRepository.create({
          group_id: created.id,
          user_id: req.requester_id,
          role: GroupRole.OWNER,
        }),
        conflictMessage,
      );
      req.status = CreationRequestStatus.APPROVED;
      req.approved_group_id = created.id;
      const savedReq = (await manager.save(GroupCreationRequest, req)) ?? req;
      return { request: savedReq, group: created, trialStartedNow };
    });
  }

  /**
   * 커밋 뒤 후속 처리 (users row 잠금 해제 후): 배지·체험 알림·신청자 알림.
   * 계정 체험 시작은 #207부터 잠금 트랜잭션 안(resolveOwnerTrialWindow)에서 기록한다.
   * 신청자 알림 실패는 warn 로그만 남긴다 (클럽은 이미 생성됨).
   */
  private async afterCreationRequestApproved(
    req: GroupCreationRequest,
    group: Group,
    trialStartedNow: boolean,
    notice: { title: string; body: string; actorId: string | null },
  ): Promise<void> {
    this.afterGroupCreated(req.requester_id, group, { trialStartedNow });
    try {
      await this.notificationsService.create({
        userId: req.requester_id,
        type: NotificationType.CLUB_CREATION_APPROVED,
        title: notice.title,
        body: notice.body,
        targetId: String(group.id),
        actorId: notice.actorId,
      });
    } catch (err) {
      this.logger.warn(
        `[CreationRequest #${req.id}] 신청자 알림 저장 실패 (클럽은 생성됨): ${(err as Error).message}`,
      );
    }
  }

  /**
   * 내 신청 목록 (pending + 최근 이력)
   */
  async listMyCreationRequests(user_id: string) {
    return this.creationRequestRepository.find({
      where: { requester_id: user_id },
      relations: ['requester'],
      order: { created_at: 'DESC' },
    });
  }

  /**
   * 관리자: 신청 목록 조회 (상태 필터 가능). 요청자 정보(닉네임/이메일)를 함께 반환.
   */
  async listCreationRequestsForAdmin(admin_user_id: string, status?: CreationRequestStatus) {
    if (!isPlatformAdmin(admin_user_id)) {
      throw new ForbiddenException('관리자 권한이 없습니다.');
    }
    const where = status ? { status } : {};
    return this.creationRequestRepository.find({
      where,
      relations: ['requester'],
      order: { created_at: 'DESC' },
    });
  }

  /**
   * 관리자: 신청 승인 → groups 레코드 생성 + 신청자 ADMIN 가입 + 알림
   */
  async approveCreationRequest(request_id: number, admin_user_id: string) {
    if (!isPlatformAdmin(admin_user_id)) {
      throw new ForbiddenException('관리자 권한이 없습니다.');
    }
    const req = await this.creationRequestRepository.findOne({
      where: { id: request_id },
    });
    if (!req) throw new NotFoundException('신청을 찾을 수 없습니다.');
    if (req.status !== CreationRequestStatus.PENDING) {
      throw new BadRequestException('이미 처리된 신청입니다.');
    }

    // 1인 1클럽 정책 (#169): 신청 후 승인 전에 다른 클럽에 가입한 경우를 막는다.
    // 신청은 PENDING 그대로 두고, 관리자가 기존 반려 기능으로 정리한다.
    // 동시 승인 대비로 신청자 잠금 트랜잭션 안에서 검사 → 클럽·OWNER·신청 상태를 한 번에 커밋한다.
    // (#206 이후 새 신청은 즉시 생성되므로, 이 API는 승인제 시절 남은 PENDING 정리용이다.)
    const F2_CONFLICT =
      '신청자가 이미 다른 클럽에 가입되어 있어 승인할 수 없습니다. 신청을 반려해주세요.';
    // #207 D2: 신청자 계정 체험이 끝났으면 409(코드 없음), 신청은 PENDING 유지 → 관리자가 반려.
    const { group, trialStartedNow } = await this.createGroupFromRequest(req, F2_CONFLICT, () =>
      GroupsService.trialExpiredForApprove(),
    );

    await this.afterCreationRequestApproved(req, group, trialStartedNow, {
      title: '클럽 생성 승인',
      body: `"${req.name}" 클럽이 승인되어 생성되었습니다.`,
      actorId: admin_user_id,
    });

    return { request: req, group };
  }

  /**
   * 관리자: 신청 반려
   */
  async rejectCreationRequest(
    request_id: number,
    admin_user_id: string,
    reason: CreationRejectReason,
  ) {
    if (!isPlatformAdmin(admin_user_id)) {
      throw new ForbiddenException('관리자 권한이 없습니다.');
    }
    if (!Object.values(CreationRejectReason).includes(reason)) {
      throw new BadRequestException('유효하지 않은 반려 사유입니다.');
    }
    const req = await this.creationRequestRepository.findOne({
      where: { id: request_id },
    });
    if (!req) throw new NotFoundException('신청을 찾을 수 없습니다.');
    if (req.status !== CreationRequestStatus.PENDING) {
      throw new BadRequestException('이미 처리된 신청입니다.');
    }

    // #173 QA: 승인과 동시에 반려되면 승인 결과를 덮어쓰지 않도록 PENDING일 때만 바꾼다.
    // 늦은 쪽은 순차 처리 때와 같은 400.
    const claimed = await this.creationRequestRepository.update(
      { id: req.id, status: CreationRequestStatus.PENDING },
      { status: CreationRequestStatus.REJECTED, reject_reason: reason },
    );
    if (!claimed.affected) {
      throw new BadRequestException('이미 처리된 신청입니다.');
    }
    req.status = CreationRequestStatus.REJECTED;
    req.reject_reason = reason;

    await this.notificationsService.create({
      userId: req.requester_id,
      type: NotificationType.CLUB_CREATION_REJECTED,
      title: '클럽 생성 반려',
      body: `"${req.name}" 클럽 생성 신청이 반려되었습니다.`,
      targetId: String(req.id),
      actorId: admin_user_id,
    });

    return req;
  }

  /**
   * 신청자 본인이 pending 상태 신청 취소
   */
  async cancelCreationRequest(request_id: number, user_id: string) {
    const req = await this.creationRequestRepository.findOne({
      where: { id: request_id },
    });
    if (!req) throw new NotFoundException('신청을 찾을 수 없습니다.');
    if (req.requester_id !== user_id) {
      throw new ForbiddenException('본인 신청만 취소할 수 있습니다.');
    }
    if (req.status !== CreationRequestStatus.PENDING) {
      throw new BadRequestException('취소할 수 없는 상태입니다.');
    }
    // #173 QA: 승인·반려와 동시에 취소돼도 처리 결과를 덮어쓰지 않도록 PENDING일 때만 바꾼다.
    const claimed = await this.creationRequestRepository.update(
      { id: req.id, requester_id: user_id, status: CreationRequestStatus.PENDING },
      { status: CreationRequestStatus.CANCELLED },
    );
    if (!claimed.affected) {
      throw new BadRequestException('취소할 수 없는 상태입니다.');
    }
    req.status = CreationRequestStatus.CANCELLED;
    return req;
  }

  /**
   * 플랫폼 관리자 전용 직접 생성 (`POST /groups`, 컨트롤러에서 비관리자는 410).
   * 관리자 클럽은 곧바로 `active`. 일반 유저는 `createCreationRequest`를 거친다
   * (#207: 체험값은 계정 단위 club_trial_*를 따르므로 이 경로로 30일을 새로 만들지 않는다).
   */
  async createGroup(user_id: string, createData: Partial<Group>) {
    if (!isPlatformAdmin(user_id)) {
      throw new ForbiddenException('관리자 권한이 없습니다.');
    }

    const group = this.buildGroupEntity(user_id, createData);
    await this.groupRepository.save(group);

    const member = this.groupMemberRepository.create({
      group_id: group.id,
      user_id,
      role: GroupRole.OWNER,
    });
    await this.groupMemberRepository.save(member);

    this.afterGroupCreated(user_id, group);
    return group;
  }

  /**
   * 클럽 엔티티 구성 (저장 안 함). 플랫폼 관리자 생성분은 `active`.
   * 일반 유저는 계정 체험 창(`trialWindow`, #207)을 그대로 물려받는다 — 여기서 30일을 새로 계산하지 않는다.
   */
  private buildGroupEntity(
    user_id: string,
    createData: Partial<Group>,
    trialWindow?: { startedAt: Date; expiresAt: Date },
  ): Group {
    const isCreatorPlatformAdmin = isPlatformAdmin(user_id);

    let subscriptionOverrides: Partial<Group>;
    if (isCreatorPlatformAdmin) {
      subscriptionOverrides = {
        subscription_status: SubscriptionStatus.ACTIVE,
        trial_started_at: null,
        trial_expires_at: null,
      };
    } else {
      if (!trialWindow) {
        throw new Error('일반 유저 클럽은 계정 체험 창(trialWindow)이 필요합니다 (#207).');
      }
      subscriptionOverrides = {
        subscription_status: SubscriptionStatus.TRIAL,
        trial_started_at: trialWindow.startedAt,
        trial_expires_at: trialWindow.expiresAt,
      };
    }

    return this.groupRepository.create({
      ...createData,
      ...subscriptionOverrides,
    });
  }

  /**
   * 클럽 생성 후속 처리 (실패해도 생성 흐름 차단 X): 배지 평가 + 비-어드민 체험 시작 알림.
   */
  private afterGroupCreated(
    user_id: string,
    group: Group,
    opts: { trialStartedNow: boolean } = { trialStartedNow: true },
  ): void {
    const isCreatorPlatformAdmin = isPlatformAdmin(user_id);

    // 신규 멤버십 발생 → club_joined 배지 평가 (실패해도 클럽 생성 흐름 차단 X).
    void this.badgesService
      .checkAndAward(user_id)
      .catch((err) => console.error('[Groups] 클럽 생성 후 배지 평가 실패:', err));

    // 비-어드민 클럽: 클럽장에게 무료 체험 시작 알림 (실패해도 생성 흐름 차단 X).
    // #207 D5: 계정 체험이 이번 생성으로 처음 시작되면 기존 문구, 이미 진행 중이면 남은 일수 안내.
    if (!isCreatorPlatformAdmin) {
      const notice = GroupsService.trialNotice(group, opts.trialStartedNow);
      void this.notificationsService
        .create({
          userId: user_id,
          type: NotificationType.CLUB_TRIAL_STARTED,
          title: notice.title,
          body: notice.body,
          targetId: String(group.id),
        })
        .catch((err) => console.error('[Groups] 체험 시작 알림 실패:', err));
    }
  }

  /** #207 D5: 체험 알림 문구. 이어서 이용 중이면 N = 남은 시간을 일 단위로 올림. */
  static trialNotice(
    group: Pick<Group, 'name' | 'trial_expires_at'>,
    trialStartedNow: boolean,
    now: number = Date.now(),
  ): { title: string; body: string } {
    if (trialStartedNow || !group.trial_expires_at) {
      return {
        title: '클럽 무료 체험 시작 🎉',
        body: `"${group.name}" 클럽 30일 무료 체험이 시작됐어요. 만료 전에 안내해 드릴게요.`,
      };
    }
    const DAY_MS = 24 * 60 * 60 * 1000;
    const days = Math.max(1, Math.ceil((group.trial_expires_at.getTime() - now) / DAY_MS));
    return {
      title: '클럽 무료 체험 이어서 이용 중',
      body: `"${group.name}" 클럽이 만들어졌어요. 무료 체험이 ${days}일 남았어요.`,
    };
  }

  /**
   * 기존 Group row들의 체험판 필드를 backfill.
   * 서비스 부팅 시 1회 실행. 이미 채워진 row는 건너뜀.
   * Cron 러너(10분마다 새로 뜨는 프로세스)에서는 건너뛴다 — API 부팅 때 이미 처리됨 (#564).
   */
  async onModuleInit() {
    if (isCronRunnerProcess()) return;
    const rows = await this.groupRepository.find({
      where: { subscription_status: SubscriptionStatus.TRIAL },
      relations: ['members'],
    });
    for (const group of rows) {
      // 이미 trial_expires_at이 있으면 건너뜀 (새로 생성된 신규 row)
      if (group.trial_expires_at) continue;

      // OWNER/STAFF 멤버 중 플랫폼 관리자가 있으면 active로 승격
      const hasAdminCreator = (group.members ?? [])
        .filter((m) => m.role === GroupRole.OWNER || m.role === GroupRole.STAFF)
        .some((m) => isPlatformAdmin(m.user_id));

      if (hasAdminCreator) {
        group.subscription_status = SubscriptionStatus.ACTIVE;
        group.trial_started_at = null;
        group.trial_expires_at = null;
      } else {
        // 생성일 기준 + 7일로 설정. 이미 7일 지났으면 expired.
        const created = group.created_at ?? new Date();
        const expires = new Date(created.getTime() + 30 * 24 * 60 * 60 * 1000);
        group.trial_started_at = created;
        group.trial_expires_at = expires;
        group.subscription_status =
          expires.getTime() < Date.now() ? SubscriptionStatus.EXPIRED : SubscriptionStatus.TRIAL;
      }
      await this.groupRepository.save(group);
    }
  }

  /**
   * 만료 여부를 확인해 필요 시 status를 expired로 업데이트한다.
   * 읽기 경로(getGroupDetail, getMyGroups)에서 호출해 지연 일관성을 보장.
   */
  private async _maybeExpireTrial(group: Group): Promise<Group> {
    if (
      group.subscription_status === SubscriptionStatus.TRIAL &&
      group.trial_expires_at &&
      group.trial_expires_at.getTime() < Date.now()
    ) {
      group.subscription_status = SubscriptionStatus.EXPIRED;
      await this.groupRepository.update(group.id, {
        subscription_status: SubscriptionStatus.EXPIRED,
      });
    }
    return group;
  }

  /**
   * 전체 클럽 리스트 조회
   */
  async getAllGroups() {
    const groups = await this.groupRepository.find({
      relations: ['members'],
      order: { created_at: 'DESC' },
    });

    const avgMap = await this.computeGroupAverages(groups.map((g) => g.id));

    return groups.map((group) => ({
      id: group.id,
      name: group.name,
      description: group.description,
      activity_region: group.activity_region,
      cover_image_url: group.cover_image_url,
      created_at: group.created_at,
      member_count: group.members?.length ?? 0,
      // 클럽 모든 멤버의 모든 게임 평균. 게임이 없으면 0.
      avg_score: avgMap.get(group.id) ?? 0,
    }));
  }

  /**
   * 여러 클럽의 평균 점수를 한 번의 쿼리로 계산.
   * 의미: 각 클럽 멤버 전원의 모든 게임(개인/클럽 무관)을 합쳐 평균.
   * 게임이 없는 클럽은 결과 Map에 키가 존재하지 않음(호출자에서 ?? 0 처리).
   */
  private async computeGroupAverages(groupIds: number[]): Promise<Map<number, number>> {
    if (groupIds.length === 0) return new Map();
    const rows = await this.gameRepository
      .createQueryBuilder('g')
      .innerJoin(GroupMember, 'm', 'm.user_id = g.user_id')
      .select('m.group_id', 'group_id')
      .addSelect('AVG(g.total_score)', 'avg')
      .where('m.group_id IN (:...groupIds)', { groupIds })
      .groupBy('m.group_id')
      .getRawMany<{ group_id: number | string; avg: number | string | null }>();
    const map = new Map<number, number>();
    for (const r of rows) {
      const id = Number(r.group_id);
      const v = Number(r.avg ?? 0);
      map.set(id, Number.isFinite(v) ? Math.round(v) : 0);
    }
    return map;
  }

  /**
   * 내가 가입한 클럽 리스트 및 멤버 요약 조회 (대시보드용)
   * 클럽장(ADMIN) user_id를 함께 반환합니다.
   */
  async getMyGroups(user_id: string) {
    const list = await this.groupMemberRepository.find({
      where: { user_id },
      relations: ['group', 'group.members', 'group.members.user'],
      order: { joined_at: 'DESC' },
    });

    // 만료 갱신을 병렬 처리
    await Promise.all(list.map((m) => this._maybeExpireTrial(m.group)));

    const avgMap = await this.computeGroupAverages(list.map((m) => m.group.id));

    return list.map((m) => {
      const group = m.group;
      const members = group.members.map((gm) => ({
        user_id: gm.user.id,
        nickname: gm.user.nickname,
        profile_image_url: gm.user.profile_image_url,
        // 클라 측에서 ADMIN 뱃지를 숨기기 위한 플래그(플랫폼 어드민과 클럽 ADMIN 표시 분리).
        is_platform_admin: isPlatformAdmin(gm.user.id),
      }));

      // 클럽장(OWNER) 찾기
      const owner = group.members.find((gm) => gm.role === GroupRole.OWNER);

      return {
        id: group.id,
        name: group.name,
        description: group.description,
        activity_region: group.activity_region,
        cover_image_url: group.cover_image_url,
        created_at: group.created_at,
        memberCount: members.length,
        memberSummary: members.slice(0, 3),
        leader_id: owner?.user_id ?? null,
        subscription_status: group.subscription_status,
        trial_started_at: group.trial_started_at,
        trial_expires_at: group.trial_expires_at,
        // 클럽 모든 멤버의 모든 게임 평균.
        avg_score: avgMap.get(group.id) ?? 0,
      };
    });
  }

  /**
   * 유저가 클럽 기능(클럽 게임 등)에 접근 가능한지 — 단일 권한 기준.
   * 가입한 클럽 중 구독이 유효한(ACTIVE, 또는 TRIAL이고 만료 전) 클럽이 하나라도 있으면 true.
   * 클럽 게임 게이트(game-rooms)와 ClubAccessGuard가 공통으로 사용한다.
   */
  async hasActiveClubAccess(userId: string): Promise<boolean> {
    const memberships = await this.groupMemberRepository.find({
      where: { user_id: userId },
      relations: ['group'],
    });
    const now = Date.now();
    for (const m of memberships) {
      const g = m.group;
      if (!g) continue;
      if (g.subscription_status === SubscriptionStatus.ACTIVE) return true;
      if (
        g.subscription_status === SubscriptionStatus.TRIAL &&
        g.trial_expires_at &&
        g.trial_expires_at.getTime() > now
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * 클럽 상세 정보 조회
   */
  async getGroupDetail(id: number) {
    const group = await this.groupRepository.findOne({ where: { id } });
    if (!group) throw new NotFoundException('클럽을 찾을 수 없습니다.');
    await this._maybeExpireTrial(group);
    const avgMap = await this.computeGroupAverages([id]);
    // entity 객체를 그대로 두고 응답 직렬화 시 추가 필드 동봉.
    return { ...group, avg_score: avgMap.get(id) ?? 0 };
  }

  /**
   * 클럽 리더보드: 멤버 전원의 누적 평균 / 최고 점수 / 경기 수를 집계하고
   * 평균 점수 내림차순으로 정렬해 반환한다.
   * 본인의 위치(myRank)도 함께 동봉.
   *
   * 정책:
   *  - 본인이 해당 클럽 멤버여야 조회 가능 (플랫폼 관리자 제외)
   *  - 경기 수 0인 멤버는 entries 하단에 위치 (avg 0 처리)
   */
  async getClubLeaderboard(groupId: number, requesterId: string) {
    // 멤버십 검증
    const myMembership = await this.groupMemberRepository.findOne({
      where: { group_id: groupId, user_id: requesterId },
    });
    if (!myMembership && !isPlatformAdmin(requesterId)) {
      throw new ForbiddenException('클럽 멤버만 리더보드를 볼 수 있습니다.');
    }

    // 멤버 + 유저 정보
    const members = await this.groupMemberRepository.find({
      where: { group_id: groupId },
      relations: ['user'],
    });
    if (members.length === 0) {
      return {
        metric: 'avg',
        totalParticipants: 0,
        myRank: null,
        entries: [],
      };
    }

    const userIds = members.map((m) => m.user_id);
    // 모든 멤버의 게임을 한 번에 조회해 메모리에서 집계 (N+1 회피).
    const games = await this.gameRepository.find({
      where: { user_id: In(userIds) },
    });

    const statsByUser = new Map<string, { sum: number; highest: number; count: number }>();
    for (const g of games) {
      const cur = statsByUser.get(g.user_id) ?? { sum: 0, highest: 0, count: 0 };
      cur.sum += g.total_score;
      if (g.total_score > cur.highest) cur.highest = g.total_score;
      cur.count++;
      statsByUser.set(g.user_id, cur);
    }

    type Entry = {
      userId: string;
      nickname: string;
      avg: number;
      highest: number;
      gameCount: number;
    };

    const entries: Entry[] = members.map((m) => {
      const s = statsByUser.get(m.user_id) ?? { sum: 0, highest: 0, count: 0 };
      return {
        userId: m.user_id,
        nickname: m.user?.nickname ?? '알 수 없음',
        avg: s.count > 0 ? Number((s.sum / s.count).toFixed(1)) : 0,
        highest: s.highest,
        gameCount: s.count,
      };
    });

    // 정렬: 경기 있는 멤버 우선, 그 안에서 avg desc, 동률 시 highest desc.
    entries.sort((a, b) => {
      const aHas = a.gameCount > 0 ? 1 : 0;
      const bHas = b.gameCount > 0 ? 1 : 0;
      if (aHas !== bHas) return bHas - aHas;
      if (b.avg !== a.avg) return b.avg - a.avg;
      return b.highest - a.highest;
    });

    const ranked = entries.map((e, i) => ({ rank: i + 1, ...e }));
    const me = ranked.find((e) => e.userId === requesterId);

    return {
      metric: 'avg',
      totalParticipants: ranked.length,
      myRank: me
        ? {
            rank: me.rank,
            avg: me.avg,
            highest: me.highest,
            gameCount: me.gameCount,
          }
        : null,
      entries: ranked,
    };
  }

  // ──────────────────────────────────────
  //  가입 신청 승인제
  // ──────────────────────────────────────

  // ── 권한 헬퍼 (3단계 RBAC) ─────────────────────────────

  /**
   * 호출자의 클럽 멤버십을 반환. 멤버가 아니면 null.
   */
  async getMembership(groupId: number, userId: string): Promise<GroupMember | null> {
    return this.groupMemberRepository.findOne({
      where: { group_id: groupId, user_id: userId },
    });
  }

  /**
   * 호출자가 OWNER인지 검증. 플랫폼 관리자는 통과.
   */
  async assertOwner(groupId: number, userId: string): Promise<void> {
    if (isPlatformAdmin(userId)) return;
    const membership = await this.getMembership(groupId, userId);
    if (!membership || membership.role !== GroupRole.OWNER) {
      throw new ForbiddenException('클럽장만 수행할 수 있는 작업입니다.');
    }
  }

  /**
   * 호출자가 STAFF 이상(STAFF 또는 OWNER)인지 검증. 플랫폼 관리자는 통과.
   */
  async assertStaffOrAbove(groupId: number, userId: string): Promise<void> {
    if (isPlatformAdmin(userId)) return;
    const membership = await this.getMembership(groupId, userId);
    if (!membership || GROUP_ROLE_RANK[membership.role] < GROUP_ROLE_RANK[GroupRole.STAFF]) {
      throw new ForbiddenException('운영진 이상만 수행할 수 있는 작업입니다.');
    }
  }

  /**
   * 해당 클럽의 OWNER user_id를 반환합니다.
   */
  private async getOwnerUserId(groupId: number): Promise<string> {
    const owner = await this.groupMemberRepository.findOne({
      where: { group_id: groupId, role: GroupRole.OWNER },
    });
    if (!owner) throw new NotFoundException('클럽장을 찾을 수 없습니다.');
    return owner.user_id;
  }

  /**
   * 가입승인 권한자(OWNER + STAFF) 전원의 user_id 목록을 반환합니다.
   */
  private async getApproverUserIds(groupId: number): Promise<string[]> {
    const approvers = await this.groupMemberRepository.find({
      where: [
        { group_id: groupId, role: GroupRole.OWNER },
        { group_id: groupId, role: GroupRole.STAFF },
      ],
    });
    return approvers.map((m) => m.user_id);
  }

  // ──────────────────────────────────────
  //  초대 코드 (승인 없이 즉시 가입)
  // ──────────────────────────────────────

  /** 초대 코드 문자 집합. 혼동 문자(0/O/1/I/L) 제외. */
  private static readonly INVITE_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  private static readonly INVITE_CODE_LENGTH = 8;

  /** 혼동 없는 랜덤 초대 코드 문자열 생성. */
  private generateInviteCodeString(): string {
    const alphabet = GroupsService.INVITE_CODE_ALPHABET;
    let code = '';
    for (let i = 0; i < GroupsService.INVITE_CODE_LENGTH; i++) {
      code += alphabet[randomInt(alphabet.length)];
    }
    return code;
  }

  /** 전역 유니크가 보장되는 초대 코드 생성(충돌 시 재시도). */
  private async generateUniqueInviteCode(): Promise<string> {
    for (let attempt = 0; attempt < 10; attempt++) {
      const code = this.generateInviteCodeString();
      const exists = await this.groupRepository.findOne({
        where: { invite_code: code },
      });
      if (!exists) return code;
    }
    throw new ConflictException('초대 코드 생성에 실패했습니다. 잠시 후 다시 시도해주세요.');
  }

  /** 입력 코드 정규화(공백 제거 + 대문자). */
  private normalizeInviteCode(raw: string): string {
    return (raw ?? '').trim().toUpperCase();
  }

  /**
   * 클럽 초대 코드 조회. 아직 없으면 지연 생성(STAFF+).
   */
  async getOrCreateInviteCode(groupId: number, userId: string): Promise<{ inviteCode: string }> {
    await this.assertStaffOrAbove(groupId, userId);
    const group = await this.groupRepository.findOne({ where: { id: groupId } });
    if (!group) throw new NotFoundException('클럽을 찾을 수 없습니다.');
    if (!group.invite_code) {
      group.invite_code = await this.generateUniqueInviteCode();
      await this.groupRepository.save(group);
    }
    return { inviteCode: group.invite_code };
  }

  /**
   * 클럽 초대 코드 회전(재발급). 이전 코드는 즉시 무효화(STAFF+).
   */
  async rotateInviteCode(groupId: number, userId: string): Promise<{ inviteCode: string }> {
    await this.assertStaffOrAbove(groupId, userId);
    const group = await this.groupRepository.findOne({ where: { id: groupId } });
    if (!group) throw new NotFoundException('클럽을 찾을 수 없습니다.');
    group.invite_code = await this.generateUniqueInviteCode();
    await this.groupRepository.save(group);
    return { inviteCode: group.invite_code };
  }

  /**
   * 초대 코드로 클럽 미리보기 조회(비멤버 열람용).
   * 가입 결정을 위한 최소 정보만 반환.
   */
  async getGroupByInviteCode(rawCode: string) {
    const code = this.normalizeInviteCode(rawCode);
    if (!code) throw new NotFoundException('유효하지 않은 초대 코드입니다.');
    const group = await this.groupRepository.findOne({
      where: { invite_code: code },
    });
    if (!group) throw new NotFoundException('유효하지 않은 초대 코드입니다.');
    const memberCount = await this.groupMemberRepository.count({
      where: { group_id: group.id },
    });
    return {
      id: group.id,
      name: group.name,
      description: group.description ?? null,
      activity_region: group.activity_region ?? null,
      cover_image_url: group.cover_image_url ?? null,
      memberCount,
    };
  }

  /**
   * 초대 코드로 클럽 즉시 가입(승인 생략). 1인 1클럽 정책은 유지.
   * 반환값은 가입한 클럽 상세(getGroupDetail)로, 앱이 곧바로 진입할 수 있게 한다.
   */
  async joinByInviteCode(rawCode: string, userId: string) {
    const code = this.normalizeInviteCode(rawCode);
    if (!code) throw new NotFoundException('유효하지 않은 초대 코드입니다.');
    const group = await this.groupRepository.findOne({
      where: { invite_code: code },
    });
    if (!group) throw new NotFoundException('유효하지 않은 초대 코드입니다.');

    // #169 QA: 가입 승인과 동시에 들어와도 1인 1클럽이 깨지지 않게 사용자 잠금 안에서 검사·추가.
    // 검사 순서와 문구는 기존과 같다.
    await this.withMembershipLock(userId, async (manager) => {
      // 이미 이 클럽 멤버인지 확인
      const existing = await manager.findOne(GroupMember, {
        where: { group_id: group.id, user_id: userId },
      });
      if (existing) {
        throw new ConflictException('이미 가입된 클럽입니다.');
      }

      // 1인 1클럽 정책: 이미 다른 클럽에 가입돼 있으면 차단.
      const OTHER_CLUB =
        '이미 가입된 클럽이 있어 다른 클럽에 가입할 수 없습니다. 먼저 탈퇴 후 시도해주세요.';
      if (await this.hasAnyMembershipTx(manager, userId)) {
        throw new ConflictException(OTHER_CLUB);
      }

      // 멤버 즉시 추가 (승인 생략)
      await this.insertMemberOrConflict(
        manager,
        this.groupMemberRepository.create({
          group_id: group.id,
          user_id: userId,
          role: GroupRole.MEMBER,
        }),
        OTHER_CLUB,
      );
    });

    // 계정 단위 클럽 체험 시작(멱등)
    await this.usersService.ensureClubTrialStarted(userId);

    // 신규 멤버십 → 배지 평가 (실패해도 가입 흐름 차단 X)
    void this.badgesService
      .checkAndAward(userId)
      .catch((err) => console.error('[Groups] 초대 코드 가입 후 배지 평가 실패:', err));

    return this.getGroupDetail(group.id);
  }

  /**
   * 가입 신청 생성
   */
  async createJoinRequest(groupId: number, userId: string, message?: string) {
    await this.getGroupDetail(groupId); // 404 체크

    // 이미 멤버인지 확인
    const existing = await this.groupMemberRepository.findOne({
      where: { group_id: groupId, user_id: userId },
    });
    if (existing) {
      throw new ConflictException('이미 가입된 클럽입니다.');
    }

    // 1인 1클럽 정책: 이미 다른 클럽에 가입된 상태면 새 가입 신청 차단.
    const otherMembership = await this.groupMemberRepository.findOne({
      where: { user_id: userId },
    });
    if (otherMembership) {
      throw new ConflictException(
        '이미 가입된 클럽이 있어 다른 클럽에 신청할 수 없습니다. 먼저 탈퇴 후 시도해주세요.',
      );
    }

    // 이미 대기 중인 신청이 있는지 확인
    const pendingRequest = await this.joinRequestRepository.findOne({
      where: { group_id: groupId, user_id: userId, status: JoinRequestStatus.PENDING },
    });
    if (pendingRequest) {
      throw new ConflictException('이미 가입 신청 중입니다.');
    }

    const request = this.joinRequestRepository.create({
      group_id: groupId,
      user_id: userId,
      message: message || null,
      status: JoinRequestStatus.PENDING,
    });
    const saved = await this.joinRequestRepository.save(request);

    // 가입승인 권한자(OWNER + STAFF) 전원에게 알림
    const approverIds = await this.getApproverUserIds(groupId);
    const group = await this.getGroupDetail(groupId);

    // 신청자 닉네임 조회
    const applicant = await this.joinRequestRepository.findOne({
      where: { id: saved.id },
      relations: ['user'],
    });
    const nickname = applicant?.user?.nickname ?? '알 수 없는 유저';

    if (approverIds.length > 0) {
      await this.notificationsService.createBulk(approverIds, {
        type: NotificationType.CLUB_JOIN_REQUEST,
        title: '새로운 가입 신청',
        body: `${nickname}님이 ${group.name} 클럽에 가입을 신청했습니다.`,
        targetId: String(groupId),
        actorId: userId,
        actorNickname: nickname,
      });
    }

    return saved;
  }

  /**
   * 가입 신청 목록 조회 (클럽장 전용, pending만)
   */
  async getJoinRequests(groupId: number, userId: string) {
    // 운영진 이상 검증은 userId가 있을 때만 (GET은 body가 없을 수 있음)
    if (userId) {
      await this.assertStaffOrAbove(groupId, userId);
    }

    const requests = await this.joinRequestRepository.find({
      where: { group_id: groupId, status: JoinRequestStatus.PENDING },
      relations: ['user'],
      order: { createdAt: 'DESC' },
    });

    return requests.map((r) => ({
      id: r.id,
      userId: r.user_id,
      nickname: r.user?.nickname ?? null,
      profileImageUrl: r.user?.profile_image_url ?? null,
      message: r.message,
      createdAt: r.createdAt,
    }));
  }

  /**
   * 가입 신청 승인
   */
  async approveJoinRequest(groupId: number, requestId: number, adminUserId: string) {
    if (adminUserId) {
      await this.assertStaffOrAbove(groupId, adminUserId);
    }

    const request = await this.joinRequestRepository.findOne({
      where: { id: requestId, group_id: groupId, status: JoinRequestStatus.PENDING },
    });
    if (!request) {
      throw new NotFoundException('가입 신청을 찾을 수 없습니다.');
    }

    // 1인 1클럽 정책 (#169): 여러 클럽에 신청해 둔 사용자가 이미 다른 곳에 가입했으면 막는다.
    // 신청은 PENDING 그대로 두고, 운영진이 기존 거절 기능으로 정리한다.
    // 동시 승인 대비로 신청자 잠금 트랜잭션 안에서 검사 → 상태 변경·멤버 추가를 한 번에 커밋한다.
    const F3_CONFLICT = '신청자가 이미 다른 클럽에 가입되어 있어 승인할 수 없습니다.';
    await this.withMembershipLock(request.user_id, async (manager) => {
      if (await this.hasAnyMembershipTx(manager, request.user_id)) {
        throw new ConflictException(F3_CONFLICT);
      }

      // 상태 변경
      request.status = JoinRequestStatus.APPROVED;
      await manager.save(GroupJoinRequest, request);

      // 멤버 추가
      await this.insertMemberOrConflict(
        manager,
        this.groupMemberRepository.create({
          group_id: groupId,
          user_id: request.user_id,
          role: GroupRole.MEMBER,
        }),
        F3_CONFLICT,
      );
    }).catch((e) => {
      // 트랜잭션 롤백 시 메모리 객체도 PENDING으로 되돌린다
      request.status = JoinRequestStatus.PENDING;
      throw e;
    });

    // 신규 멤버의 계정 단위 클럽 체험 시작 (아직 시작하지 않은 경우에만, 멱등)
    await this.usersService.ensureClubTrialStarted(request.user_id);

    // 신규 멤버십 발생 → club_joined 배지 평가 (실패해도 승인 흐름 차단 X).
    void this.badgesService
      .checkAndAward(request.user_id)
      .catch((err) => console.error('[Groups] 가입 승인 후 배지 평가 실패:', err));

    // 신청자에게 승인 알림
    const group = await this.getGroupDetail(groupId);
    await this.notificationsService.create({
      userId: request.user_id,
      type: NotificationType.CLUB_JOIN_APPROVED,
      title: '가입 승인',
      body: `${group.name} 클럽 가입이 승인되었습니다.`,
      targetId: String(groupId),
    });

    return { message: '가입이 승인되었습니다.' };
  }

  /**
   * 가입 신청 거절
   */
  async rejectJoinRequest(groupId: number, requestId: number, adminUserId: string) {
    if (adminUserId) {
      await this.assertStaffOrAbove(groupId, adminUserId);
    }

    const request = await this.joinRequestRepository.findOne({
      where: { id: requestId, group_id: groupId, status: JoinRequestStatus.PENDING },
    });
    if (!request) {
      throw new NotFoundException('가입 신청을 찾을 수 없습니다.');
    }

    // #173 QA: 승인과 동시에 거절되면 승인 결과(APPROVED)를 REJECTED로 덮어쓰지 않도록
    // PENDING일 때만 바꾼다. 늦은 쪽은 순차 처리 때와 같은 404.
    const claimed = await this.joinRequestRepository.update(
      { id: request.id, group_id: groupId, status: JoinRequestStatus.PENDING },
      { status: JoinRequestStatus.REJECTED },
    );
    if (!claimed.affected) {
      throw new NotFoundException('가입 신청을 찾을 수 없습니다.');
    }
    request.status = JoinRequestStatus.REJECTED;

    // 신청자에게 거절 알림
    const group = await this.getGroupDetail(groupId);
    await this.notificationsService.create({
      userId: request.user_id,
      type: NotificationType.CLUB_JOIN_REJECTED,
      title: '가입 거절',
      body: `${group.name} 클럽 가입이 거절되었습니다.`,
      targetId: String(groupId),
    });

    return { message: '가입이 거절되었습니다.' };
  }

  /**
   * 클럽 멤버 리스트 반환
   */
  async getMembers(id: number) {
    return this.groupMemberRepository.find({
      where: { group_id: id },
      relations: ['user'],
      order: { role: 'ASC', joined_at: 'ASC' },
    });
  }

  /**
   * 클럽 멤버 리스트 + 각 멤버의 평균 점수를 함께 반환
   */
  async getMembersWithStats(id: number) {
    const members = await this.groupMemberRepository.find({
      where: { group_id: id },
      relations: ['user'],
      order: { role: 'ASC', joined_at: 'ASC' },
    });

    const result = await Promise.all(
      members.map(async (member) => {
        const games = await this.gameRepository.find({
          where: { user_id: member.user_id },
          select: ['total_score'],
        });

        const avgScore =
          games.length > 0
            ? Math.round(games.reduce((sum, g) => sum + g.total_score, 0) / games.length)
            : 0;

        return {
          group_id: member.group_id,
          user_id: member.user_id,
          role: member.role,
          joined_at: member.joined_at,
          // 플랫폼 어드민 여부 — 클라가 클럽 ADMIN 뱃지를 숨기기 위해 사용.
          is_platform_admin: isPlatformAdmin(member.user_id),
          user: {
            id: member.user.id,
            nickname: member.user.nickname,
            profile_image_url: member.user.profile_image_url,
          },
          avg_score: avgScore,
        };
      }),
    );

    return result;
  }

  /**
   * 내가 운영진(STAFF) 이상인 모든 클럽의 pending 가입 신청 합계.
   *
   * 하단 네비/헤더 뱃지 표시용. 일반 MEMBER는 항상 0.
   */
  async countPendingJoinRequestsForAdmin(userId: string): Promise<number> {
    const staffOrAbove = await this.groupMemberRepository.find({
      where: [
        { user_id: userId, role: GroupRole.OWNER },
        { user_id: userId, role: GroupRole.STAFF },
      ],
    });
    if (staffOrAbove.length === 0) return 0;
    const groupIds = staffOrAbove.map((m) => m.group_id);
    return this.joinRequestRepository.count({
      where: {
        group_id: In(groupIds),
        status: JoinRequestStatus.PENDING,
      },
    });
  }

  /**
   * 운영진(STAFF) 임명. OWNER 전용.
   *
   * 대상은 MEMBER여야 한다. 이미 STAFF/OWNER이면 ConflictException.
   * 기존 POST /promote 라우트와 호환 유지.
   *
   * @throws NotFoundException 클럽이 없음
   * @throws ForbiddenException 호출자가 OWNER가 아님
   * @throws NotFoundException 대상이 해당 클럽 멤버가 아님
   * @throws ConflictException 대상이 본인이거나 이미 STAFF 이상
   */
  async appointStaff(
    groupId: number,
    currentUserId: string,
    targetUserId: string,
  ): Promise<{ ok: true }> {
    if (currentUserId === targetUserId) {
      throw new ConflictException('본인은 임명 대상이 될 수 없습니다.');
    }

    const group = await this.groupRepository.findOne({ where: { id: groupId } });
    if (!group) {
      throw new NotFoundException('클럽을 찾을 수 없습니다.');
    }

    await this.assertOwner(groupId, currentUserId);

    const target = await this.groupMemberRepository.findOne({
      where: { group_id: groupId, user_id: targetUserId },
    });
    if (!target) {
      throw new NotFoundException('해당 사용자는 이 클럽의 멤버가 아닙니다.');
    }
    if (target.role === GroupRole.STAFF) {
      throw new ConflictException('이미 운영진입니다.');
    }
    if (target.role === GroupRole.OWNER) {
      throw new ConflictException('클럽장은 임명 대상이 될 수 없습니다.');
    }

    target.role = GroupRole.STAFF;
    await this.groupMemberRepository.save(target);
    return { ok: true };
  }

  /**
   * 운영진(STAFF) 해제. OWNER 전용.
   *
   * 대상의 role을 STAFF → MEMBER로 변경한다.
   *
   * @throws ForbiddenException 호출자가 OWNER가 아님
   * @throws NotFoundException 대상이 해당 클럽 멤버가 아님
   * @throws BadRequestException 대상이 STAFF가 아님
   */
  async revokeStaff(
    groupId: number,
    currentUserId: string,
    targetUserId: string,
  ): Promise<{ ok: true }> {
    if (currentUserId === targetUserId) {
      throw new ConflictException('본인은 해제 대상이 될 수 없습니다.');
    }

    await this.assertOwner(groupId, currentUserId);

    const target = await this.groupMemberRepository.findOne({
      where: { group_id: groupId, user_id: targetUserId },
    });
    if (!target) {
      throw new NotFoundException('해당 사용자는 이 클럽의 멤버가 아닙니다.');
    }
    if (target.role !== GroupRole.STAFF) {
      throw new BadRequestException('운영진만 해제할 수 있습니다.');
    }

    target.role = GroupRole.MEMBER;
    await this.groupMemberRepository.save(target);
    return { ok: true };
  }

  /**
   * 클럽장 이양. 현재 OWNER 전용.
   *
   * 대상을 OWNER로, 호출자(현재 OWNER)를 STAFF로 변경한다.
   * 트랜잭션으로 "OWNER 정확히 1명" 불변식을 보장한다.
   *
   * @throws ForbiddenException 호출자가 OWNER가 아님
   * @throws NotFoundException 대상이 해당 클럽 멤버가 아님
   * @throws ConflictException 대상이 본인
   */
  async transferOwnership(
    groupId: number,
    currentUserId: string,
    targetUserId: string,
  ): Promise<{ ok: true }> {
    if (currentUserId === targetUserId) {
      throw new ConflictException('본인에게 이양할 수 없습니다.');
    }

    await this.assertOwner(groupId, currentUserId);

    const target = await this.groupMemberRepository.findOne({
      where: { group_id: groupId, user_id: targetUserId },
    });
    if (!target) {
      throw new NotFoundException('해당 사용자는 이 클럽의 멤버가 아닙니다.');
    }

    const me = await this.groupMemberRepository.findOne({
      where: { group_id: groupId, user_id: currentUserId },
    });

    // 트랜잭션으로 원자적 이양
    await this.groupMemberRepository.manager.transaction(async (manager) => {
      target.role = GroupRole.OWNER;
      me!.role = GroupRole.STAFF;
      await manager.save(GroupMember, target);
      await manager.save(GroupMember, me!);
    });

    return { ok: true };
  }

  /**
   * 클럽 탈퇴.
   *
   * 정책:
   * - 일반 MEMBER / STAFF: 즉시 탈퇴
   * - OWNER이면서 다른 멤버가 남아 있음 → ConflictException (클럽장 이양 필요)
   * - 본인이 클럽의 유일 멤버(=OWNER) → 본인 row 삭제 + 클럽 자체 삭제(CASCADE로 멤버십/조인요청 정리)
   *
   * 클럽 게임 기록(games.group_id) 등은 보존된다.
   *
   * @throws NotFoundException 해당 클럽 멤버가 아님
   * @throws ConflictException OWNER + 다른 멤버 존재 (이양 필요)
   */
  async leaveGroup(groupId: number, userId: string): Promise<{ ok: true; group_deleted: boolean }> {
    const me = await this.groupMemberRepository.findOne({
      where: { group_id: groupId, user_id: userId },
    });
    if (!me) {
      throw new NotFoundException('가입된 클럽이 아닙니다.');
    }

    const totalMembers = await this.groupMemberRepository.count({
      where: { group_id: groupId },
    });

    // 유일 멤버 케이스: 본인 row + 클럽 자체 삭제.
    if (totalMembers === 1) {
      await this.groupMemberRepository.delete({
        group_id: groupId,
        user_id: userId,
      });
      // group_members, group_join_requests는 group.id에 onDelete CASCADE.
      await this.groupRepository.delete({ id: groupId });
      return { ok: true, group_deleted: true };
    }

    // OWNER는 다른 멤버가 있으면 이양 후 탈퇴해야 한다.
    if (me.role === GroupRole.OWNER) {
      throw new ConflictException('클럽장은 다른 멤버에게 클럽장을 이양한 후 탈퇴할 수 있습니다.');
    }

    await this.groupMemberRepository.delete({
      group_id: groupId,
      user_id: userId,
    });
    return { ok: true, group_deleted: false };
  }

  /**
   * 회원 추방. 운영진(STAFF) 이상이 수행 가능.
   *
   * 차단 정책:
   * - 호출자가 STAFF 미만이면 ForbiddenException
   * - 자기 자신을 추방하려고 하면 ConflictException (탈퇴 기능을 사용)
   * - 대상이 클럽 멤버가 아니면 NotFoundException
   * - 대상의 역할이 호출자와 동급 이상이면 추방 불가
   *   (STAFF는 MEMBER만 추방 가능, OWNER는 STAFF+MEMBER 추방 가능)
   *
   * 추방 성공 시 대상에게 CLUB_KICKED 알림을 발송한다.
   */
  async kickMember(
    groupId: number,
    actorUserId: string,
    targetUserId: string,
  ): Promise<{ ok: true }> {
    if (actorUserId === targetUserId) {
      throw new ConflictException('본인은 추방할 수 없습니다. 탈퇴 기능을 사용하세요.');
    }

    const group = await this.groupRepository.findOne({ where: { id: groupId } });
    if (!group) {
      throw new NotFoundException('클럽을 찾을 수 없습니다.');
    }

    // 플랫폼 관리자 바이패스 없이 호출자 멤버십 직접 확인
    const me = await this.groupMemberRepository.findOne({
      where: { group_id: groupId, user_id: actorUserId },
    });
    const actorIsPlatformAdmin = isPlatformAdmin(actorUserId);
    if (
      !actorIsPlatformAdmin &&
      (!me || GROUP_ROLE_RANK[me.role] < GROUP_ROLE_RANK[GroupRole.STAFF])
    ) {
      throw new ForbiddenException('운영진 이상만 회원을 추방할 수 있습니다.');
    }

    const target = await this.groupMemberRepository.findOne({
      where: { group_id: groupId, user_id: targetUserId },
    });
    if (!target) {
      throw new NotFoundException('해당 사용자는 이 클럽의 멤버가 아닙니다.');
    }

    // 대상이 호출자와 동급 이상이면 추방 불가 (플랫폼 관리자 제외)
    if (!actorIsPlatformAdmin && me && GROUP_ROLE_RANK[target.role] >= GROUP_ROLE_RANK[me.role]) {
      throw new ForbiddenException('동급 이상의 역할은 추방할 수 없습니다.');
    }

    await this.groupMemberRepository.delete({
      group_id: groupId,
      user_id: targetUserId,
    });

    // 추방된 사용자에게 알림. 실패해도 추방 자체는 성공으로 처리.
    void this.notificationsService
      .create({
        userId: targetUserId,
        type: NotificationType.CLUB_KICKED,
        title: '클럽에서 제거됨',
        body: `${group.name} 클럽에서 운영자에 의해 제거되었습니다.`,
        targetId: String(groupId),
      })
      .catch((err) => console.error('[Groups] 추방 알림 전송 실패:', err));

    return { ok: true };
  }

  // ─── 클럽 공지사항 ──────────────────────────────────────

  /**
   * 클럽 공지 목록 조회. 클럽 멤버 누구나 호출 가능.
   * 정렬: pinned desc → created_at desc.
   */
  async listAnnouncements(groupId: number, viewerUserId: string) {
    await this.assertMembership(groupId, viewerUserId);
    const rows = await this.announcementRepository.find({
      where: { group_id: groupId },
      relations: ['author'],
      order: { pinned: 'DESC', created_at: 'DESC' },
    });
    return rows.map((a) => ({
      id: a.id,
      group_id: a.group_id,
      title: a.title,
      body: a.body,
      pinned: a.pinned,
      link_url: a.link_url ?? null,
      created_at: a.created_at,
      updated_at: a.updated_at,
      author: {
        id: a.author?.id,
        nickname: a.author?.nickname,
        profile_image_url: a.author?.profile_image_url,
      },
    }));
  }

  /**
   * 공지 생성. 운영자만 호출 가능.
   * 작성 후 클럽 멤버 전원에게 CLUB_ANNOUNCEMENT 알림(작성자 제외).
   */
  async createAnnouncement(
    groupId: number,
    authorUserId: string,
    params: { title: string; body: string; pinned?: boolean; link_url?: string | null },
  ) {
    await this.assertStaffOrAbove(groupId, authorUserId);
    const title = params.title?.trim();
    const body = params.body?.trim();
    if (!title || !body) {
      throw new BadRequestException('제목과 본문을 모두 입력해주세요.');
    }

    const entity = this.announcementRepository.create({
      group_id: groupId,
      author_id: authorUserId,
      title,
      body,
      pinned: params.pinned ?? false,
      link_url: params.link_url ?? null,
    });
    const saved = await this.announcementRepository.save(entity);

    // 같은 클럽 멤버(작성자 제외)에게 알림 발송. 실패해도 작성 자체는 성공.
    const memberRows = await this.groupMemberRepository.find({
      where: { group_id: groupId },
    });
    const recipientIds = memberRows.map((m) => m.user_id).filter((id) => id !== authorUserId);
    const group = await this.groupRepository.findOne({ where: { id: groupId } });
    if (recipientIds.length > 0) {
      void this.notificationsService
        .createBulk(recipientIds, {
          type: NotificationType.CLUB_ANNOUNCEMENT,
          title: `${group?.name ?? '클럽'} 공지`,
          body: title,
          targetId: String(saved.id),
        })
        .catch((err) => console.error('[Groups] 공지 알림 전송 실패:', err));
    }

    return saved;
  }

  /**
   * 공지 수정. 운영자만.
   */
  async updateAnnouncement(
    groupId: number,
    announcementId: number,
    actorUserId: string,
    patch: { title?: string; body?: string; pinned?: boolean; link_url?: string | null },
  ) {
    await this.assertStaffOrAbove(groupId, actorUserId);
    const row = await this.announcementRepository.findOne({
      where: { id: announcementId, group_id: groupId },
    });
    if (!row) throw new NotFoundException('공지를 찾을 수 없습니다.');

    if (patch.title !== undefined) {
      const t = patch.title.trim();
      if (!t) throw new BadRequestException('제목은 비울 수 없습니다.');
      row.title = t;
    }
    if (patch.body !== undefined) {
      const b = patch.body.trim();
      if (!b) throw new BadRequestException('본문은 비울 수 없습니다.');
      row.body = b;
    }
    if (patch.pinned !== undefined) row.pinned = patch.pinned;
    if (patch.link_url !== undefined) row.link_url = patch.link_url ?? null;

    return this.announcementRepository.save(row);
  }

  /**
   * 공지 삭제. 운영자만.
   */
  async deleteAnnouncement(
    groupId: number,
    announcementId: number,
    actorUserId: string,
  ): Promise<{ ok: true }> {
    await this.assertStaffOrAbove(groupId, actorUserId);
    const result = await this.announcementRepository.delete({
      id: announcementId,
      group_id: groupId,
    });
    if (result.affected === 0) {
      throw new NotFoundException('공지를 찾을 수 없습니다.');
    }
    return { ok: true };
  }

  /** 멤버 여부 확인 (공지 조회 권한 검증용). 멤버가 아니면 ForbiddenException. */
  private async assertMembership(groupId: number, userId: string): Promise<void> {
    const exists = await this.groupMemberRepository.findOne({
      where: { group_id: groupId, user_id: userId },
    });
    if (!exists && !isPlatformAdmin(userId)) {
      throw new ForbiddenException('클럽 멤버만 접근할 수 있습니다.');
    }
  }
}
