import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { GroupsService } from './groups.service';
import {
  CreationRejectReason,
  CreationRequestStatus,
} from './entities/group-creation-request.entity';
import { GroupJoinRequest, JoinRequestStatus } from './entities/group-join-request.entity';
import { GroupCreationRequest } from './entities/group-creation-request.entity';
import { Group } from './entities/group.entity';
import { GroupMember } from './entities/group-member.entity';
import { NotificationType } from '../notifications/entities/notification.entity';
import { User } from '../users/entities/user.entity';

/**
 * #123: 클럽 생성 신청 알림 → #206: 승인제 폐지, 즉시 생성 + Discord 생성 알림만.
 * 레포지토리·알림 서비스는 목으로 대체한다.
 */
describe('GroupsService — 클럽 생성 신청 알림 (#123)', () => {
  let creationRepo: {
    findOne: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    update: jest.Mock;
    count: jest.Mock;
  };
  let groupRepo: { findOne: jest.Mock; create: jest.Mock; save: jest.Mock };
  let memberRepo: {
    findOne: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    manager: { transaction: jest.Mock };
  };
  let txManager: { findOne: jest.Mock; save: jest.Mock };
  let joinRepo: { findOne: jest.Mock; save: jest.Mock; update: jest.Mock };
  let users: { ensureClubTrialStarted: jest.Mock; findById: jest.Mock };
  /** #207: 잠금 트랜잭션 안에서 읽고 쓰는 신청자 users row (계정 체험 값) */
  let userRow: {
    id: string;
    club_trial_started_at: Date | null;
    club_trial_expires_at: Date | null;
  };
  let userSave: jest.Mock;
  let badges: { checkAndAward: jest.Mock };
  let notifications: { createBulk: jest.Mock; create: jest.Mock };
  let discord: { notifyClubCreated: jest.Mock };
  let service: GroupsService;

  beforeEach(() => {
    process.env.ADMIN_USER_IDS = 'admin-uuid';
    creationRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((v: object) => v),
      save: jest.fn(async (v: object) => ({
        id: 42,
        created_at: new Date('2026-11-30T00:00:00Z'),
        ...v,
      })),
      // #173 QA: 반려·취소도 PENDING 조건부 UPDATE. 기본은 1행 갱신.
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      // #206: 24시간 생성 횟수. 기본 0건.
      count: jest.fn().mockResolvedValue(0),
    };
    groupRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((v: object) => v),
      save: jest.fn((g: { id?: number; created_at?: Date }) =>
        Promise.resolve(
          Object.assign(g, { id: 99, created_at: new Date('2026-12-08T00:00:00Z') }),
        ),
      ),
    };
    // 기본: 어느 클럽에도 소속 없음
    memberRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((v: object) => v),
      save: jest.fn((v: object) => Promise.resolve(v)),
      manager: { transaction: jest.fn() },
    };
    joinRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      save: jest.fn((v: object) => Promise.resolve(v)),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    // #169 QA: 잠금 트랜잭션의 EntityManager 목. 엔티티별로 기존 레포 목에 위임해
    // 트랜잭션 안/밖 호출을 같은 목으로 검증한다. users 잠금 조회는 txManager.findOne에 기록.
    userRow = { id: 'user-uuid', club_trial_started_at: null, club_trial_expires_at: null };
    userSave = jest.fn((v: typeof userRow) => {
      userRow = { ...v };
      return Promise.resolve(v);
    });
    txManager = {
      findOne: jest.fn((entity: unknown, opts: object): Promise<unknown> => {
        if (entity === User) return Promise.resolve({ ...userRow });
        if (entity === GroupMember) return memberRepo.findOne(opts) as Promise<unknown>;
        return Promise.reject(new Error(`unexpected findOne ${String(entity)}`));
      }),
      save: jest.fn((entity: unknown, v: object): Promise<unknown> => {
        const route = new Map<unknown, jest.Mock>([
          [GroupMember, memberRepo.save],
          [Group, groupRepo.save],
          [GroupCreationRequest, creationRepo.save],
          [GroupJoinRequest, joinRepo.save],
          [User, userSave],
        ]);
        const target = route.get(entity);
        if (!target) return Promise.reject(new Error(`unexpected save ${String(entity)}`));
        return target(v) as Promise<unknown>;
      }),
    };
    memberRepo.manager.transaction.mockImplementation(
      async (cb: (m: unknown) => Promise<unknown>) => cb(txManager),
    );
    users = {
      ensureClubTrialStarted: jest.fn().mockResolvedValue(undefined),
      findById: jest.fn(() => Promise.resolve({ ...userRow })),
    };
    badges = { checkAndAward: jest.fn().mockResolvedValue(undefined) };
    notifications = {
      createBulk: jest.fn().mockResolvedValue(undefined),
      create: jest.fn().mockResolvedValue(undefined),
    };
    discord = { notifyClubCreated: jest.fn().mockResolvedValue(undefined) };

    service = new GroupsService(
      groupRepo as never,
      memberRepo as never, // groupMemberRepository
      joinRepo as never, // joinRequestRepository
      creationRepo as never,
      {} as never, // announcementRepository
      {} as never, // gameRepository
      notifications as never,
      badges as never, // badgesService
      users as never, // usersService
      discord as never,
    );
  });

  const params = {
    requester_id: 'user-uuid',
    name: '스트라이크 클럽',
    description: '소개',
    activity_region: '서울 강남구',
  };

  describe('#206: 즉시 생성', () => {
    it('201 응답: status=approved + approved_group_id, 클럽·OWNER·신청 row가 한 트랜잭션에서 저장', async () => {
      const saved = await service.createCreationRequest(params);

      expect(saved).toMatchObject({
        id: 42,
        status: CreationRequestStatus.APPROVED,
        approved_group_id: 99,
        requester_id: 'user-uuid',
        name: '스트라이크 클럽',
      });
      expect(memberRepo.manager.transaction).toHaveBeenCalledTimes(1);
      const savedEntities = txManager.save.mock.calls.map(([e]: [unknown]) => e);
      // #207: 계정 체험이 비어 있던 유저 → 같은 트랜잭션에서 users 기록이 먼저
      expect(savedEntities).toEqual([User, Group, GroupMember, GroupCreationRequest]);
      expect(memberRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({ group_id: 99, user_id: 'user-uuid', role: 'OWNER' }),
      );
      // 트랜잭션 밖 단독 저장 없음 (신청 row는 트랜잭션 안에서만 1회 저장)
      expect(creationRepo.save).toHaveBeenCalledTimes(1);
    });

    it('일반 유저 클럽은 30일 체험판으로 생성된다', async () => {
      await service.createCreationRequest(params);
      const group = groupRepo.save.mock.calls[0][0] as {
        subscription_status: string;
        trial_started_at: Date;
        trial_expires_at: Date;
      };
      expect(group.subscription_status).toBe('trial');
      expect(group.trial_expires_at.getTime() - group.trial_started_at.getTime()).toBe(
        30 * 24 * 60 * 60 * 1000,
      );
    });

    it('후속 처리: 배지, 신청자에게 CLUB_CREATION_APPROVED(생성 완료 문구) 1건, 관리자 알림함은 없음', async () => {
      await service.createCreationRequest(params);

      // #207: 계정 체험은 잠금 트랜잭션 안에서 기록하므로 커밋 뒤 ensureClubTrialStarted는 부르지 않는다
      expect(users.ensureClubTrialStarted).not.toHaveBeenCalled();
      expect(userRow.club_trial_started_at).toBeInstanceOf(Date);
      expect(badges.checkAndAward).toHaveBeenCalledWith('user-uuid');
      const approved = notifications.create.mock.calls.filter(
        ([n]: [{ type: NotificationType }]) => n.type === NotificationType.CLUB_CREATION_APPROVED,
      );
      expect(approved).toHaveLength(1);
      expect(approved[0][0]).toMatchObject({
        userId: 'user-uuid',
        title: '클럽 생성 완료',
        body: '"스트라이크 클럽" 클럽이 생성되었습니다.',
        targetId: '99',
        actorId: null,
      });
      expect(notifications.createBulk).not.toHaveBeenCalled();
      expect(
        notifications.create.mock.calls.some(
          ([n]: [{ type: NotificationType }]) => n.type === NotificationType.CLUB_CREATION_REQUEST,
        ),
      ).toBe(false);
    });

    it('Discord에는 생성 알림 1회 (클럽 ID·이름·지역·소개·시각만)', async () => {
      await service.createCreationRequest(params);
      expect(discord.notifyClubCreated).toHaveBeenCalledTimes(1);
      expect(discord.notifyClubCreated).toHaveBeenCalledWith({
        groupId: 99,
        name: '스트라이크 클럽',
        description: '소개',
        activityRegion: '서울 강남구',
        createdAt: new Date('2026-12-08T00:00:00Z'),
      });
    });

    it('Discord 전송이 reject 돼도 생성은 성공한다', async () => {
      discord.notifyClubCreated.mockRejectedValueOnce(new Error('webhook 404'));
      await expect(service.createCreationRequest(params)).resolves.toMatchObject({
        status: CreationRequestStatus.APPROVED,
      });
      await new Promise((r) => setImmediate(r)); // unhandled rejection 없는지 확인
    });

    it('신청자 알림 저장이 실패해도 생성은 성공하고 Discord 알림은 나간다', async () => {
      notifications.create.mockRejectedValue(new Error('db down'));
      await expect(service.createCreationRequest(params)).resolves.toMatchObject({
        approved_group_id: 99,
      });
      expect(discord.notifyClubCreated).toHaveBeenCalledTimes(1);
    });

    it('OWNER 등록 실패 시 트랜잭션 전체가 실패 → 신청 row 저장·후속 알림·Discord 없음 (롤백)', async () => {
      memberRepo.save.mockRejectedValueOnce(new Error('connection lost'));
      await expect(service.createCreationRequest(params)).rejects.toThrow('connection lost');
      expect(creationRepo.save).not.toHaveBeenCalled();
      expect(users.ensureClubTrialStarted).not.toHaveBeenCalled();
      expect(notifications.create).not.toHaveBeenCalled();
      expect(discord.notifyClubCreated).not.toHaveBeenCalled();
    });

    it('신청 row 저장 실패도 트랜잭션 오류로 전파된다 (클럽만 남지 않음)', async () => {
      creationRepo.save.mockRejectedValueOnce(new Error('insert failed'));
      await expect(service.createCreationRequest(params)).rejects.toThrow('insert failed');
      expect(discord.notifyClubCreated).not.toHaveBeenCalled();
    });

    it('트랜잭션 안 재검사에서 소속이 생겼으면 409 + 1인 1클럽 문구', async () => {
      memberRepo.findOne
        .mockResolvedValueOnce(null) // 사전 검사
        .mockResolvedValueOnce({ id: 1, group_id: 3, user_id: 'user-uuid' }); // 잠금 후 재검사
      await expect(service.createCreationRequest(params)).rejects.toThrow(
        new ConflictException(
          '이미 가입된 클럽이 있어 새 클럽을 만들 수 없습니다. 먼저 탈퇴 후 시도해주세요.',
        ),
      );
      expect(groupRepo.save).not.toHaveBeenCalled();
      expect(discord.notifyClubCreated).not.toHaveBeenCalled();
    });

    it('기존 PENDING 신청이 있으면 409 + 안내 문구, 생성·알림·Discord 없음', async () => {
      creationRepo.findOne.mockResolvedValueOnce({ id: 1, status: CreationRequestStatus.PENDING });
      await expect(service.createCreationRequest(params)).rejects.toThrow(
        new ConflictException(
          '심사 중인 이전 신청이 있어요. 내 클럽 화면에서 신청을 취소한 뒤 다시 만들어주세요.',
        ),
      );
      expect(groupRepo.save).not.toHaveBeenCalled();
      expect(discord.notifyClubCreated).not.toHaveBeenCalled();
      expect(notifications.createBulk).not.toHaveBeenCalled();
    });
  });

  describe('#206 D8: 24시간 생성 횟수 제한', () => {
    const LIMIT_MSG = '클럽은 하루 최대 2번까지 만들 수 있어요. 내일 다시 시도해주세요.';

    it('최근 24시간 APPROVED 생성 건수를 requester_id·status·created_at 조건으로 센다', async () => {
      const before = Date.now();
      await service.createCreationRequest(params);
      expect(creationRepo.count).toHaveBeenCalledTimes(1);
      const where = (creationRepo.count.mock.calls[0][0] as {
        where: { requester_id: string; status: string; created_at: { value: Date } };
      }).where;
      expect(where.requester_id).toBe('user-uuid');
      expect(where.status).toBe(CreationRequestStatus.APPROVED);
      const since = where.created_at.value.getTime();
      expect(before - since).toBeGreaterThanOrEqual(24 * 3600_000 - 1000);
      expect(before - since).toBeLessThanOrEqual(24 * 3600_000 + 1000);
    });

    it('24시간 안 1건이면 2번째 생성 허용', async () => {
      creationRepo.count.mockResolvedValueOnce(1);
      await expect(service.createCreationRequest(params)).resolves.toMatchObject({
        status: CreationRequestStatus.APPROVED,
      });
    });

    it('24시간 안 2건이면 3번째는 409 + 제한 문구, 생성·Discord 없음', async () => {
      creationRepo.count.mockResolvedValueOnce(2);
      await expect(service.createCreationRequest(params)).rejects.toThrow(
        new ConflictException(LIMIT_MSG),
      );
      expect(memberRepo.manager.transaction).not.toHaveBeenCalled();
      expect(groupRepo.save).not.toHaveBeenCalled();
      expect(discord.notifyClubCreated).not.toHaveBeenCalled();
    });

    it('플랫폼 관리자는 제한을 받지 않는다 (count 조회 자체 생략)', async () => {
      creationRepo.count.mockResolvedValue(5);
      await expect(
        service.createCreationRequest({ ...params, requester_id: 'admin-uuid' }),
      ).resolves.toMatchObject({ status: CreationRequestStatus.APPROVED });
      expect(creationRepo.count).not.toHaveBeenCalled();
    });
  });

  describe('#207: 클럽 체험은 계정당 1회 30일 (재생성으로 다시 시작되지 않음)', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const EXPIRED_CREATE =
      '클럽 무료 체험(계정당 30일)이 이미 끝나 새 클럽을 만들 수 없어요. 계속 이용하려면 문의해주세요.';
    const EXPIRED_APPROVE =
      '신청자의 클럽 무료 체험이 이미 끝나 승인할 수 없습니다. 신청을 반려해주세요.';

    type SavedGroup = {
      subscription_status: string;
      trial_started_at: Date | null;
      trial_expires_at: Date | null;
    };
    const savedGroup = (i = 0): SavedGroup =>
      (groupRepo.save.mock.calls as Array<[SavedGroup]>)[i][0];
    const trialNotices = () =>
      notifications.create.mock.calls
        .map(([n]: [{ type: NotificationType; title: string; body: string }]) => n)
        .filter((n) => n.type === NotificationType.CLUB_TRIAL_STARTED);
    const flush = () => new Promise((r) => setImmediate(r));

    it('첫 생성: 계정 체험을 같은 트랜잭션에서 기록하고, 클럽 체험값은 계정 값과 정확히 같다(+30일)', async () => {
      const before = Date.now();
      await service.createCreationRequest(params);
      const g = savedGroup();
      expect(userRow.club_trial_started_at).not.toBeNull();
      expect(g.trial_started_at!.getTime()).toBe(userRow.club_trial_started_at!.getTime());
      expect(g.trial_expires_at!.getTime()).toBe(userRow.club_trial_expires_at!.getTime());
      expect(g.trial_expires_at!.getTime() - g.trial_started_at!.getTime()).toBe(30 * DAY);
      expect(g.trial_started_at!.getTime()).toBeGreaterThanOrEqual(before);
      // users 기록은 잠금 트랜잭션 안 (txManager.save)
      expect(userSave).toHaveBeenCalledTimes(1);
      await flush();
      expect(trialNotices()).toHaveLength(1);
      expect(trialNotices()[0]).toMatchObject({
        title: '클럽 무료 체험 시작 🎉',
        body: '"스트라이크 클럽" 클럽 30일 무료 체험이 시작됐어요. 만료 전에 안내해 드릴게요.',
      });
    });

    it('생성 → 삭제 → 재생성: 새 클럽 만료일이 첫 클럽과 같고 늘어나지 않는다', async () => {
      await service.createCreationRequest(params);
      const first = savedGroup();
      const firstExpires = first.trial_expires_at!.getTime();

      // 혼자 탈퇴(클럽 삭제) 뒤 다시 생성. 소속 없음 상태는 기본 목 그대로.
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * DAY);
      try {
        await service.createCreationRequest({ ...params, name: '다시 만든 클럽' });
      } finally {
        nowSpy.mockRestore();
      }
      const second = savedGroup(1);
      expect(second.trial_expires_at!.getTime()).toBe(firstExpires);
      expect(second.trial_started_at!.getTime()).toBe(first.trial_started_at!.getTime());
      // 계정 체험은 다시 기록하지 않는다
      expect(userSave).toHaveBeenCalledTimes(1);
    });

    it('재생성 체험 알림: "이어서 이용 중" + 남은 일수(올림) 1건', async () => {
      const now = Date.now();
      userRow.club_trial_started_at = new Date(now - 20 * DAY);
      userRow.club_trial_expires_at = new Date(now + 9 * DAY + 60_000); // 9일 1분 → 10일
      await service.createCreationRequest(params);
      await flush();
      expect(trialNotices()).toHaveLength(1);
      expect(trialNotices()[0]).toMatchObject({
        title: '클럽 무료 체험 이어서 이용 중',
        body: '"스트라이크 클럽" 클럽이 만들어졌어요. 무료 체험이 10일 남았어요.',
      });
      expect(userSave).not.toHaveBeenCalled();
    });

    it('다른 클럽 가입으로 계정 체험이 시작된 유저가 생성하면 클럽 만료일 = 계정 만료일 (남은 기간만)', async () => {
      const started = new Date(Date.now() - 20 * DAY);
      const expires = new Date(started.getTime() + 30 * DAY);
      userRow.club_trial_started_at = started;
      userRow.club_trial_expires_at = expires;
      await service.createCreationRequest(params);
      expect(savedGroup().trial_started_at).toEqual(started);
      expect(savedGroup().trial_expires_at).toEqual(expires);
      expect(savedGroup().subscription_status).toBe('trial');
    });

    it('계정 체험 만료 유저: 403 + club_trial_expired + 문구, 클럽·신청 row·OWNER·알림·Discord 없음, 24h 카운트도 안 셈', async () => {
      userRow.club_trial_started_at = new Date(Date.now() - 40 * DAY);
      userRow.club_trial_expires_at = new Date(Date.now() - 10 * DAY);

      const err = await service.createCreationRequest(params).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as ForbiddenException).getStatus()).toBe(403);
      expect((err as ForbiddenException).getResponse()).toEqual({
        statusCode: 403,
        message: EXPIRED_CREATE,
        code: 'club_trial_expired',
      });
      expect(memberRepo.manager.transaction).not.toHaveBeenCalled();
      expect(groupRepo.save).not.toHaveBeenCalled();
      expect(memberRepo.save).not.toHaveBeenCalled();
      expect(creationRepo.save).not.toHaveBeenCalled();
      expect(creationRepo.count).not.toHaveBeenCalled();
      await flush();
      expect(notifications.create).not.toHaveBeenCalled();
      expect(discord.notifyClubCreated).not.toHaveBeenCalled();
    });

    it('사전 검사를 통과한 뒤 잠금 안에서 만료가 확인돼도 403이고 아무것도 저장되지 않는다(롤백)', async () => {
      // 사전 검사 시점에는 아직 유효 → 잠금 안 재확인 시점에는 만료 (경계 경합)
      users.findById.mockResolvedValueOnce({
        id: 'user-uuid',
        club_trial_expires_at: new Date(Date.now() + 1000),
      });
      userRow.club_trial_started_at = new Date(Date.now() - 30 * DAY);
      userRow.club_trial_expires_at = new Date(Date.now() - 1);
      await expect(service.createCreationRequest(params)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(groupRepo.save).not.toHaveBeenCalled();
      expect(creationRepo.save).not.toHaveBeenCalled();
      expect(discord.notifyClubCreated).not.toHaveBeenCalled();
    });

    it('경계: 만료 1초 전에는 성공(만료일 = 계정 값), 만료 시각 정각에는 403', async () => {
      const fixedNow = new Date('2026-12-08T03:00:00Z').getTime();
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(fixedNow);
      try {
        userRow.club_trial_started_at = new Date(fixedNow + 1000 - 30 * DAY);
        userRow.club_trial_expires_at = new Date(fixedNow + 1000);
        await service.createCreationRequest(params);
        expect(savedGroup().trial_expires_at!.getTime()).toBe(fixedNow + 1000);

        nowSpy.mockReturnValue(fixedNow + 1000); // 정각
        memberRepo.manager.transaction.mockClear();
        await expect(
          service.createCreationRequest({ ...params, name: '정각 클럽' }),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(memberRepo.manager.transaction).not.toHaveBeenCalled();
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('플랫폼 관리자: 계정 체험 검사·기록 없이 active, 체험값 null, 체험 알림 없음', async () => {
      userRow.club_trial_expires_at = new Date(Date.now() - 10 * DAY); // 만료여도 무관
      await service.createCreationRequest({ ...params, requester_id: 'admin-uuid' });
      expect(users.findById).not.toHaveBeenCalled();
      expect(userSave).not.toHaveBeenCalled();
      expect(savedGroup()).toMatchObject({
        subscription_status: 'active',
        trial_started_at: null,
        trial_expires_at: null,
      });
      await flush();
      expect(trialNotices()).toHaveLength(0);
    });

    it('관리자 직접 생성(createGroup)은 active, 비관리자 직접 호출은 403 (30일 새로 만드는 경로 없음)', async () => {
      const g = await service.createGroup('admin-uuid', { name: '관리자 클럽' });
      expect(g).toMatchObject({ subscription_status: 'active', trial_expires_at: null });
      await expect(service.createGroup('user-uuid', { name: 'x' })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    describe('기존 PENDING 신청 승인 경로 (D2)', () => {
      const pending = () => ({
        id: 7,
        requester_id: 'user-uuid',
        name: '승인 클럽',
        description: null,
        activity_region: null,
        cover_image_url: null,
        status: CreationRequestStatus.PENDING,
      });

      it('진행 중인 계정 체험이면 승인된 클럽도 계정 만료일을 물려받는다', async () => {
        const expires = new Date(Date.now() + 3 * DAY);
        userRow.club_trial_started_at = new Date(expires.getTime() - 30 * DAY);
        userRow.club_trial_expires_at = expires;
        creationRepo.findOne.mockResolvedValueOnce(pending());
        const { group } = await service.approveCreationRequest(7, 'admin-uuid');
        expect(group.trial_expires_at).toEqual(expires);
      });

      it('신청자 계정 체험이 끝났으면 409 + D2 문구, club_trial_expired 코드 없음, PENDING 유지·생성 없음', async () => {
        userRow.club_trial_started_at = new Date(Date.now() - 40 * DAY);
        userRow.club_trial_expires_at = new Date(Date.now() - 10 * DAY);
        const req = pending();
        creationRepo.findOne.mockResolvedValueOnce(req);

        const err = await service.approveCreationRequest(7, 'admin-uuid').then(
          () => null,
          (e: unknown) => e,
        );
        expect(err).toEqual(new ConflictException(EXPIRED_APPROVE));
        expect(JSON.stringify((err as ConflictException).getResponse())).not.toContain(
          'club_trial_expired',
        );
        expect(req.status).toBe(CreationRequestStatus.PENDING);
        expect(groupRepo.save).not.toHaveBeenCalled();
        expect(creationRepo.save).not.toHaveBeenCalled();
        expect(notifications.create).not.toHaveBeenCalled();
      });
    });

    it('클럽 저장 실패 시 트랜잭션 전체 실패 → 후속 알림 없음 (계정 체험 기록도 같은 트랜잭션이라 함께 롤백)', async () => {
      groupRepo.save.mockRejectedValueOnce(new Error('insert group failed'));
      await expect(service.createCreationRequest(params)).rejects.toThrow('insert group failed');
      // 계정 기록은 트랜잭션 매니저(txManager.save)로만 이뤄졌고, 별도 커넥션(usersService) 기록은 없다
      expect(userSave).toHaveBeenCalledTimes(1);
      expect((txManager.save.mock.calls as Array<[unknown]>)[0][0]).toBe(User);
      expect(users.ensureClubTrialStarted).not.toHaveBeenCalled();
      expect(discord.notifyClubCreated).not.toHaveBeenCalled();
    });

    it('trialNotice: 남은 일수는 올림, 최소 1일', () => {
      const now = 1_000_000_000_000;
      const g = (ms: number) => ({ name: 'C', trial_expires_at: new Date(now + ms) });
      expect(GroupsService.trialNotice(g(1), false, now).body).toContain('1일 남았어요');
      expect(GroupsService.trialNotice(g(DAY), false, now).body).toContain('1일 남았어요');
      expect(GroupsService.trialNotice(g(DAY + 1), false, now).body).toContain('2일 남았어요');
      expect(GroupsService.trialNotice(g(DAY), true, now).title).toBe('클럽 무료 체험 시작 🎉');
    });
  });

  it('AC-11: 비관리자는 승인·반려·목록 API에서 403', async () => {
    await expect(service.approveCreationRequest(1, 'user-uuid')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(
      service.rejectCreationRequest(1, 'user-uuid', CreationRejectReason.OTHER),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.listCreationRequestsForAdmin('user-uuid')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  describe('AC-16: 승인·반려 시 신청자 알림 회귀', () => {
    const pendingRequest = () => ({
      id: 7,
      requester_id: 'user-uuid',
      name: '스트라이크 클럽',
      description: '소개',
      activity_region: '서울 강남구',
      cover_image_url: null,
      status: CreationRequestStatus.PENDING,
    });

    it('AC-16: 관리자가 승인하면 신청자에게 CLUB_CREATION_APPROVED 알림 1회', async () => {
      creationRepo.findOne.mockResolvedValueOnce(pendingRequest());
      // #169 QA: 승인은 createGroup 대신 잠금 트랜잭션 안에서 클럽을 만든다. 저장 결과만 목으로 대체.
      Object.assign(groupRepo, {
        create: jest.fn((v: object) => v),
        save: jest.fn((g: { id?: number }) => Promise.resolve(Object.assign(g, { id: 99 }))),
      });

      const result = await service.approveCreationRequest(7, 'admin-uuid');

      expect(result.group).toMatchObject({ id: 99, name: '스트라이크 클럽' });
      expect(result.request.status).toBe(CreationRequestStatus.APPROVED);
      // 승인 알림 1회 (체험 시작 알림 CLUB_TRIAL_STARTED는 기존 createGroup과 같이 별도로 나감)
      const approvedCalls = notifications.create.mock.calls.filter(
        ([n]: [{ type: NotificationType }]) => n.type === NotificationType.CLUB_CREATION_APPROVED,
      );
      expect(approvedCalls).toHaveLength(1);
      expect(notifications.create).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-uuid',
          type: NotificationType.CLUB_CREATION_APPROVED,
          targetId: '99',
          actorId: 'admin-uuid',
        }),
      );
    });

    it('AC-16: 관리자가 반려하면 신청자에게 CLUB_CREATION_REJECTED 알림 1회', async () => {
      creationRepo.findOne.mockResolvedValueOnce(pendingRequest());

      const result = await service.rejectCreationRequest(
        7,
        'admin-uuid',
        CreationRejectReason.OTHER,
      );

      expect(result.status).toBe(CreationRequestStatus.REJECTED);
      expect(notifications.create).toHaveBeenCalledTimes(1);
      expect(notifications.create).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-uuid',
          type: NotificationType.CLUB_CREATION_REJECTED,
          targetId: '7',
          actorId: 'admin-uuid',
        }),
      );
    });
  });

  describe('#169: 1인 1클럽 정책 — 생성 신청·생성 승인·가입 승인', () => {
    const MEMBERSHIP = { id: 5, group_id: 3, user_id: 'user-uuid' };
    const F1 = '이미 가입된 클럽이 있어 새 클럽을 만들 수 없습니다. 먼저 탈퇴 후 시도해주세요.';
    const F2 = '신청자가 이미 다른 클럽에 가입되어 있어 승인할 수 없습니다. 신청을 반려해주세요.';
    const F3 = '신청자가 이미 다른 클럽에 가입되어 있어 승인할 수 없습니다.';

    const pendingCreation = () => ({
      id: 7,
      requester_id: 'user-uuid',
      name: '스트라이크 클럽',
      description: null,
      activity_region: null,
      cover_image_url: null,
      status: CreationRequestStatus.PENDING,
    });

    describe('F1 생성 (a)', () => {
      it('소속 클럽이 있으면 409 + F1 문구, row·알림·Discord 없음', async () => {
        memberRepo.findOne.mockResolvedValueOnce(MEMBERSHIP);
        await expect(service.createCreationRequest(params)).rejects.toThrow(
          new ConflictException(F1),
        );
        expect(memberRepo.findOne).toHaveBeenCalledWith({ where: { user_id: 'user-uuid' } });
        expect(creationRepo.save).not.toHaveBeenCalled();
        expect(notifications.createBulk).not.toHaveBeenCalled();
        expect(discord.notifyClubCreated).not.toHaveBeenCalled();
      });

      it('소속 있음 + 본인 PENDING 신청 있음 → F1 문구가 먼저 (검사 순서)', async () => {
        memberRepo.findOne.mockResolvedValueOnce(MEMBERSHIP);
        creationRepo.findOne.mockResolvedValueOnce({
          id: 1,
          status: CreationRequestStatus.PENDING,
        });
        await expect(service.createCreationRequest(params)).rejects.toThrow(F1);
        expect(creationRepo.findOne).not.toHaveBeenCalled();
      });

      it('빈 이름은 소속 여부와 무관하게 400이 먼저', async () => {
        memberRepo.findOne.mockResolvedValueOnce(MEMBERSHIP);
        await expect(
          service.createCreationRequest({ ...params, name: '  ' }),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(memberRepo.findOne).not.toHaveBeenCalled();
      });

      it('소속 없음 → 기존 409(심사 중·클럽 이름 중복·검토 중 이름 중복) 회귀', async () => {
        creationRepo.findOne.mockResolvedValueOnce({ id: 1 });
        await expect(service.createCreationRequest(params)).rejects.toThrow(
          '심사 중인 이전 신청이 있어요. 내 클럽 화면에서 신청을 취소한 뒤 다시 만들어주세요.',
        );

        groupRepo.findOne.mockResolvedValueOnce({ id: 2 });
        await expect(service.createCreationRequest(params)).rejects.toThrow(
          '이미 사용 중인 클럽 이름입니다.',
        );

        creationRepo.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 3 });
        await expect(service.createCreationRequest(params)).rejects.toThrow(
          '동일한 이름으로 검토 중인 신청이 있습니다.',
        );
        expect(creationRepo.save).not.toHaveBeenCalled();
      });
    });

    describe('F2 생성 승인 (b)', () => {
      it('신청자가 그 사이 다른 클럽에 가입했으면 409 + F2, PENDING 유지·생성·알림 없음', async () => {
        const req = pendingCreation();
        creationRepo.findOne.mockResolvedValueOnce(req);
        memberRepo.findOne.mockResolvedValueOnce(MEMBERSHIP);
        const createGroup = jest.spyOn(service, 'createGroup');

        await expect(service.approveCreationRequest(7, 'admin-uuid')).rejects.toThrow(
          new ConflictException(F2),
        );
        expect(memberRepo.findOne).toHaveBeenCalledWith({ where: { user_id: 'user-uuid' } });
        expect(req.status).toBe(CreationRequestStatus.PENDING);
        expect(createGroup).not.toHaveBeenCalled();
        expect(creationRepo.save).not.toHaveBeenCalled();
        expect(users.ensureClubTrialStarted).not.toHaveBeenCalled();
        expect(notifications.create).not.toHaveBeenCalled();
      });

      it('막힌 신청은 이어서 기존 반려로 REJECTED 처리된다', async () => {
        creationRepo.findOne.mockResolvedValueOnce(pendingCreation());
        memberRepo.findOne.mockResolvedValueOnce(MEMBERSHIP);
        await expect(service.approveCreationRequest(7, 'admin-uuid')).rejects.toThrow(F2);

        creationRepo.findOne.mockResolvedValueOnce(pendingCreation());
        const result = await service.rejectCreationRequest(
          7,
          'admin-uuid',
          CreationRejectReason.OTHER,
        );
        expect(result.status).toBe(CreationRequestStatus.REJECTED);
        expect(notifications.create).toHaveBeenCalledWith(
          expect.objectContaining({ type: NotificationType.CLUB_CREATION_REJECTED }),
        );
      });

      it('없는 신청 404, 처리된 신청 400은 소속 검사 전에 그대로', async () => {
        creationRepo.findOne.mockResolvedValueOnce(null);
        await expect(service.approveCreationRequest(7, 'admin-uuid')).rejects.toBeInstanceOf(
          NotFoundException,
        );
        creationRepo.findOne.mockResolvedValueOnce({
          ...pendingCreation(),
          status: CreationRequestStatus.APPROVED,
        });
        await expect(service.approveCreationRequest(7, 'admin-uuid')).rejects.toBeInstanceOf(
          BadRequestException,
        );
        expect(memberRepo.findOne).not.toHaveBeenCalled();
      });

      it('소속 없는 신청자 승인 → 잠금 트랜잭션 안에서 클럽 생성 + OWNER 가입 + 승인 알림', async () => {
        creationRepo.findOne.mockResolvedValueOnce(pendingCreation());
        const groupSave = jest.fn((g: { id?: number }) => {
          g.id = 99;
          return Promise.resolve(g);
        });
        Object.assign(groupRepo, { create: jest.fn((v: object) => v), save: groupSave });

        const result = await service.approveCreationRequest(7, 'admin-uuid');

        expect(result.group.id).toBe(99);
        expect(result.request.status).toBe(CreationRequestStatus.APPROVED);
        expect(memberRepo.save).toHaveBeenCalledWith(
          expect.objectContaining({ group_id: 99, user_id: 'user-uuid' }),
        );
        expect(notifications.create).toHaveBeenCalledWith(
          expect.objectContaining({ type: NotificationType.CLUB_CREATION_APPROVED }),
        );
      });
    });

    describe('F3 가입 승인 (D)', () => {
      const pendingJoin = () => ({
        id: 11,
        group_id: 20,
        user_id: 'user-uuid',
        status: JoinRequestStatus.PENDING,
      });

      beforeEach(() => {
        // 운영진 권한 검사·클럽 조회는 범위 밖이므로 목으로 대체
        jest.spyOn(service as never, 'assertStaffOrAbove').mockResolvedValue(undefined as never);
        jest
          .spyOn(service, 'getGroupDetail')
          .mockResolvedValue({ id: 20, name: 'B 클럽' } as never);
      });

      it('A 승인 후 B 승인 시 409 + F3, B 신청 PENDING 유지·멤버 추가·알림·배지 없음', async () => {
        const req = pendingJoin();
        joinRepo.findOne.mockResolvedValueOnce(req);
        memberRepo.findOne.mockResolvedValueOnce({ id: 1, group_id: 10, user_id: 'user-uuid' });

        await expect(service.approveJoinRequest(20, 11, 'staff-uuid')).rejects.toThrow(
          new ConflictException(F3),
        );
        expect(memberRepo.findOne).toHaveBeenCalledWith({ where: { user_id: 'user-uuid' } });
        expect(req.status).toBe(JoinRequestStatus.PENDING);
        expect(joinRepo.save).not.toHaveBeenCalled();
        expect(memberRepo.save).not.toHaveBeenCalled();
        expect(users.ensureClubTrialStarted).not.toHaveBeenCalled();
        expect(badges.checkAndAward).not.toHaveBeenCalled();
        expect(notifications.create).not.toHaveBeenCalled();
      });

      it('소속 없는 신청자 가입 승인 → 기존과 같이 멤버 추가 + 승인 알림', async () => {
        joinRepo.findOne.mockResolvedValueOnce(pendingJoin());

        await expect(service.approveJoinRequest(20, 11, 'staff-uuid')).resolves.toEqual({
          message: '가입이 승인되었습니다.',
        });
        expect(joinRepo.save).toHaveBeenCalledWith(
          expect.objectContaining({ status: JoinRequestStatus.APPROVED }),
        );
        expect(memberRepo.save).toHaveBeenCalledWith(
          expect.objectContaining({ group_id: 20, user_id: 'user-uuid' }),
        );
        expect(notifications.create).toHaveBeenCalledWith(
          expect.objectContaining({ type: NotificationType.CLUB_JOIN_APPROVED }),
        );
      });

      it('없는 가입 신청은 소속 검사 전에 404', async () => {
        await expect(service.approveJoinRequest(20, 11, 'staff-uuid')).rejects.toBeInstanceOf(
          NotFoundException,
        );
        expect(memberRepo.findOne).not.toHaveBeenCalled();
      });
    });
  });

  describe('#169 QA: 동시 승인 안전성 (사용자 잠금 트랜잭션)', () => {
    const F2 = '신청자가 이미 다른 클럽에 가입되어 있어 승인할 수 없습니다. 신청을 반려해주세요.';
    const F3 = '신청자가 이미 다른 클럽에 가입되어 있어 승인할 수 없습니다.';

    /**
     * 메모리 DB + 사용자별 FOR UPDATE 잠금 흉내.
     * - users 잠금 조회는 같은 사용자의 이전 트랜잭션이 끝날 때까지 기다린다.
     * - 트랜잭션은 각 단계 사이에 setImmediate로 양보해, 잠금이 없다면 두 요청의
     *   소속 검사가 모두 '소속 없음'을 보게 되는 교차 실행을 만든다.
     * - commit 시에만 멤버 row가 보인다 (롤백되면 버려짐).
     */
    /** #207: 커밋된 users 계정 체험 기록 횟수 */
    let committedUserSaves = 0;

    function setupFakeDb(opts: { withLock: boolean }) {
      committedUserSaves = 0;
      const committedMembers: Array<{ group_id: number; user_id: string }> = [];
      const locks = new Map<string, Promise<void>>();
      const yieldTick = () => new Promise((r) => setImmediate(r));
      let nextGroupId = 100;

      memberRepo.manager.transaction.mockImplementation(
        async (cb: (m: unknown) => Promise<unknown>) => {
          const pending: Array<{ group_id: number; user_id: string }> = [];
          let pendingUserSaves = 0;
          let release: (() => void) | undefined;
          const manager = {
            findOne: jest.fn(
              async (
                entity: unknown,
                o: { where: { user_id?: string; id?: string }; lock?: unknown },
              ) => {
                await yieldTick();
                if (entity === User) {
                  // FOR UPDATE(lock 옵션)일 때만 잠근다. #207의 잠금 안 일반 조회는 잠금 대상이 아님.
                  if (opts.withLock && o.lock) {
                    const id = o.where.id!;
                    while (locks.has(id)) await locks.get(id);
                    locks.set(
                      id,
                      new Promise<void>(
                        (r) =>
                          (release = () => {
                            locks.delete(id);
                            r();
                          }),
                      ),
                    );
                  }
                  return { id: o.where.id };
                }
                if (entity === GroupMember) {
                  return committedMembers.find((m) => m.user_id === o.where.user_id) ?? null;
                }
                return null;
              },
            ),
            save: jest.fn(
              async (entity: unknown, v: { id?: number; group_id: number; user_id: string }) => {
                await yieldTick();
                if (entity === Group) v.id = nextGroupId++;
                if (entity === GroupMember) pending.push(v);
                if (entity === User) pendingUserSaves++;
                return v;
              },
            ),
          };
          try {
            const result = await cb(manager);
            committedMembers.push(...pending); // commit
            committedUserSaves += pendingUserSaves;
            return result;
          } finally {
            release?.();
          }
        },
      );
      Object.assign(groupRepo, { create: jest.fn((v: object) => v) });
      return committedMembers;
    }

    beforeEach(() => {
      jest.spyOn(service as never, 'assertStaffOrAbove').mockResolvedValue(undefined as never);
      jest.spyOn(service, 'getGroupDetail').mockResolvedValue({ id: 20, name: 'B' } as never);
    });

    const joinReq = (id: number, group_id: number) => ({
      id,
      group_id,
      user_id: 'user-uuid',
      status: JoinRequestStatus.PENDING,
    });
    const creationReq = () => ({
      id: 7,
      requester_id: 'user-uuid',
      name: '새 클럽',
      description: null,
      activity_region: null,
      cover_image_url: null,
      status: CreationRequestStatus.PENDING,
    });

    it('대조군: 잠금이 없으면 두 가입 승인이 동시에 통과해 2개 클럽 소속이 된다 (테스트 장치 검증)', async () => {
      const members = setupFakeDb({ withLock: false });
      joinRepo.findOne
        .mockResolvedValueOnce(joinReq(11, 20))
        .mockResolvedValueOnce(joinReq(12, 30));
      await Promise.all([
        service.approveJoinRequest(20, 11, 'staff-a'),
        service.approveJoinRequest(30, 12, 'staff-b'),
      ]);
      expect(members).toHaveLength(2);
    });

    it('서로 다른 두 클럽의 가입 승인을 동시에 실행 → 1건만 성공, 1건은 409 + F3, 멤버 row 1개', async () => {
      const members = setupFakeDb({ withLock: true });
      const a = joinReq(11, 20);
      const b = joinReq(12, 30);
      joinRepo.findOne.mockResolvedValueOnce(a).mockResolvedValueOnce(b);

      const results = await Promise.allSettled([
        service.approveJoinRequest(20, 11, 'staff-a'),
        service.approveJoinRequest(30, 12, 'staff-b'),
      ]);

      const ok = results.filter((r) => r.status === 'fulfilled');
      const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(ok).toHaveLength(1);
      expect(failed).toHaveLength(1);
      expect(failed[0].reason).toEqual(new ConflictException(F3));
      expect(members).toHaveLength(1);
      // 막힌 쪽 신청은 PENDING 유지
      expect([a.status, b.status].sort()).toEqual(
        [JoinRequestStatus.APPROVED, JoinRequestStatus.PENDING].sort(),
      );
      expect(users.ensureClubTrialStarted).toHaveBeenCalledTimes(1);
      expect(notifications.create).toHaveBeenCalledTimes(1);
    });

    it('생성 승인과 가입 승인을 동시에 실행 → 1건만 성공, 1건은 409, 멤버 row 1개', async () => {
      const members = setupFakeDb({ withLock: true });
      const creation = creationReq();
      creationRepo.findOne.mockResolvedValueOnce(creation);
      joinRepo.findOne.mockResolvedValueOnce(joinReq(11, 20));

      const results = await Promise.allSettled([
        service.approveCreationRequest(7, 'admin-uuid'),
        service.approveJoinRequest(20, 11, 'staff-a'),
      ]);

      const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(failed).toHaveLength(1);
      expect(failed[0].reason).toBeInstanceOf(ConflictException);
      expect([F2, F3]).toContain((failed[0].reason as ConflictException).message);
      expect(members).toHaveLength(1);
      if (results[0].status === 'rejected') {
        expect(creation.status).toBe(CreationRequestStatus.PENDING);
      }
    });

    it('같은 생성 신청을 두 번 동시에 승인 → 클럽 1개만 생성, 두 번째는 409', async () => {
      const members = setupFakeDb({ withLock: true });
      creationRepo.findOne
        .mockResolvedValueOnce(creationReq())
        .mockResolvedValueOnce(creationReq());

      const results = await Promise.allSettled([
        service.approveCreationRequest(7, 'admin-uuid'),
        service.approveCreationRequest(7, 'admin-uuid'),
      ]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(members).toHaveLength(1);
      const approvedCalls = notifications.create.mock.calls.filter(
        ([n]: [{ type: NotificationType }]) => n.type === NotificationType.CLUB_CREATION_APPROVED,
      );
      expect(approvedCalls).toHaveLength(1);
    });

    it('#207: 계정 체험이 비어 있는 유저가 동시에 2번 생성 → 클럽 1개, 계정 체험 기록 1번', async () => {
      const members = setupFakeDb({ withLock: true });
      const results = await Promise.allSettled([
        service.createCreationRequest({ requester_id: 'user-uuid', name: '클럽 A' }),
        service.createCreationRequest({ requester_id: 'user-uuid', name: '클럽 B' }),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const failed = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(failed.reason).toBeInstanceOf(ConflictException);
      expect(members).toHaveLength(1);
      // 계정 체험 기록(User save)은 성공한 트랜잭션 1번뿐 (두 번째는 소속 재검사에서 먼저 막힘)
      expect(memberRepo.manager.transaction).toHaveBeenCalledTimes(2);
      expect(committedUserSaves).toBe(1);
      expect(discord.notifyClubCreated).toHaveBeenCalledTimes(1);
    });

    it('초대 코드 가입과 가입 승인을 동시에 실행 → 1건만 성공, 멤버 row 1개', async () => {
      const members = setupFakeDb({ withLock: true });
      Object.assign(groupRepo, {
        findOne: jest.fn().mockResolvedValue({ id: 40, invite_code: 'ABC123' }),
      });
      joinRepo.findOne.mockResolvedValueOnce(joinReq(11, 20));

      const results = await Promise.allSettled([
        service.joinByInviteCode('ABC123', 'user-uuid'),
        service.approveJoinRequest(20, 11, 'staff-a'),
      ]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const failed = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(failed.reason).toBeInstanceOf(ConflictException);
      expect(members).toHaveLength(1);
    });

    it('멤버 저장이 유니크 충돌(ER_DUP_ENTRY)이면 409 정책 문구로 바뀌고 신청은 PENDING', async () => {
      const req = joinReq(11, 20);
      joinRepo.findOne.mockResolvedValueOnce(req);
      memberRepo.save.mockRejectedValueOnce(
        Object.assign(new Error("Duplicate entry 'user-uuid'"), {
          code: 'ER_DUP_ENTRY',
          errno: 1062,
        }),
      );

      await expect(service.approveJoinRequest(20, 11, 'staff-a')).rejects.toEqual(
        new ConflictException(F3),
      );
      expect(req.status).toBe(JoinRequestStatus.PENDING);
      expect(notifications.create).not.toHaveBeenCalled();
      expect(badges.checkAndAward).not.toHaveBeenCalled();
    });

    it('생성 승인 중 유니크 충돌 → 409 + F2, 승인 알림 없음', async () => {
      creationRepo.findOne.mockResolvedValueOnce(creationReq());
      Object.assign(groupRepo, {
        create: jest.fn((v: object) => v),
        save: jest.fn((g: { id?: number }) => Promise.resolve(Object.assign(g, { id: 99 }))),
      });
      memberRepo.save.mockRejectedValueOnce({ driverError: { code: 'ER_DUP_ENTRY' } });

      await expect(service.approveCreationRequest(7, 'admin-uuid')).rejects.toEqual(
        new ConflictException(F2),
      );
      expect(notifications.create).not.toHaveBeenCalled();
      expect(users.ensureClubTrialStarted).not.toHaveBeenCalled();
    });

    it('유니크 충돌이 아닌 DB 오류는 그대로 전파된다', async () => {
      joinRepo.findOne.mockResolvedValueOnce(joinReq(11, 20));
      memberRepo.save.mockRejectedValueOnce(new Error('connection lost'));
      await expect(service.approveJoinRequest(20, 11, 'staff-a')).rejects.toThrow(
        'connection lost',
      );
    });

    it('승인은 신청자 users row를 pessimistic_write로 잠근 뒤 소속을 검사한다', async () => {
      joinRepo.findOne.mockResolvedValueOnce(joinReq(11, 20));
      await service.approveJoinRequest(20, 11, 'staff-a');
      const calls = txManager.findOne.mock.calls;
      expect(calls[0]).toEqual([
        User,
        { where: { id: 'user-uuid' }, lock: { mode: 'pessimistic_write' } },
      ]);
      expect(calls[1]).toEqual([GroupMember, { where: { user_id: 'user-uuid' } }]);
    });
  });

  describe('#173 QA: 반려·취소와 승인의 경합 (PENDING 조건부 UPDATE)', () => {
    const pendingCreation = () => ({
      id: 7,
      requester_id: 'user-uuid',
      name: '스트라이크 클럽',
      description: null,
      activity_region: '서울',
      cover_image_url: null,
      status: CreationRequestStatus.PENDING,
    });
    const pendingJoin = () => ({
      id: 11,
      group_id: 20,
      user_id: 'user-uuid',
      status: JoinRequestStatus.PENDING,
    });

    beforeEach(() => {
      jest.spyOn(service as never, 'assertStaffOrAbove').mockResolvedValue(undefined as never);
      jest.spyOn(service, 'getGroupDetail').mockResolvedValue({ id: 20, name: 'B 클럽' } as never);
    });

    it('생성 반려는 PENDING일 때만 REJECTED로 바꾸는 조건부 UPDATE를 쓴다 (save로 덮어쓰지 않음)', async () => {
      creationRepo.findOne.mockResolvedValueOnce(pendingCreation());
      const result = await service.rejectCreationRequest(
        7,
        'admin-uuid',
        CreationRejectReason.OTHER,
      );
      expect(creationRepo.update).toHaveBeenCalledWith(
        { id: 7, status: CreationRequestStatus.PENDING },
        { status: CreationRequestStatus.REJECTED, reject_reason: CreationRejectReason.OTHER },
      );
      expect(creationRepo.save).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        status: CreationRequestStatus.REJECTED,
        reject_reason: CreationRejectReason.OTHER,
      });
    });

    it('승인이 먼저 커밋돼 생성 반려가 0행이면 400, 반려 알림 없음', async () => {
      creationRepo.findOne.mockResolvedValueOnce(pendingCreation());
      creationRepo.update.mockResolvedValueOnce({ affected: 0 });
      await expect(
        service.rejectCreationRequest(7, 'admin-uuid', CreationRejectReason.OTHER),
      ).rejects.toEqual(new BadRequestException('이미 처리된 신청입니다.'));
      expect(notifications.create).not.toHaveBeenCalled();
    });

    it('신청자 취소도 조건부 UPDATE, 이미 처리돼 0행이면 400', async () => {
      creationRepo.findOne.mockResolvedValueOnce(pendingCreation());
      const ok = await service.cancelCreationRequest(7, 'user-uuid');
      expect(creationRepo.update).toHaveBeenCalledWith(
        { id: 7, requester_id: 'user-uuid', status: CreationRequestStatus.PENDING },
        { status: CreationRequestStatus.CANCELLED },
      );
      expect(ok.status).toBe(CreationRequestStatus.CANCELLED);
      expect(creationRepo.save).not.toHaveBeenCalled();

      creationRepo.findOne.mockResolvedValueOnce(pendingCreation());
      creationRepo.update.mockResolvedValueOnce({ affected: 0 });
      await expect(service.cancelCreationRequest(7, 'user-uuid')).rejects.toEqual(
        new BadRequestException('취소할 수 없는 상태입니다.'),
      );
    });

    it('가입 거절은 PENDING일 때만 REJECTED로 바꾼다', async () => {
      joinRepo.findOne.mockResolvedValueOnce(pendingJoin());
      await expect(service.rejectJoinRequest(20, 11, 'staff-a')).resolves.toEqual({
        message: '가입이 거절되었습니다.',
      });
      expect(joinRepo.update).toHaveBeenCalledWith(
        { id: 11, group_id: 20, status: JoinRequestStatus.PENDING },
        { status: JoinRequestStatus.REJECTED },
      );
      expect(joinRepo.save).not.toHaveBeenCalled();
    });

    it('같은 가입 신청을 승인·거절 동시 처리: 승인이 먼저 커밋되면 거절은 404, APPROVED를 덮어쓰지 않음', async () => {
      // 두 요청 모두 PENDING을 읽은 상태(경합)에서 승인이 먼저 커밋된다.
      // (#190: 승인은 트랜잭션 안 save로 APPROVED 저장, 거절은 PENDING 조건부 UPDATE)
      joinRepo.findOne.mockResolvedValueOnce(pendingJoin()).mockResolvedValueOnce(pendingJoin());
      let status: JoinRequestStatus = JoinRequestStatus.PENDING;
      const claim = (to: JoinRequestStatus) => {
        if (status !== JoinRequestStatus.PENDING) return { affected: 0 };
        status = to;
        return { affected: 1 };
      };
      txManager.save.mockImplementation((entity: unknown, v: { status?: JoinRequestStatus }) => {
        if (entity === GroupJoinRequest && v.status === JoinRequestStatus.APPROVED) {
          claim(JoinRequestStatus.APPROVED);
        }
        return Promise.resolve(v);
      });
      joinRepo.update.mockImplementationOnce(() =>
        Promise.resolve(claim(JoinRequestStatus.REJECTED)),
      );

      const approve = await service.approveJoinRequest(20, 11, 'staff-a');
      expect(approve).toEqual({ message: '가입이 승인되었습니다.' });
      await expect(service.rejectJoinRequest(20, 11, 'staff-b')).rejects.toEqual(
        new NotFoundException('가입 신청을 찾을 수 없습니다.'),
      );
      expect(status).toBe(JoinRequestStatus.APPROVED);
      const rejectedCalls = notifications.create.mock.calls.filter(
        ([n]: [{ type: NotificationType }]) => n.type === NotificationType.CLUB_JOIN_REJECTED,
      );
      expect(rejectedCalls).toHaveLength(0);
    });
  });
});
