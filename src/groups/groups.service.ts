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
import { EntityManager, In, Repository } from 'typeorm';
import { randomInt } from 'crypto';
import { Group, SubscriptionStatus } from './entities/group.entity';
import {
  GroupMember,
  GroupRole,
  GROUP_ROLE_RANK,
  GROUP_MEMBERS_USER_UNIQUE,
} from './entities/group-member.entity';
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
import { isPlatformAdmin, platformAdminIds } from '../common/admin';
import { DiscordNotifierService } from '../common/discord-notifier.service';
import { isDuplicateKeyError } from '../common/db-errors';

/** 1인 1클럽: 이미 소속이 있는 사용자가 새 클럽을 만들려 할 때 (#169 F1, #173 관리자 직접 생성에도 사용) */
const F1_ALREADY_IN_CLUB =
  '이미 가입된 클럽이 있어 새 클럽을 만들 수 없습니다. 먼저 탈퇴 후 시도해주세요.';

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
   * 주의: `work` 안에서는 다른 커넥션으로 같은 users row를 수정하는 호출을 하면 잠금 대기에 걸린다.
   * 체험 시작은 `usersService.ensureClubTrialStarted(userId, manager)`처럼 같은 manager로 호출한다 (#173).
   *
   * #173: `group_members.user_id` 유니크 제약(UQ_group_members_user_id)이 DB 단의 최종 방어선이다.
   * 잠금을 거치지 않는 경로(직접 SQL·향후 추가 코드)가 생겨도 두 번째 소속은 ER_DUP_ENTRY → 409가 된다.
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
   * 멤버 row INSERT. 중복 키는 충돌한 키에 따라 정책 409 문구로 바꾼다 (#169 QA, #173).
   *  - `UQ_group_members_user_id`(1인 1클럽) 충돌 → `otherClub`
   *  - `PRIMARY`(group_id, user_id: 같은 클럽 중복) 충돌 → `sameClub` (없으면 `otherClub`)
   *  - 그 밖의 중복 키·키를 알 수 없는 오류 → 변환하지 않고 그대로 다시 던진다
   * `save`가 아니라 `insert`를 쓴다: 복합 PK 엔티티의 `save`는 기존 행이 있으면 UPDATE로 바뀌어
   * 충돌이 조용히 묻힐 수 있다.
   */
  private async insertMemberOrConflict(
    manager: EntityManager,
    member: Pick<GroupMember, 'group_id' | 'user_id' | 'role'>,
    messages: { otherClub: string; sameClub?: string },
  ): Promise<void> {
    try {
      await manager.insert(GroupMember, {
        group_id: member.group_id,
        user_id: member.user_id,
        role: member.role,
      });
    } catch (e: unknown) {
      if (isDuplicateKeyError(e, GROUP_MEMBERS_USER_UNIQUE)) {
        throw new ConflictException(messages.otherClub);
      }
      if (isDuplicateKeyError(e, 'PRIMARY')) {
        throw new ConflictException(messages.sameClub ?? messages.otherClub);
      }
      throw e;
    }
  }

  // ---------- 클럽 생성 신청 플로우 ----------

  /**
   * 클럽 생성 신청. 관리자들에게 푸시 발송.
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

    // 1인 1클럽 정책 (#169): 이미 소속 클럽이 있으면 신청 자체를 막는다.
    // PENDING 중복 검사보다 먼저 두어 가장 근본적인 사유를 보여 준다.
    if (await this.hasAnyMembership(params.requester_id)) {
      throw new ConflictException(F1_ALREADY_IN_CLUB);
    }

    // 동일 유저가 PENDING 상태로 이미 신청한 건이 있으면 차단
    const existing = await this.creationRequestRepository.findOne({
      where: {
        requester_id: params.requester_id,
        status: CreationRequestStatus.PENDING,
      },
    });
    if (existing) {
      throw new ConflictException('이미 심사 중인 신청이 있습니다.');
    }

    // 이미 승인된 클럽 이름 중복 차단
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

    const request = this.creationRequestRepository.create({
      requester_id: params.requester_id,
      name: trimmedName,
      description: params.description ?? null,
      activity_region: params.activity_region?.trim() || null,
      cover_image_url: params.cover_image_url ?? null,
      status: CreationRequestStatus.PENDING,
    });
    const saved = await this.creationRequestRepository.save(request);

    // 관리자 알림은 신청 성공과 분리한다: 어떤 채널이 실패해도 신청은 201로 응답.
    await this.notifyAdminsOfCreationRequest(saved, params.requester_id);
    return saved;
  }

  /**
   * 새 클럽 생성 신청을 관리자에게 알린다 (#123).
   * 1) 알림함 + FCM: 관리자 앱이 로그인 상태일 때만 푸시 도달
   * 2) Discord: 로그인 상태와 무관한 채널
   * 실패는 warn 로그만 남기고 throw 하지 않는다 (Discord 에러 채널 재보고 금지).
   */
  private async notifyAdminsOfCreationRequest(
    saved: GroupCreationRequest,
    requesterId: string,
  ): Promise<void> {
    const admins = platformAdminIds();
    if (admins.length > 0) {
      try {
        await this.notificationsService.createBulk(admins, {
          type: NotificationType.CLUB_CREATION_REQUEST,
          title: '새 클럽 생성 신청',
          body: `"${saved.name}" 생성 신청이 접수되었습니다.`,
          targetId: String(saved.id),
          actorId: requesterId,
        });
      } catch (err) {
        this.logger.warn(
          `[CreationRequest #${saved.id}] 관리자 알림 저장 실패 (신청은 접수됨): ${(err as Error).message}`,
        );
      }
    }

    void this.discord
      .notifyClubCreationRequest({
        id: saved.id,
        name: saved.name,
        description: saved.description,
        activityRegion: saved.activity_region,
        createdAt: saved.created_at ?? new Date(),
      })
      .catch((err: Error) =>
        this.logger.warn(
          `[CreationRequest #${saved.id}] Discord 알림 실패 (신청은 접수됨): ${err.message}`,
        ),
      );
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
    const F2_CONFLICT =
      '신청자가 이미 다른 클럽에 가입되어 있어 승인할 수 없습니다. 신청을 반려해주세요.';
    const group = await this.withMembershipLock(req.requester_id, async (manager) => {
      // #173 D3: 같은 신청을 동시에 두 번 승인하면 늦은 쪽은 순차 처리 때와 같은 400.
      // PENDING일 때만 바뀌는 조건부 UPDATE로 신청을 선점한다 (실패 시 아래 전부와 함께 롤백).
      const claimed = await manager.update(
        GroupCreationRequest,
        { id: req.id, status: CreationRequestStatus.PENDING },
        { status: CreationRequestStatus.APPROVED },
      );
      if (!claimed.affected) {
        throw new BadRequestException('이미 처리된 신청입니다.');
      }
      if (await this.hasAnyMembershipTx(manager, req.requester_id)) {
        throw new ConflictException(F2_CONFLICT);
      }
      const created = this.buildGroupEntity(req.requester_id, {
        name: req.name,
        description: req.description ?? undefined,
        activity_region: req.activity_region,
        cover_image_url: req.cover_image_url ?? undefined,
      });
      await manager.save(Group, created);
      await this.insertMemberOrConflict(
        manager,
        { group_id: created.id, user_id: req.requester_id, role: GroupRole.OWNER },
        { otherClub: F2_CONFLICT },
      );
      await manager.update(GroupCreationRequest, { id: req.id }, { approved_group_id: created.id });
      // 계정 체험 시작(멱등)도 같은 트랜잭션: 실패하면 클럽·멤버·신청 변경과 함께 롤백 (#173)
      await this.usersService.ensureClubTrialStarted(req.requester_id, manager);
      return created;
    });
    // 커밋된 뒤에만 메모리 객체를 갱신한다 (롤백 시 PENDING 그대로)
    req.status = CreationRequestStatus.APPROVED;
    req.approved_group_id = group.id;

    // 커밋 뒤 후속 처리: 배지·체험 알림·승인 알림 (롤백·409면 여기까지 오지 않는다)
    this.afterGroupCreated(req.requester_id, group);

    await this.notificationsService.create({
      userId: req.requester_id,
      type: NotificationType.CLUB_CREATION_APPROVED,
      title: '클럽 생성 승인',
      body: `"${req.name}" 클럽이 승인되어 생성되었습니다.`,
      targetId: String(group.id),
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
   * 새로운 클럽 생성 (생성자는 ADMIN 권한 부여).
   * 플랫폼 관리자가 직접 만든 클럽은 곧바로 `active`, 그 외는 30일 체험판.
   */
  async createGroup(user_id: string, createData: Partial<Group>) {
    // #173 (PRD D1-a): 플랫폼 관리자도 1인 1클럽. DB 유니크 제약이 관리자에게도 걸리므로
    // 서비스에서 먼저 같은 F1 문구 409로 막는다. 클럽·OWNER·체험 시작을 한 트랜잭션으로 커밋.
    const group = await this.withMembershipLock(user_id, async (manager) => {
      if (await this.hasAnyMembershipTx(manager, user_id)) {
        throw new ConflictException(F1_ALREADY_IN_CLUB);
      }
      const created = this.buildGroupEntity(user_id, createData);
      await manager.save(Group, created);
      await this.insertMemberOrConflict(
        manager,
        { group_id: created.id, user_id, role: GroupRole.OWNER },
        { otherClub: F1_ALREADY_IN_CLUB },
      );
      // 계정 단위 클럽 체험 시작 (아직 시작하지 않은 경우에만 설정, 멱등)
      await this.usersService.ensureClubTrialStarted(user_id, manager);
      return created;
    });

    this.afterGroupCreated(user_id, group);
    return group;
  }

  /**
   * 클럽 엔티티 구성 (저장 안 함). 플랫폼 관리자 생성분은 `active`, 그 외는 30일 체험판.
   */
  private buildGroupEntity(user_id: string, createData: Partial<Group>): Group {
    const isCreatorPlatformAdmin = isPlatformAdmin(user_id);

    let subscriptionOverrides: Partial<Group>;
    if (isCreatorPlatformAdmin) {
      subscriptionOverrides = {
        subscription_status: SubscriptionStatus.ACTIVE,
        trial_started_at: null,
        trial_expires_at: null,
      };
    } else {
      const now = new Date();
      const expires = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
      subscriptionOverrides = {
        subscription_status: SubscriptionStatus.TRIAL,
        trial_started_at: now,
        trial_expires_at: expires,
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
  private afterGroupCreated(user_id: string, group: Group): void {
    const isCreatorPlatformAdmin = isPlatformAdmin(user_id);

    // 신규 멤버십 발생 → club_joined 배지 평가 (실패해도 클럽 생성 흐름 차단 X).
    void this.badgesService
      .checkAndAward(user_id)
      .catch((err) => console.error('[Groups] 클럽 생성 후 배지 평가 실패:', err));

    // 비-어드민 클럽: 클럽장에게 무료 체험 시작 알림 (실패해도 생성 흐름 차단 X).
    if (!isCreatorPlatformAdmin) {
      void this.notificationsService
        .create({
          userId: user_id,
          type: NotificationType.CLUB_TRIAL_STARTED,
          title: '클럽 무료 체험 시작 🎉',
          body: `"${group.name}" 클럽 30일 무료 체험이 시작됐어요. 만료 전에 안내해 드릴게요.`,
          targetId: String(group.id),
        })
        .catch((err) => console.error('[Groups] 체험 시작 알림 실패:', err));
    }
  }

  /**
   * 기존 Group row들의 체험판 필드를 backfill.
   * 서비스 부팅 시 1회 실행. 이미 채워진 row는 건너뜀.
   */
  async onModuleInit() {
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
        { group_id: group.id, user_id: userId, role: GroupRole.MEMBER },
        { otherClub: OTHER_CLUB, sameClub: '이미 가입된 클럽입니다.' },
      );

      // 계정 단위 클럽 체험 시작(멱등) — 멤버 추가와 같은 트랜잭션 (#173)
      await this.usersService.ensureClubTrialStarted(userId, manager);
    });

    // 커밋 뒤: 신규 멤버십 → 배지 평가 (실패해도 가입 흐름 차단 X)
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
      // 상태 변경: PENDING일 때만 바뀌는 조건부 UPDATE (#173 D3).
      // 같은 신청을 동시에 두 번 승인하면 늦은 쪽은 순차 처리 때와 같은 404.
      const claimed = await manager.update(
        GroupJoinRequest,
        { id: request.id, group_id: groupId, status: JoinRequestStatus.PENDING },
        { status: JoinRequestStatus.APPROVED },
      );
      if (!claimed.affected) {
        throw new NotFoundException('가입 신청을 찾을 수 없습니다.');
      }

      if (await this.hasAnyMembershipTx(manager, request.user_id)) {
        throw new ConflictException(F3_CONFLICT);
      }

      // 멤버 추가
      await this.insertMemberOrConflict(
        manager,
        { group_id: groupId, user_id: request.user_id, role: GroupRole.MEMBER },
        { otherClub: F3_CONFLICT },
      );

      // 신규 멤버의 계정 단위 클럽 체험 시작 (멱등) — 같은 트랜잭션 (#173)
      await this.usersService.ensureClubTrialStarted(request.user_id, manager);
    });
    // 커밋된 뒤에만 메모리 객체를 갱신한다 (롤백 시 PENDING 그대로)
    request.status = JoinRequestStatus.APPROVED;

    // 커밋 뒤: 신규 멤버십 발생 → club_joined 배지 평가 (실패해도 승인 흐름 차단 X).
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
