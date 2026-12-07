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
 * #123: 클럽 생성 신청 접수 시 관리자 알림 격리 + Discord 알림.
 * 레포지토리·알림 서비스는 목으로 대체한다.
 */
describe('GroupsService — 클럽 생성 신청 알림 (#123)', () => {
  let creationRepo: { findOne: jest.Mock; create: jest.Mock; save: jest.Mock; update: jest.Mock };
  let groupRepo: { findOne: jest.Mock };
  let memberRepo: {
    findOne: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    manager: { transaction: jest.Mock };
  };
  let txManager: { findOne: jest.Mock; save: jest.Mock; insert: jest.Mock; update: jest.Mock };
  let joinRepo: { findOne: jest.Mock; save: jest.Mock; update: jest.Mock };
  let users: { ensureClubTrialStarted: jest.Mock };
  let badges: { checkAndAward: jest.Mock };
  let notifications: { createBulk: jest.Mock; create: jest.Mock };
  let discord: { notifyClubCreationRequest: jest.Mock };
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
    };
    groupRepo = { findOne: jest.fn().mockResolvedValue(null) };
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
    txManager = {
      findOne: jest.fn((entity: unknown, opts: object): Promise<unknown> => {
        if (entity === User) return Promise.resolve({ id: 'locked' });
        if (entity === GroupMember) return memberRepo.findOne(opts) as Promise<unknown>;
        return Promise.reject(new Error(`unexpected findOne ${String(entity)}`));
      }),
      save: jest.fn((entity: unknown, v: object): Promise<unknown> => {
        const route = new Map<unknown, jest.Mock>([
          [GroupMember, memberRepo.save],
          [Group, (groupRepo as unknown as { save: jest.Mock }).save],
          [GroupCreationRequest, creationRepo.save],
          [GroupJoinRequest, joinRepo.save],
        ]);
        const target = route.get(entity);
        if (!target) return Promise.reject(new Error(`unexpected save ${String(entity)}`));
        return target(v) as Promise<unknown>;
      }),
      // #173: 멤버는 save 대신 insert. 기존 검증을 그대로 쓰도록 memberRepo.save 목에 위임한다.
      insert: jest.fn((entity: unknown, v: object): Promise<unknown> => {
        if (entity === GroupMember) return memberRepo.save(v) as Promise<unknown>;
        return Promise.reject(new Error(`unexpected insert ${String(entity)}`));
      }),
      // #173: 신청 상태는 조건부 UPDATE. 기본은 1행 갱신(선점 성공).
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    memberRepo.manager.transaction.mockImplementation(
      async (cb: (m: unknown) => Promise<unknown>) => cb(txManager),
    );
    users = { ensureClubTrialStarted: jest.fn().mockResolvedValue(undefined) };
    badges = { checkAndAward: jest.fn().mockResolvedValue(undefined) };
    notifications = {
      createBulk: jest.fn().mockResolvedValue(undefined),
      create: jest.fn().mockResolvedValue(undefined),
    };
    discord = { notifyClubCreationRequest: jest.fn().mockResolvedValue(undefined) };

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

  it('AC-1·2: 신청이 저장되면 관리자 알림함 + Discord 알림을 모두 보낸다', async () => {
    const saved = await service.createCreationRequest(params);
    expect(saved).toMatchObject({ id: 42, status: CreationRequestStatus.PENDING });
    expect(notifications.createBulk).toHaveBeenCalledWith(
      ['admin-uuid'],
      expect.objectContaining({ targetId: '42' }),
    );
    expect(discord.notifyClubCreationRequest).toHaveBeenCalledWith({
      id: 42,
      name: '스트라이크 클럽',
      description: '소개',
      activityRegion: '서울 강남구',
      createdAt: new Date('2026-11-30T00:00:00Z'),
    });
  });

  it('AC-5: 관리자 알림 저장(createBulk)이 실패해도 신청은 성공한다', async () => {
    notifications.createBulk.mockRejectedValueOnce(new Error('db down'));
    await expect(service.createCreationRequest(params)).resolves.toMatchObject({ id: 42 });
    expect(creationRepo.save).toHaveBeenCalledTimes(1);
    expect(discord.notifyClubCreationRequest).toHaveBeenCalledTimes(1);
  });

  it('AC-4: Discord 전송이 reject 돼도 신청은 성공한다', async () => {
    discord.notifyClubCreationRequest.mockRejectedValueOnce(new Error('webhook 404'));
    await expect(service.createCreationRequest(params)).resolves.toMatchObject({ id: 42 });
    await new Promise((r) => setImmediate(r)); // unhandled rejection 없는지 확인
  });

  it('AC-17: PENDING 중 재신청은 409, Discord 추가 발송 없음', async () => {
    creationRepo.findOne.mockResolvedValueOnce({ id: 1, status: CreationRequestStatus.PENDING });
    await expect(service.createCreationRequest(params)).rejects.toBeInstanceOf(ConflictException);
    expect(discord.notifyClubCreationRequest).not.toHaveBeenCalled();
    expect(notifications.createBulk).not.toHaveBeenCalled();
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

    describe('F1 생성 신청 (a)', () => {
      it('소속 클럽이 있으면 409 + F1 문구, row·알림·Discord 없음', async () => {
        memberRepo.findOne.mockResolvedValueOnce(MEMBERSHIP);
        await expect(service.createCreationRequest(params)).rejects.toThrow(
          new ConflictException(F1),
        );
        expect(memberRepo.findOne).toHaveBeenCalledWith({ where: { user_id: 'user-uuid' } });
        expect(creationRepo.save).not.toHaveBeenCalled();
        expect(notifications.createBulk).not.toHaveBeenCalled();
        expect(discord.notifyClubCreationRequest).not.toHaveBeenCalled();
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
          '이미 심사 중인 신청이 있습니다.',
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
        // #173: PENDING일 때만 바뀌는 조건부 UPDATE
        expect(txManager.update).toHaveBeenCalledWith(
          GroupJoinRequest,
          { id: 11, group_id: 20, status: JoinRequestStatus.PENDING },
          { status: JoinRequestStatus.APPROVED },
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
    function setupFakeDb(opts: { withLock: boolean }) {
      const committedMembers: Array<{ group_id: number; user_id: string }> = [];
      const locks = new Map<string, Promise<void>>();
      const yieldTick = () => new Promise((r) => setImmediate(r));
      let nextGroupId = 100;

      // #173: 신청 상태(조건부 UPDATE)도 커밋 시에만 보인다. 키: `${엔티티명}:${id}`, 기본 PENDING.
      const committedStatus = new Map<string, string>();
      memberRepo.manager.transaction.mockImplementation(
        async (cb: (m: unknown) => Promise<unknown>) => {
          const pending: Array<{ group_id: number; user_id: string }> = [];
          const pendingStatus = new Map<string, string>();
          let release: (() => void) | undefined;
          const manager = {
            findOne: jest.fn(
              async (entity: unknown, o: { where: { user_id?: string; id?: string } }) => {
                await yieldTick();
                if (entity === User) {
                  if (opts.withLock) {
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
                return v;
              },
            ),
            insert: jest.fn(async (entity: unknown, v: { group_id: number; user_id: string }) => {
              await yieldTick();
              if (entity === GroupMember) pending.push(v);
              return { identifiers: [] };
            }),
            update: jest.fn(
              async (
                entity: { name: string },
                where: { id: number; status?: string },
                patch: { status?: string },
              ) => {
                await yieldTick();
                const key = `${entity.name}:${where.id}`;
                const current = pendingStatus.get(key) ?? committedStatus.get(key) ?? 'pending';
                if (where.status && current !== where.status) return { affected: 0 };
                if (patch.status) pendingStatus.set(key, patch.status);
                return { affected: 1 };
              },
            ),
          };
          try {
            const result = await cb(manager);
            committedMembers.push(...pending); // commit
            pendingStatus.forEach((v, k) => committedStatus.set(k, v));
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

    it('같은 생성 신청을 두 번 동시에 승인 → 클럽 1개만 생성, 두 번째는 순차 처리와 같은 400 (#173 D3)', async () => {
      const members = setupFakeDb({ withLock: true });
      creationRepo.findOne
        .mockResolvedValueOnce(creationReq())
        .mockResolvedValueOnce(creationReq());

      const results = await Promise.allSettled([
        service.approveCreationRequest(7, 'admin-uuid'),
        service.approveCreationRequest(7, 'admin-uuid'),
      ]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const failed = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(failed.reason).toEqual(new BadRequestException('이미 처리된 신청입니다.'));
      expect(members).toHaveLength(1);
      const approvedCalls = notifications.create.mock.calls.filter(
        ([n]: [{ type: NotificationType }]) => n.type === NotificationType.CLUB_CREATION_APPROVED,
      );
      expect(approvedCalls).toHaveLength(1);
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

    /** MySQL 8 형식 중복 키 오류 (#173: 키 이름으로 정책 409 여부를 가른다) */
    const dupKey = (key: string) =>
      Object.assign(new Error(`Duplicate entry 'x' for key '${key}'`), {
        code: 'ER_DUP_ENTRY',
        errno: 1062,
        sqlMessage: `Duplicate entry 'x' for key '${key}'`,
      });

    it('멤버 INSERT가 1인 1클럽 유니크(UQ_group_members_user_id) 충돌이면 409 + F3, 신청 PENDING', async () => {
      const req = joinReq(11, 20);
      joinRepo.findOne.mockResolvedValueOnce(req);
      memberRepo.save.mockRejectedValueOnce(dupKey('group_members.UQ_group_members_user_id'));

      await expect(service.approveJoinRequest(20, 11, 'staff-a')).rejects.toEqual(
        new ConflictException(F3),
      );
      expect(req.status).toBe(JoinRequestStatus.PENDING);
      expect(notifications.create).not.toHaveBeenCalled();
      expect(badges.checkAndAward).not.toHaveBeenCalled();
      expect(users.ensureClubTrialStarted).not.toHaveBeenCalled();
    });

    it('생성 승인 중 유니크 충돌(QueryFailedError.driverError 형식) → 409 + F2, 승인·체험 알림·배지 없음', async () => {
      const creation = creationReq();
      creationRepo.findOne.mockResolvedValueOnce(creation);
      Object.assign(groupRepo, {
        create: jest.fn((v: object) => v),
        save: jest.fn((g: { id?: number }) => Promise.resolve(Object.assign(g, { id: 99 }))),
      });
      memberRepo.save.mockRejectedValueOnce({
        driverError: dupKey('UQ_group_members_user_id'),
      });

      await expect(service.approveCreationRequest(7, 'admin-uuid')).rejects.toEqual(
        new ConflictException(F2),
      );
      expect(creation.status).toBe(CreationRequestStatus.PENDING);
      expect(notifications.create).not.toHaveBeenCalled();
      expect(badges.checkAndAward).not.toHaveBeenCalled();
      expect(users.ensureClubTrialStarted).not.toHaveBeenCalled();
    });

    it('#173 다른 키의 ER_DUP_ENTRY는 정책 409로 바꾸지 않고 그대로 전파', async () => {
      joinRepo.findOne.mockResolvedValueOnce(joinReq(11, 20));
      const other = dupKey('group_join_requests.IDX_some_other_key');
      memberRepo.save.mockRejectedValueOnce(other);
      await expect(service.approveJoinRequest(20, 11, 'staff-a')).rejects.toBe(other);

      // 키 정보가 없는 중복 오류도 추측해서 바꾸지 않는다
      joinRepo.findOne.mockResolvedValueOnce(joinReq(12, 20));
      const bare = { code: 'ER_DUP_ENTRY', errno: 1062 };
      memberRepo.save.mockRejectedValueOnce(bare);
      await expect(service.approveJoinRequest(20, 12, 'staff-a')).rejects.toBe(bare);
      expect(notifications.create).not.toHaveBeenCalled();
    });

    it('#173 신청 상태 UPDATE(group_join_requests 유니크) 충돌도 정책 409로 바꾸지 않는다', async () => {
      joinRepo.findOne.mockResolvedValueOnce(joinReq(11, 20));
      const jrDup = dupKey('group_join_requests.IDX_jr_group_user_status');
      txManager.update.mockRejectedValueOnce(jrDup);
      await expect(service.approveJoinRequest(20, 11, 'staff-a')).rejects.toBe(jrDup);
      expect(memberRepo.save).not.toHaveBeenCalled();
    });

    it('#173 초대 코드 가입: user 유니크 충돌 → 다른 클럽 문구, PRIMARY 충돌 → "이미 가입된 클럽입니다."', async () => {
      Object.assign(groupRepo, {
        findOne: jest.fn().mockResolvedValue({ id: 40, invite_code: 'ABC123' }),
      });
      memberRepo.save.mockRejectedValueOnce(dupKey('group_members.UQ_group_members_user_id'));
      await expect(service.joinByInviteCode('ABC123', 'user-uuid')).rejects.toEqual(
        new ConflictException(
          '이미 가입된 클럽이 있어 다른 클럽에 가입할 수 없습니다. 먼저 탈퇴 후 시도해주세요.',
        ),
      );
      memberRepo.save.mockRejectedValueOnce(dupKey('group_members.PRIMARY'));
      await expect(service.joinByInviteCode('ABC123', 'user-uuid')).rejects.toEqual(
        new ConflictException('이미 가입된 클럽입니다.'),
      );
      expect(users.ensureClubTrialStarted).not.toHaveBeenCalled();
      expect(badges.checkAndAward).not.toHaveBeenCalled();
    });

    it('#173 같은 가입 신청을 동시에 두 번 승인 → 1건 성공, 늦은 쪽은 순차 처리와 같은 404 (500 없음)', async () => {
      const members = setupFakeDb({ withLock: true });
      joinRepo.findOne
        .mockResolvedValueOnce(joinReq(11, 20))
        .mockResolvedValueOnce(joinReq(11, 20));

      const results = await Promise.allSettled([
        service.approveJoinRequest(20, 11, 'staff-a'),
        service.approveJoinRequest(20, 11, 'staff-b'),
      ]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const failed = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(failed.reason).toEqual(new NotFoundException('가입 신청을 찾을 수 없습니다.'));
      expect(members).toHaveLength(1);
      expect(notifications.create).toHaveBeenCalledTimes(1);
    });

    it('#173 체험 시작은 멤버 추가와 같은 트랜잭션 manager로 호출된다 (가입 승인·생성 승인·초대 코드)', async () => {
      joinRepo.findOne.mockResolvedValueOnce(joinReq(11, 20));
      await service.approveJoinRequest(20, 11, 'staff-a');
      expect(users.ensureClubTrialStarted).toHaveBeenLastCalledWith('user-uuid', txManager);

      creationRepo.findOne.mockResolvedValueOnce(creationReq());
      Object.assign(groupRepo, {
        create: jest.fn((v: object) => v),
        save: jest.fn((g: { id?: number }) => Promise.resolve(Object.assign(g, { id: 99 }))),
      });
      const r = await service.approveCreationRequest(7, 'admin-uuid');
      expect(users.ensureClubTrialStarted).toHaveBeenLastCalledWith('user-uuid', txManager);
      expect(r.request).toMatchObject({
        status: CreationRequestStatus.APPROVED,
        approved_group_id: 99,
      });
      expect(txManager.update).toHaveBeenCalledWith(
        GroupCreationRequest,
        { id: 7, status: CreationRequestStatus.PENDING },
        { status: CreationRequestStatus.APPROVED },
      );
      expect(txManager.update).toHaveBeenCalledWith(
        GroupCreationRequest,
        { id: 7 },
        { approved_group_id: 99 },
      );

      Object.assign(groupRepo, {
        findOne: jest.fn().mockResolvedValue({ id: 40, invite_code: 'ABC123' }),
      });
      await service.joinByInviteCode('ABC123', 'user-uuid');
      expect(users.ensureClubTrialStarted).toHaveBeenLastCalledWith('user-uuid', txManager);
    });

    it('#173 체험 시작이 실패하면 승인 전체가 실패하고 알림·배지는 나가지 않는다 (롤백 대상)', async () => {
      const req = joinReq(11, 20);
      joinRepo.findOne.mockResolvedValueOnce(req);
      users.ensureClubTrialStarted.mockRejectedValueOnce(new Error('users update failed'));
      await expect(service.approveJoinRequest(20, 11, 'staff-a')).rejects.toThrow(
        'users update failed',
      );
      expect(req.status).toBe(JoinRequestStatus.PENDING);
      expect(notifications.create).not.toHaveBeenCalled();
      expect(badges.checkAndAward).not.toHaveBeenCalled();
    });

    describe('#173 관리자 직접 생성 POST /groups (PRD D1-a)', () => {
      const F1 = '이미 가입된 클럽이 있어 새 클럽을 만들 수 없습니다. 먼저 탈퇴 후 시도해주세요.';

      beforeEach(() => {
        Object.assign(groupRepo, {
          create: jest.fn((v: object) => v),
          save: jest.fn((g: { id?: number }) => Promise.resolve(Object.assign(g, { id: 77 }))),
        });
      });

      it('AC-T6: 이미 소속이 있는 관리자는 409 + F1, 클럽 행·알림·배지 없음', async () => {
        memberRepo.findOne.mockResolvedValueOnce({ group_id: 3, user_id: 'admin-uuid' });
        await expect(service.createGroup('admin-uuid', { name: '관리자 클럽' })).rejects.toEqual(
          new ConflictException(F1),
        );
        expect((groupRepo as unknown as { save: jest.Mock }).save).not.toHaveBeenCalled();
        expect(memberRepo.save).not.toHaveBeenCalled();
        expect(badges.checkAndAward).not.toHaveBeenCalled();
      });

      it('소속 없는 관리자는 잠금 트랜잭션 안에서 클럽 + OWNER 생성, 커밋 뒤 배지', async () => {
        const g = await service.createGroup('admin-uuid', { name: '관리자 클럽' });
        expect(g).toMatchObject({ id: 77, name: '관리자 클럽' });
        expect(txManager.findOne.mock.calls[0]).toEqual([
          User,
          { where: { id: 'admin-uuid' }, lock: { mode: 'pessimistic_write' } },
        ]);
        expect(memberRepo.save).toHaveBeenCalledWith({
          group_id: 77,
          user_id: 'admin-uuid',
          role: 'OWNER',
        });
        expect(users.ensureClubTrialStarted).toHaveBeenCalledWith('admin-uuid', txManager);
        expect(badges.checkAndAward).toHaveBeenCalledWith('admin-uuid');
      });

      it('INSERT 시점 유니크 충돌도 409 + F1', async () => {
        memberRepo.save.mockRejectedValueOnce(dupKey('group_members.UQ_group_members_user_id'));
        await expect(service.createGroup('admin-uuid', { name: '관리자 클럽' })).rejects.toEqual(
          new ConflictException(F1),
        );
        expect(badges.checkAndAward).not.toHaveBeenCalled();
      });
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
      // 두 요청 모두 PENDING을 읽은 상태(경합)에서, 승인 쪽 조건부 UPDATE가 먼저 이긴다.
      joinRepo.findOne.mockResolvedValueOnce(pendingJoin()).mockResolvedValueOnce(pendingJoin());
      let status: JoinRequestStatus = JoinRequestStatus.PENDING;
      const claim = (to: JoinRequestStatus) => {
        if (status !== JoinRequestStatus.PENDING) return { affected: 0 };
        status = to;
        return { affected: 1 };
      };
      txManager.update.mockImplementationOnce(() =>
        Promise.resolve(claim(JoinRequestStatus.APPROVED)),
      );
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
