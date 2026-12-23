import { Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { CLUB_TRIAL_DURATION_MS, UsersService } from './users.service';
import { User } from './entities/user.entity';
import { DeletedAccountTrial } from './entities/deleted-account-trial.entity';
import {
  DELETED_ACCOUNT_HASH_KEY_ENV,
  DELETED_ACCOUNT_TRIAL_RETENTION_MS,
  canonicalEmailForTrial,
  hashEmailForTrial,
  isDeletedAccountTrialTableReady,
  resetDeletedAccountHashWarningForTest,
  resolveDeletedAccountHashKey,
  resolveDeletedAccountTrialKey,
} from './deleted-account-hash';
import { DeletedAccountTrialCleanupService } from './deleted-account-trial-cleanup.service';

/**
 * #209 (#208 통합) 탈퇴 후 재가입으로 클럽 체험이 다시 시작되지 않게 하기.
 *
 * users·deleted_account_trials를 메모리로 흉내 낸다. 트랜잭션은 시작 시점 스냅샷을 떠 두고
 * 콜백이 throw하면 되돌린다(롤백 검증용).
 */
const KEY = 'test-key-0123456789abcdef0123456789abcdef';
const DAY = 24 * 60 * 60 * 1000;

function makeDb() {
  const db = {
    users: [] as any[],
    trials: [] as DeletedAccountTrial[],
    failTrialWrite: false,
  };
  const tableOf = (entity: unknown) => {
    if (entity === User) return db.users;
    if (entity === DeletedAccountTrial) return db.trials;
    return null;
  };
  const match = (row: any, where: any) =>
    Object.entries(where).every(([k, v]) =>
      k === 'email' ? String(row[k]).toLowerCase() === String(v).toLowerCase() : row[k] === v,
    );
  const manager = {
    findOne: jest.fn(async (entity: unknown, opts: any) => {
      const t = tableOf(entity);
      const r = t?.find((x) => match(x, opts.where));
      return r ? { ...r } : null;
    }),
    save: jest.fn(async (_entity: unknown, u: any) => {
      db.users.push({ ...u });
      return { ...u };
    }),
    upsert: jest.fn(async (entity: unknown, v: any, conflict: string[]) => {
      if (entity !== DeletedAccountTrial) throw new Error('unexpected upsert');
      if (db.failTrialWrite) throw new Error('upsert failed');
      expect(conflict).toEqual(['email_hash']);
      const i = db.trials.findIndex((r) => r.email_hash === v.email_hash);
      if (i >= 0) db.trials[i] = { ...v };
      else db.trials.push({ ...v });
    }),
    delete: jest.fn(async (entity: unknown, where: any) => {
      const t = tableOf(entity);
      if (!t) return { affected: 1 };
      const before = t.length;
      for (let i = t.length - 1; i >= 0; i--) if (match(t[i], where)) t.splice(i, 1);
      return { affected: before - t.length };
    }),
  };
  const dataSource = {
    transaction: jest.fn(async (cb: (m: any) => Promise<unknown>) => {
      const snap = {
        users: db.users.map((r) => ({ ...r })),
        trials: db.trials.map((r) => ({ ...r })),
      };
      try {
        return await cb(manager);
      } catch (e) {
        db.users = snap.users;
        db.trials = snap.trials;
        throw e;
      }
    }),
  };
  return { db, manager, dataSource };
}

function makeService(opts: { tokenFails?: boolean } = {}) {
  const { db, manager, dataSource } = makeDb();
  const userRepo = {
    create: jest.fn((v: any) => ({ ...v })),
    delete: jest.fn(async ({ id }: any) => {
      const i = db.users.findIndex((r) => r.id === id);
      if (i >= 0) db.users.splice(i, 1);
      return { affected: i >= 0 ? 1 : 0 };
    }),
  };
  const jwt = {
    sign: jest.fn(() => {
      if (opts.tokenFails) throw new Error('jwt down');
      return 'jwt-token';
    }),
  };
  const emailService = { consumeVerifiedOtp: jest.fn(async () => true) };
  const service = new UsersService(
    userRepo as any,
    {} as any,
    jwt as any,
    emailService as any,
    dataSource as any,
    {} as any,
  );
  return { service, db, manager };
}

function seedUser(db: any, email: string, trial?: { started: Date; expires: Date }) {
  const id = `u-${db.users.length + 1}-${Math.random().toString(36).slice(2, 8)}`;
  db.users.push({
    id,
    email,
    nickname: 'nick-secret',
    club_trial_started_at: trial?.started ?? null,
    club_trial_expires_at: trial?.expires ?? null,
  });
  return id;
}

function trialEndingAt(expires: Date) {
  return { started: new Date(expires.getTime() - CLUB_TRIAL_DURATION_MS), expires };
}

/** 저장소 대신 메모리 행을 지우는 파기 작업 */
function cleanupOn(db: { trials: DeletedAccountTrial[] }) {
  const repo = {
    createQueryBuilder: () => {
      let cutoff: Date;
      const qb: any = {
        delete: () => qb,
        from: () => qb,
        where: (_: string, p: any) => ((cutoff = p.cutoff), qb),
        execute: async () => {
          const before = db.trials.length;
          db.trials = db.trials.filter((r) => !(r.deleted_at < cutoff));
          return { affected: before - db.trials.length };
        },
      };
      return qb;
    },
  };
  return new DeletedAccountTrialCleanupService(repo as any);
}

describe('#209 탈퇴 계정 클럽 체험 기록', () => {
  let logSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;
  const prevKey = process.env[DELETED_ACCOUNT_HASH_KEY_ENV];
  const prevAdmins = process.env.ADMIN_USER_IDS;

  beforeEach(() => {
    process.env[DELETED_ACCOUNT_HASH_KEY_ENV] = KEY;
    delete process.env.ADMIN_USER_IDS;
    resetDeletedAccountHashWarningForTest();
    logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (prevKey === undefined) delete process.env[DELETED_ACCOUNT_HASH_KEY_ENV];
    else process.env[DELETED_ACCOUNT_HASH_KEY_ENV] = prevKey;
    if (prevAdmins === undefined) delete process.env.ADMIN_USER_IDS;
    else process.env.ADMIN_USER_IDS = prevAdmins;
  });

  /** 로그 전체에 이메일 원문·해시·키가 없는지 */
  function expectNoSecretsInLogs(email: string) {
    const hash = hashEmailForTrial(email, KEY);
    const all = [...logSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls]
      .flat()
      .map(String)
      .join('\n');
    expect(all).not.toContain(email.trim().toLowerCase());
    expect(all).not.toContain(canonicalEmailForTrial(email));
    expect(all).not.toContain(hash.slice(0, 16));
    expect(all).not.toContain(KEY);
  }

  describe('해시·정규화 (D3)', () => {
    it('64자 hex, 대소문자·앞뒤 공백 무시', () => {
      const h = hashEmailForTrial('user@x.com', KEY);
      expect(h).toMatch(/^[0-9a-f]{64}$/);
      expect(hashEmailForTrial('  User@X.COM ', KEY)).toBe(h);
    });

    it('+태그는 모든 도메인에서 제거', () => {
      expect(canonicalEmailForTrial('user+club@x.com')).toBe('user@x.com');
      expect(hashEmailForTrial('User+1@X.com', KEY)).toBe(hashEmailForTrial('user@x.com', KEY));
    });

    it('gmail·googlemail은 점 제거 + gmail.com 통일, 다른 도메인의 점은 유지', () => {
      expect(canonicalEmailForTrial('M.E+club@Gmail.com')).toBe('me@gmail.com');
      expect(canonicalEmailForTrial('m.e@googlemail.com')).toBe('me@gmail.com');
      expect(canonicalEmailForTrial('m.e@naver.com')).toBe('m.e@naver.com');
      expect(hashEmailForTrial('m.e@naver.com', KEY)).not.toBe(
        hashEmailForTrial('me@naver.com', KEY),
      );
    });

    it('로컬 부분이 비게 되는 이상한 입력은 그대로 둔다', () => {
      expect(canonicalEmailForTrial('+tag@x.com')).toBe('+tag@x.com');
      expect(canonicalEmailForTrial('...@gmail.com')).toBe('...@gmail.com');
      expect(canonicalEmailForTrial('no-at-sign')).toBe('no-at-sign');
    });

    it('키를 쓰는 HMAC: 키가 다르면 값이 다르고, 단순 SHA-256과도 다르다', () => {
      expect(hashEmailForTrial('user@x.com', KEY)).not.toBe(
        hashEmailForTrial('user@x.com', 'other-key'),
      );
      const plain = createHash('sha256').update('user@x.com').digest('hex');
      expect(hashEmailForTrial('user@x.com', KEY)).not.toBe(plain);
    });

    it('키가 없거나 공백이면 null, 경고는 1번만(키 이름만 포함)', () => {
      delete process.env[DELETED_ACCOUNT_HASH_KEY_ENV];
      expect(resolveDeletedAccountHashKey()).toBeNull();
      expect(resolveDeletedAccountHashKey('   ')).toBeNull();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0][0])).toContain(DELETED_ACCOUNT_HASH_KEY_ENV);
      expect(resolveDeletedAccountHashKey(' k ')).toBe('k');
    });
  });

  describe('탈퇴(deleteMe) F3', () => {
    it('체험을 시작한 계정 → 1행, trial_*는 탈퇴 직전 값, 원문 이메일·user id·닉네임 없음', async () => {
      const { service, db } = makeService();
      const t = trialEndingAt(new Date(Date.now() + 10 * DAY));
      const id = seedUser(db, 'a@x.com', t);
      const before = Date.now();
      await service.deleteMe(id);

      expect(db.users).toHaveLength(0);
      expect(db.trials).toHaveLength(1);
      const row = db.trials[0];
      expect(Object.keys(row).sort()).toEqual(
        ['deleted_at', 'email_hash', 'trial_expires_at', 'trial_started_at'].sort(),
      );
      expect(row.email_hash).toBe(hashEmailForTrial('a@x.com', KEY));
      expect(row.trial_started_at.getTime()).toBe(t.started.getTime());
      expect(row.trial_expires_at.getTime()).toBe(t.expires.getTime());
      expect(row.deleted_at.getTime()).toBeGreaterThanOrEqual(before);
      const serialized = JSON.stringify(row);
      expect(serialized).not.toContain('a@x.com');
      expect(serialized).not.toContain(id);
      expect(serialized).not.toContain('nick-secret');
      expect(logSpy).toHaveBeenCalledWith('deleted_account_trial stored');
      expectNoSecretsInLogs('a@x.com');
    });

    it('체험을 시작하지 않은 계정 → 기록 없음', async () => {
      const { service, db } = makeService();
      const id = seedUser(db, 'b@x.com');
      await service.deleteMe(id);
      expect(db.users).toHaveLength(0);
      expect(db.trials).toHaveLength(0);
    });

    it('플랫폼 관리자 → 기록 없음', async () => {
      const { service, db } = makeService();
      const id = seedUser(db, 'admin@x.com', trialEndingAt(new Date(Date.now() + 30 * DAY)));
      process.env.ADMIN_USER_IDS = `other,${id}`;
      await service.deleteMe(id);
      expect(db.users).toHaveLength(0);
      expect(db.trials).toHaveLength(0);
    });

    it('키가 없으면 탈퇴는 성공, 기록 없음, 경고 1줄', async () => {
      delete process.env[DELETED_ACCOUNT_HASH_KEY_ENV];
      const { service, db, manager } = makeService();
      const id = seedUser(db, 'c@x.com', trialEndingAt(new Date(Date.now() + 30 * DAY)));
      await service.deleteMe(id);
      expect(db.users).toHaveLength(0);
      expect(db.trials).toHaveLength(0);
      expect(manager.upsert).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    it('기록 저장이 실패하면 전체 롤백 (users 그대로)', async () => {
      const { service, db } = makeService();
      const id = seedUser(db, 'd@x.com', trialEndingAt(new Date(Date.now() + 30 * DAY)));
      db.failTrialWrite = true;
      await expect(service.deleteMe(id)).rejects.toThrow('upsert failed');
      expect(db.users.map((u) => u.id)).toEqual([id]);
      expect(db.trials).toHaveLength(0);
    });

    it('기록은 users 삭제보다 먼저, 같은 트랜잭션에서 저장', async () => {
      const { service, db, manager } = makeService();
      const id = seedUser(db, 'd2@x.com', trialEndingAt(new Date(Date.now() + 30 * DAY)));
      await service.deleteMe(id);
      const upsertOrder = manager.upsert.mock.invocationCallOrder[0];
      const userDeleteOrder = manager.delete.mock.invocationCallOrder[
        manager.delete.mock.calls.findIndex(([e]: any[]) => e === User)
      ];
      expect(upsertOrder).toBeLessThan(userDeleteOrder);
    });
  });

  describe('재가입(signup) F4', () => {
    async function deleteThenSignup(
      deleteEmail: string,
      signupEmail: string,
      expires: Date,
      opts: { tokenFails?: boolean } = {},
    ) {
      const ctx = makeService(opts);
      const id = seedUser(ctx.db, deleteEmail, trialEndingAt(expires));
      await ctx.service.deleteMe(id);
      const p = ctx.service.signup(signupEmail, 'Passw0rd!', undefined, {}, '123456');
      return { ...ctx, p };
    }

    it('체험 중 탈퇴 → 같은 만료일 이어받음(30일 새로 안 생김), 기록 행은 유지', async () => {
      const expires = new Date(Date.now() + 10 * DAY);
      const { db, p } = await deleteThenSignup('g@x.com', 'g@x.com', expires);
      await p;
      const u = db.users[0];
      expect(u.club_trial_expires_at.getTime()).toBe(expires.getTime());
      expect(u.club_trial_started_at.getTime()).toBe(expires.getTime() - CLUB_TRIAL_DURATION_MS);
      expect(db.trials).toHaveLength(1);
      expect(logSpy).toHaveBeenCalledWith('signup trial_restored=true');
      expectNoSecretsInLogs('g@x.com');
    });

    it('체험이 끝난 뒤 탈퇴 → 만료 상태로 가입', async () => {
      const expires = new Date(Date.now() - 3 * DAY);
      const { db, p } = await deleteThenSignup('f@x.com', 'f@x.com', expires);
      await p;
      expect(db.users[0].club_trial_expires_at.getTime()).toBe(expires.getTime());
      expect(db.users[0].club_trial_expires_at.getTime()).toBeLessThanOrEqual(Date.now());
    });

    it('대소문자·공백·+태그·gmail 점이 달라도 같은 기록과 매칭', async () => {
      const expires = new Date(Date.now() - DAY);
      const { db, p } = await deleteThenSignup('me@gmail.com', '  M.E+club@Gmail.com ', expires);
      await p;
      expect(db.users[0].club_trial_expires_at.getTime()).toBe(expires.getTime());
    });

    it('다른 도메인의 점 차이는 다른 이메일 → 체험 NULL', async () => {
      const expires = new Date(Date.now() - DAY);
      const { db, p } = await deleteThenSignup('me@naver.com', 'm.e@naver.com', expires);
      await p;
      expect(db.users[0].club_trial_started_at).toBeUndefined();
      expect(db.trials).toHaveLength(1);
    });

    it('다른 이메일 → 체험 NULL (의도된 한계)', async () => {
      const expires = new Date(Date.now() - DAY);
      const { db, p } = await deleteThenSignup('i@x.com', 'other@x.com', expires);
      await p;
      expect(db.users[0].club_trial_started_at).toBeUndefined();
      expect(db.users[0].club_trial_expires_at).toBeUndefined();
    });

    it('신규 이메일 → 체험 NULL(지금과 같음)', async () => {
      const { service, db } = makeService();
      await service.signup('new@x.com', 'Passw0rd!', undefined, {}, '123456');
      expect(db.users[0].club_trial_started_at).toBeUndefined();
      expect(db.trials).toHaveLength(0);
    });

    it('보관 기간이 지났지만 아직 파기 전인 행은 무시', async () => {
      const { service, db } = makeService();
      db.trials.push({
        email_hash: hashEmailForTrial('old@x.com', KEY),
        trial_started_at: new Date(Date.now() - 500 * DAY),
        trial_expires_at: new Date(Date.now() - 470 * DAY),
        deleted_at: new Date(Date.now() - DELETED_ACCOUNT_TRIAL_RETENTION_MS - DAY),
      });
      await service.signup('old@x.com', 'Passw0rd!', undefined, {}, '123456');
      expect(db.users[0].club_trial_started_at).toBeUndefined();
    });

    it('파기 작업 뒤 재가입 → 체험 NULL', async () => {
      const expires = new Date(Date.now() - DAY);
      const { service, db } = makeService();
      const id = seedUser(db, 'j@x.com', trialEndingAt(expires));
      await service.deleteMe(id);
      const n = await cleanupOn(db).purgeExpired(
        new Date(Date.now() + DELETED_ACCOUNT_TRIAL_RETENTION_MS + DAY),
      );
      expect(n).toBe(1);
      await service.signup('j@x.com', 'Passw0rd!', undefined, {}, '123456');
      expect(db.users[0].club_trial_started_at).toBeUndefined();
    });

    it('키가 없으면 보관 테이블을 조회하지 않고 정상 가입', async () => {
      const { service, db, manager } = makeService();
      db.trials.push({
        email_hash: hashEmailForTrial('k@x.com', KEY),
        trial_started_at: new Date(Date.now() - 31 * DAY),
        trial_expires_at: new Date(Date.now() - DAY),
        deleted_at: new Date(),
      });
      delete process.env[DELETED_ACCOUNT_HASH_KEY_ENV];
      await service.signup('k@x.com', 'Passw0rd!', undefined, {}, '123456');
      expect(db.users[0].club_trial_started_at).toBeUndefined();
      expect(
        manager.findOne.mock.calls.some(([entity]: any[]) => entity === DeletedAccountTrial),
      ).toBe(false);
    });

    it('토큰 발급 실패로 계정이 롤백돼도 기록 행은 그대로', async () => {
      const expires = new Date(Date.now() - DAY);
      const { db, p } = await deleteThenSignup('l@x.com', 'l@x.com', expires, {
        tokenFails: true,
      });
      const before = { ...db.trials[0] };
      await expect(p).rejects.toThrow('jwt down');
      expect(db.users).toHaveLength(0);
      expect(db.trials).toEqual([before]);
    });

    it('대조 조회는 행 잠금을 걸지 않는다 (gap lock 교착 방지)', async () => {
      const expires = new Date(Date.now() - DAY);
      const { manager, p } = await deleteThenSignup('m@x.com', 'm@x.com', expires);
      await p;
      const call = manager.findOne.mock.calls
        .filter(([entity]: any[]) => entity === DeletedAccountTrial)
        .pop()!;
      expect(call[1].lock).toBeUndefined();
    });

    it('탈퇴→재가입→탈퇴 반복: 행 1개, deleted_at은 마지막 탈퇴 시각, 체험 값 그대로', async () => {
      const expires = new Date(Date.now() + 5 * DAY);
      const { service, db, p } = await deleteThenSignup('r@x.com', 'r@x.com', expires);
      await p;
      const firstDeletedAt = db.trials[0].deleted_at.getTime();
      await new Promise((r) => setTimeout(r, 5));
      await service.deleteMe(db.users[0].id);
      expect(db.trials).toHaveLength(1);
      expect(db.trials[0].deleted_at.getTime()).toBeGreaterThan(firstDeletedAt);
      expect(db.trials[0].trial_expires_at.getTime()).toBe(expires.getTime());
    });
  });

  describe('파기 작업 F6', () => {
    it('deleted_at < now − 보관기간 조건으로 삭제, 실패해도 throw하지 않음', async () => {
      const where = jest.fn();
      const ok = {
        createQueryBuilder: () => {
          const qb: any = {
            delete: () => qb,
            from: () => qb,
            where: (...a: any[]) => (where(...a), qb),
            execute: async () => ({ affected: 2 }),
          };
          return qb;
        },
      };
      const now = new Date();
      expect(await new DeletedAccountTrialCleanupService(ok as any).purgeExpired(now)).toBe(2);
      expect(where).toHaveBeenCalledWith('deleted_at < :cutoff', {
        cutoff: new Date(now.getTime() - DELETED_ACCOUNT_TRIAL_RETENTION_MS),
      });

      const bad = {
        createQueryBuilder: () => {
          throw new Error('db down');
        },
      };
      await expect(
        new DeletedAccountTrialCleanupService(bad as any).purgeExpired(),
      ).resolves.toBe(0);
      expect(errorSpy).toHaveBeenCalled();
      // #564 QA: 예약 실행기는 rethrow로 불러 실패를 러너 종료 코드에 남긴다
      const strict = new DeletedAccountTrialCleanupService(bad as never);
      await expect(strict.purgeExpired(undefined, { rethrow: true })).rejects.toThrow('db down');
    });

    it('보관 기간 안의 행은 남기고 지난 행만 지운다 (키가 없어도)', async () => {
      delete process.env[DELETED_ACCOUNT_HASH_KEY_ENV];
      const now = new Date();
      const db = {
        trials: [
          { email_hash: 'a'.repeat(64), deleted_at: new Date(now.getTime() - 10 * DAY) },
          {
            email_hash: 'b'.repeat(64),
            deleted_at: new Date(now.getTime() - DELETED_ACCOUNT_TRIAL_RETENTION_MS - 1),
          },
        ] as any[],
      };
      expect(await cleanupOn(db).purgeExpired(now)).toBe(1);
      expect(db.trials.map((r) => r.email_hash[0])).toEqual(['a']);
    });
  });

  describe('보관 테이블 없음 가드 (#209 QA 문제 1·2)', () => {
    /** hasTable 결과를 바꿀 수 있는 파기 서비스 (메모리 db 공유) */
    function cleanupWithTable(
      db: { trials: DeletedAccountTrial[] },
      state: { exists: boolean | Error },
    ) {
      const svc = cleanupOn(db);
      const released = jest.fn();
      (svc as any).trials.manager = {
        connection: {
          createQueryRunner: () => ({
            hasTable: jest.fn(async (name: string) => {
              expect(name).toBe('deleted_account_trials');
              if (state.exists instanceof Error) throw state.exists;
              return state.exists;
            }),
            release: released,
          }),
        },
      };
      return { svc, released };
    }

    it('테이블이 있으면 켜진 상태 유지, QueryRunner는 반환', async () => {
      const { db } = makeService();
      const { svc, released } = cleanupWithTable(db, { exists: true });
      await svc.onModuleInit();
      expect(isDeletedAccountTrialTableReady()).toBe(true);
      expect(resolveDeletedAccountTrialKey()).toBe(KEY);
      expect(released).toHaveBeenCalledTimes(1);
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('키가 있어도 테이블이 없으면 꺼짐: 탈퇴 성공·upsert 없음, 가입은 보관 테이블 조회 없음, error 1줄', async () => {
      const { service, db, manager } = makeService();
      const { svc } = cleanupWithTable(db, { exists: false });
      await svc.onModuleInit();
      expect(isDeletedAccountTrialTableReady()).toBe(false);
      expect(resolveDeletedAccountTrialKey()).toBeNull();
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(String(errorSpy.mock.calls[0][0])).toContain('deleted_account_trials');

      const id = seedUser(db, 'nt@x.com', trialEndingAt(new Date(Date.now() + 5 * DAY)));
      await service.deleteMe(id);
      expect(db.users).toHaveLength(0);
      expect(manager.upsert).not.toHaveBeenCalled();

      await service.signup('nt@x.com', 'Passw0rd!', undefined, {}, '123456');
      expect(db.users[0].club_trial_started_at).toBeUndefined();
      expect(
        manager.findOne.mock.calls.some(([entity]: any[]) => entity === DeletedAccountTrial),
      ).toBe(false);
      expectNoSecretsInLogs('nt@x.com');
    });

    it('키도 테이블도 없으면 error 없이 warn만', async () => {
      delete process.env[DELETED_ACCOUNT_HASH_KEY_ENV];
      const { db } = makeService();
      const { svc } = cleanupWithTable(db, { exists: false });
      await svc.onModuleInit();
      expect(errorSpy).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledTimes(2); // 키 없음 1 + 테이블 없음 1
    });

    it('테이블이 없으면 크론은 삭제 쿼리 없이 0, error 로그 없음', async () => {
      const db = { trials: [] as DeletedAccountTrial[] };
      const { svc } = cleanupWithTable(db, { exists: false });
      await svc.onModuleInit();
      errorSpy.mockClear();
      const qb = jest.spyOn((svc as any).trials, 'createQueryBuilder');
      expect(await svc.purgeExpired()).toBe(0);
      expect(qb).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('나중에 테이블이 생기면 크론이 다시 확인해 기능을 켠다', async () => {
      const now = new Date();
      const db = {
        trials: [
          {
            email_hash: 'z'.repeat(64),
            deleted_at: new Date(now.getTime() - DELETED_ACCOUNT_TRIAL_RETENTION_MS - DAY),
          },
        ] as any[],
      };
      const state = { exists: false as boolean | Error };
      const { svc } = cleanupWithTable(db, state);
      await svc.onModuleInit();
      expect(resolveDeletedAccountTrialKey()).toBeNull();
      state.exists = true;
      expect(await svc.purgeExpired(now)).toBe(1);
      expect(isDeletedAccountTrialTableReady()).toBe(true);
      expect(resolveDeletedAccountTrialKey()).toBe(KEY);
    });

    it('테이블 확인 자체가 실패하면(DB 오류) 기능만 끄고 throw하지 않는다', async () => {
      const { db } = makeService();
      const { svc } = cleanupWithTable(db, { exists: new Error('conn refused') });
      await expect(svc.onModuleInit()).resolves.toBeUndefined();
      expect(isDeletedAccountTrialTableReady()).toBe(false);
      expect(resolveDeletedAccountTrialKey()).toBeNull();
    });
  });
});
