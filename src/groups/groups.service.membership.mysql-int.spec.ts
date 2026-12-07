import { BadRequestException, ConflictException, Logger, NotFoundException } from '@nestjs/common';
import { randomBytes, randomUUID } from 'crypto';
import { DataSource, In, Like } from 'typeorm';
import { assertTestMigrationTarget } from '../migration-guard';
import { isDuplicateKeyError } from '../common/db-errors';
import { User } from '../users/entities/user.entity';
import { UsersService } from '../users/users.service';
import { Group, SubscriptionStatus } from './entities/group.entity';
import { GroupMember, GroupRole, GROUP_MEMBERS_USER_UNIQUE } from './entities/group-member.entity';
import { GroupJoinRequest, JoinRequestStatus } from './entities/group-join-request.entity';
import {
  GroupCreationRequest,
  CreationRequestStatus,
  CreationRejectReason,
} from './entities/group-creation-request.entity';
import { GroupAnnouncement } from './entities/group-announcement.entity';
import { Game } from '../games/entities/game.entity';
import { GroupsService } from './groups.service';

/**
 * #173: 1인 1클럽 — 실제 MySQL(로컬 테스트 DB)에서 동시 승인·DB 유니크 제약·롤백을 확인한다.
 *
 * - 기본 `npm test`/`npx jest`에서는 건너뛴다. `STRIKE_LOG_MYSQL_INT=1`일 때만 실행한다.
 * - 접속 대상은 127.0.0.1의 `strike_log_test`로 고정(#131 테스트 DB와 같은 계정). `.env`를 읽지 않는다.
 * - 스키마는 테스트 DB에 마이그레이션이 적용돼 있어야 한다(synchronize: false, DDL 없음).
 *   특히 `AddUniqueUserIdToGroupMembers1809000000000`(docs/173-migration-draft.md)이 적용돼 있어야
 *   'DB 제약' 테스트가 통과한다. 이 마이그레이션을 revert한 상태에서는 그 테스트가 실패해야 정상이다 (AC-T3).
 * - 이 실행이 만든 행만(`int173-<runId>-*`) 지운다.
 * - 반복 횟수: STRIKE_LOG_INT_REPEAT (기본 20)
 *
 * 실행: STRIKE_LOG_MYSQL_INT=1 npx jest --ci src/groups/groups.service.membership.mysql-int.spec.ts --runInBand
 */
const ENABLED = process.env.STRIKE_LOG_MYSQL_INT === '1';
const d = ENABLED ? describe : describe.skip;

const HOST = '127.0.0.1';
const DATABASE = 'strike_log_test';
const RUN_ID = `${Date.now()}`;
const PREFIX = `int173-${RUN_ID}-`;
const REPEAT = Number(process.env.STRIKE_LOG_INT_REPEAT ?? 20);

const F2 = '신청자가 이미 다른 클럽에 가입되어 있어 승인할 수 없습니다. 신청을 반려해주세요.';
const F3 = '신청자가 이미 다른 클럽에 가입되어 있어 승인할 수 없습니다.';
const INVITE_OTHER =
  '이미 가입된 클럽이 있어 다른 클럽에 가입할 수 없습니다. 먼저 탈퇴 후 시도해주세요.';

d('GroupsService 1인 1클럽 — MySQL 통합 (#173 AC-T2·T3·M1·M4)', () => {
  let ds: DataSource;
  let users: UsersService;
  let service: GroupsService;
  let seq = 0;
  const adminId = randomUUID();
  const prevAdminIds = process.env.ADMIN_USER_IDS;

  const tag = () => `${PREFIX}${++seq}`;

  async function newUser(id: string = randomUUID()): Promise<string> {
    await ds.getRepository(User).insert({ id, email: `${tag()}@example.test`, nickname: 'int173' });
    return id;
  }

  /** 클럽 + OWNER(승인 권한자). 초대 코드 포함. */
  async function newClub(): Promise<{ id: number; ownerId: string; inviteCode: string }> {
    const ownerId = await newUser();
    const inviteCode = `Z${randomBytes(6).toString('hex').toUpperCase()}`.slice(0, 12);
    const g = await ds.getRepository(Group).save(
      ds.getRepository(Group).create({
        name: tag(),
        subscription_status: SubscriptionStatus.ACTIVE,
        invite_code: inviteCode,
      }),
    );
    await ds
      .getRepository(GroupMember)
      .insert({ group_id: g.id, user_id: ownerId, role: GroupRole.OWNER });
    return { id: g.id, ownerId, inviteCode };
  }

  async function newJoinRequest(groupId: number, userId: string): Promise<number> {
    const r = await ds.getRepository(GroupJoinRequest).save(
      ds.getRepository(GroupJoinRequest).create({
        group_id: groupId,
        user_id: userId,
        status: JoinRequestStatus.PENDING,
      }),
    );
    return r.id;
  }

  async function newCreationRequest(userId: string): Promise<{ id: number; name: string }> {
    const name = tag();
    const r = await ds.getRepository(GroupCreationRequest).save(
      ds.getRepository(GroupCreationRequest).create({
        requester_id: userId,
        name,
        status: CreationRequestStatus.PENDING,
      }),
    );
    return { id: r.id, name };
  }

  const membershipCount = (userId: string) =>
    ds.getRepository(GroupMember).count({ where: { user_id: userId } });
  const joinStatus = async (id: number) =>
    (await ds.getRepository(GroupJoinRequest).findOneByOrFail({ id })).status;
  const creationStatus = async (id: number) =>
    (await ds.getRepository(GroupCreationRequest).findOneByOrFail({ id })).status;

  function split(results: PromiseSettledResult<unknown>[]) {
    const ok = results.filter((r) => r.status === 'fulfilled');
    const fail = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    return { ok, fail };
  }

  beforeAll(async () => {
    // 상수를 잘못 고쳐도 연결 전에 중단 (운영 DB 보호).
    assertTestMigrationTarget({
      MIGRATION_TARGET: 'test',
      MYSQLHOST: HOST,
      MYSQLDATABASE: DATABASE,
    });
    ds = new DataSource({
      type: 'mysql',
      host: HOST,
      port: 3306,
      username: 'strike_log_test',
      password: '',
      database: DATABASE,
      entities: [__dirname + '/../**/*.entity.{ts,js}'],
      synchronize: false,
      migrationsRun: false,
      extra: { connectionLimit: 20 },
    });
    await ds.initialize();

    process.env.ADMIN_USER_IDS = adminId;
    await newUser(adminId);

    users = new UsersService(
      ds.getRepository(User),
      {} as never,
      {} as never,
      {} as never,
      ds,
      {} as never,
    );
    const notifications = {
      create: jest.fn().mockResolvedValue(undefined),
      createBulk: jest.fn().mockResolvedValue(undefined),
    };
    const badges = { checkAndAward: jest.fn().mockResolvedValue(undefined) };
    service = new GroupsService(
      ds.getRepository(Group),
      ds.getRepository(GroupMember),
      ds.getRepository(GroupJoinRequest),
      ds.getRepository(GroupCreationRequest),
      ds.getRepository(GroupAnnouncement),
      ds.getRepository(Game),
      notifications as never,
      badges as never,
      users,
      {} as never,
    );
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  }, 30_000);

  afterAll(async () => {
    if (ds?.isInitialized) {
      const ids = (
        await ds.getRepository(User).find({ where: { email: Like(`${PREFIX}%`) }, select: ['id'] })
      ).map((u) => u.id);
      if (ids.length) {
        await ds.getRepository(GroupCreationRequest).delete({ requester_id: In(ids) });
      }
      await ds.getRepository(Group).delete({ name: Like(`${PREFIX}%`) }); // members·신청 CASCADE
      await ds.getRepository(User).delete({ email: Like(`${PREFIX}%`) });
      await ds.destroy();
    }
    if (prevAdminIds === undefined) delete process.env.ADMIN_USER_IDS;
    else process.env.ADMIN_USER_IDS = prevAdminIds;
    jest.restoreAllMocks();
  });

  it('AC-M1 스키마: group_members.user_id에 유니크 인덱스(UQ_group_members_user_id)가 있다', async () => {
    const rows: Array<{ c: string; nu: string | number }> = await ds.query(
      `SELECT COLUMN_NAME AS c, NON_UNIQUE AS nu FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'group_members' AND INDEX_NAME = ?`,
      [DATABASE, GROUP_MEMBERS_USER_UNIQUE],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ c: 'user_id' });
    expect(Number(rows[0].nu)).toBe(0);
  });

  it(`AC-T3 DB 제약: 서비스 잠금을 거치지 않은 두 트랜잭션이 같은 사용자를 서로 다른 클럽에 동시에 INSERT → 1건만 성공 (x${REPEAT})`, async () => {
    for (let i = 0; i < REPEAT; i++) {
      const u = await newUser();
      const [a, b] = [await newClub(), await newClub()];
      const insertIn = (groupId: number) =>
        ds.transaction(async (m) => {
          await m.insert(GroupMember, { group_id: groupId, user_id: u, role: GroupRole.MEMBER });
          await new Promise((r) => setTimeout(r, 20)); // 커밋 전에 겹치게
        });
      const { ok, fail } = split(await Promise.allSettled([insertIn(a.id), insertIn(b.id)]));
      expect(ok).toHaveLength(1);
      expect(fail).toHaveLength(1);
      expect(isDuplicateKeyError(fail[0].reason, GROUP_MEMBERS_USER_UNIQUE)).toBe(true);
      expect(await membershipCount(u)).toBe(1);
    }
  }, 120_000);

  it(`AC-T2(a) 서로 다른 클럽의 가입 승인 2건 동시 → 성공 1·409(F3) 1, 실패 쪽 PENDING (x${REPEAT})`, async () => {
    for (let i = 0; i < REPEAT; i++) {
      const u = await newUser();
      const [a, b] = [await newClub(), await newClub()];
      const [ra, rb] = [await newJoinRequest(a.id, u), await newJoinRequest(b.id, u)];
      const results = await Promise.allSettled([
        service.approveJoinRequest(a.id, ra, a.ownerId),
        service.approveJoinRequest(b.id, rb, b.ownerId),
      ]);
      const { ok, fail } = split(results);
      expect(ok).toHaveLength(1);
      expect(fail).toHaveLength(1);
      expect(fail[0].reason).toEqual(new ConflictException(F3));
      expect(await membershipCount(u)).toBe(1);
      expect([await joinStatus(ra), await joinStatus(rb)].sort()).toEqual(
        [JoinRequestStatus.APPROVED, JoinRequestStatus.PENDING].sort(),
      );
    }
  }, 120_000);

  it(`AC-T2(b) 생성 승인 + 다른 클럽 가입 승인 동시 → 성공 1·409 1, 반쯤 생성된 클럽 없음 (x${REPEAT})`, async () => {
    for (let i = 0; i < REPEAT; i++) {
      const u = await newUser();
      const club = await newClub();
      const jr = await newJoinRequest(club.id, u);
      const cr = await newCreationRequest(u);
      const results = await Promise.allSettled([
        service.approveCreationRequest(cr.id, adminId),
        service.approveJoinRequest(club.id, jr, club.ownerId),
      ]);
      const { ok, fail } = split(results);
      expect(ok).toHaveLength(1);
      expect(fail).toHaveLength(1);
      expect(fail[0].reason).toBeInstanceOf(ConflictException);
      expect(await membershipCount(u)).toBe(1);
      const createdGroups = await ds.getRepository(Group).count({ where: { name: cr.name } });
      if (results[0].status === 'rejected') {
        expect((fail[0].reason as ConflictException).message).toBe(F2);
        expect(createdGroups).toBe(0);
        expect(await creationStatus(cr.id)).toBe(CreationRequestStatus.PENDING);
        expect(await joinStatus(jr)).toBe(JoinRequestStatus.APPROVED);
      } else {
        expect((fail[0].reason as ConflictException).message).toBe(F3);
        expect(createdGroups).toBe(1);
        expect(await joinStatus(jr)).toBe(JoinRequestStatus.PENDING);
      }
    }
  }, 120_000);

  it(`AC-T2(c) 같은 가입 신청을 동시에 두 번 승인 → 성공 1·404 1, 500 없음 (x${REPEAT})`, async () => {
    for (let i = 0; i < REPEAT; i++) {
      const u = await newUser();
      const club = await newClub();
      const jr = await newJoinRequest(club.id, u);
      const { ok, fail } = split(
        await Promise.allSettled([
          service.approveJoinRequest(club.id, jr, club.ownerId),
          service.approveJoinRequest(club.id, jr, club.ownerId),
        ]),
      );
      expect(ok).toHaveLength(1);
      expect(fail).toHaveLength(1);
      expect(fail[0].reason).toBeInstanceOf(NotFoundException);
      expect(await membershipCount(u)).toBe(1);
    }
  }, 120_000);

  it(`AC-T2(d) 같은 생성 신청을 동시에 두 번 승인 → 클럽 1개, 나머지 400 (x${REPEAT})`, async () => {
    for (let i = 0; i < REPEAT; i++) {
      const u = await newUser();
      const cr = await newCreationRequest(u);
      const { ok, fail } = split(
        await Promise.allSettled([
          service.approveCreationRequest(cr.id, adminId),
          service.approveCreationRequest(cr.id, adminId),
        ]),
      );
      expect(ok).toHaveLength(1);
      expect(fail).toHaveLength(1);
      expect(fail[0].reason).toBeInstanceOf(BadRequestException);
      expect(await ds.getRepository(Group).count({ where: { name: cr.name } })).toBe(1);
      expect(await membershipCount(u)).toBe(1);
      const saved = await ds.getRepository(GroupCreationRequest).findOneByOrFail({ id: cr.id });
      expect(saved.status).toBe(CreationRequestStatus.APPROVED);
      expect(saved.approved_group_id).not.toBeNull();
    }
  }, 120_000);

  it(`#173 QA(f) 같은 가입 신청을 승인·거절 동시 → 1건만 성공, 최종 상태가 성공한 쪽과 일치 (x${REPEAT})`, async () => {
    for (let i = 0; i < REPEAT; i++) {
      const u = await newUser();
      const club = await newClub();
      const jr = await newJoinRequest(club.id, u);
      const [approve, reject] = await Promise.allSettled([
        service.approveJoinRequest(club.id, jr, club.ownerId),
        service.rejectJoinRequest(club.id, jr, club.ownerId),
      ]);
      expect([approve.status, reject.status].filter((s) => s === 'fulfilled')).toHaveLength(1);
      const failed = (approve.status === 'rejected' ? approve : reject) as PromiseRejectedResult;
      expect(failed.reason).toBeInstanceOf(NotFoundException);
      if (approve.status === 'fulfilled') {
        expect(await joinStatus(jr)).toBe(JoinRequestStatus.APPROVED);
        expect(await membershipCount(u)).toBe(1);
      } else {
        expect(await joinStatus(jr)).toBe(JoinRequestStatus.REJECTED);
        expect(await membershipCount(u)).toBe(0);
      }
    }
  }, 120_000);

  it(`#173 QA(g) 같은 생성 신청을 승인·반려 동시 → 1건만 성공, 반려가 이기면 클럽 없음 (x${REPEAT})`, async () => {
    for (let i = 0; i < REPEAT; i++) {
      const u = await newUser();
      const cr = await newCreationRequest(u);
      const [approve, reject] = await Promise.allSettled([
        service.approveCreationRequest(cr.id, adminId),
        service.rejectCreationRequest(cr.id, adminId, CreationRejectReason.OTHER),
      ]);
      expect([approve.status, reject.status].filter((s) => s === 'fulfilled')).toHaveLength(1);
      const failed = (approve.status === 'rejected' ? approve : reject) as PromiseRejectedResult;
      expect(failed.reason).toBeInstanceOf(BadRequestException);
      const groups = await ds.getRepository(Group).count({ where: { name: cr.name } });
      if (approve.status === 'fulfilled') {
        expect(await creationStatus(cr.id)).toBe(CreationRequestStatus.APPROVED);
        expect(groups).toBe(1);
        expect(await membershipCount(u)).toBe(1);
      } else {
        expect(await creationStatus(cr.id)).toBe(CreationRequestStatus.REJECTED);
        expect(groups).toBe(0);
        expect(await membershipCount(u)).toBe(0);
      }
    }
  }, 120_000);

  it(`AC-T2(e) 초대 코드 가입 + 다른 클럽 가입 승인 동시 → 성공 1·409 1 (x${REPEAT})`, async () => {
    for (let i = 0; i < REPEAT; i++) {
      const u = await newUser();
      const [a, b] = [await newClub(), await newClub()];
      const jr = await newJoinRequest(b.id, u);
      const { ok, fail } = split(
        await Promise.allSettled([
          service.joinByInviteCode(a.inviteCode, u),
          service.approveJoinRequest(b.id, jr, b.ownerId),
        ]),
      );
      expect(ok).toHaveLength(1);
      expect(fail).toHaveLength(1);
      expect(fail[0].reason).toBeInstanceOf(ConflictException);
      expect([INVITE_OTHER, F3]).toContain((fail[0].reason as ConflictException).message);
      expect(await membershipCount(u)).toBe(1);
    }
  }, 120_000);

  it('롤백: 생성 승인 중 체험 시작이 실패하면 클럽·OWNER·신청 변경이 모두 남지 않는다', async () => {
    const u = await newUser();
    const cr = await newCreationRequest(u);
    const spy = jest
      .spyOn(users, 'ensureClubTrialStarted')
      .mockRejectedValueOnce(new Error('forced trial failure'));
    await expect(service.approveCreationRequest(cr.id, adminId)).rejects.toThrow(
      'forced trial failure',
    );
    spy.mockRestore();
    expect(await ds.getRepository(Group).count({ where: { name: cr.name } })).toBe(0);
    expect(await membershipCount(u)).toBe(0);
    const saved = await ds.getRepository(GroupCreationRequest).findOneByOrFail({ id: cr.id });
    expect(saved.status).toBe(CreationRequestStatus.PENDING);
    expect(saved.approved_group_id).toBeNull();

    // 다시 승인하면 정상 처리되고 체험도 같은 트랜잭션에서 시작된다
    await service.approveCreationRequest(cr.id, adminId);
    expect(await membershipCount(u)).toBe(1);
    const user = await ds.getRepository(User).findOneByOrFail({ id: u });
    expect(user.club_trial_started_at).not.toBeNull();
  });

  it('AC-M4 탈퇴(실제 삭제) 뒤 다른 클럽 초대 코드 가입은 유니크 제약에 막히지 않는다', async () => {
    const u = await newUser();
    const [a, b] = [await newClub(), await newClub()];
    await service.joinByInviteCode(a.inviteCode, u);
    await service.leaveGroup(a.id, u);
    expect(await membershipCount(u)).toBe(0);
    await service.joinByInviteCode(b.inviteCode, u);
    expect(await membershipCount(u)).toBe(1);
  });

  it('AC-M3 사용자 삭제 시 FK CASCADE로 멤버 행이 지워진다 (유니크 인덱스와 FK 공존)', async () => {
    const u = await newUser();
    const a = await newClub();
    await service.joinByInviteCode(a.inviteCode, u);
    await ds.getRepository(User).delete({ id: u });
    expect(await membershipCount(u)).toBe(0);
  });
});
