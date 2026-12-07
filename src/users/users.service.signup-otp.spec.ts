import {
  BadRequestException,
  ConflictException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  EMAIL_ALREADY_REGISTERED,
  EMAIL_NOT_VERIFIED,
  UsersService,
} from './users.service';
import {
  EmailService,
  OTP_CONSUME_WINDOW_MS,
  OTP_MAX_FAILED_ATTEMPTS,
} from '../email/email.service';
import { resetSignupOtpModeWarningsForTest } from './signup-otp-mode';
import { normalizeEmail } from '../common/normalize-email';

/**
 * #171 가입 API의 서버 측 OTP 검증 테스트.
 *
 * 실제 EmailService(sendOtp·verifyOtp·consumeVerifiedOtp)를 쓰고, MySQL 대신 메모리 테이블을 둔다.
 * - email_auth: consumeVerifiedOtp가 만드는 DELETE 쿼리의 파라미터(email·verified·since·code)를 해석해 지운다.
 *   한 번의 동기 처리로 지우므로 실제 단일 DELETE처럼 동시 요청 중 하나만 성공한다.
 * - 트랜잭션: 콜백이 throw하면 시작 시점 스냅샷으로 되돌린다(롤백).
 * - users.email은 DB 콜레이션처럼 대소문자를 무시하는 고유 제약(ER_DUP_ENTRY)을 흉내 낸다.
 * 실제 MySQL 잠금·동시성은 테스트 DB 통합 시험으로 따로 확인해야 한다(보고서 남은 이슈).
 */

type OtpRow = {
  id: number;
  email: string;
  code: string;
  is_verified: boolean;
  failed_attempts: number;
  created_at: Date;
};

function makeWorld() {
  const users: any[] = [];
  const otps: OtpRow[] = [];
  let seq = 0;
  const sameEmail = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const tick = () => new Promise((r) => setImmediate(r));

  // ── email_auth 저장소 (EmailService가 쓰는 메서드만) ──
  const matches = (row: OtpRow, where: any) =>
    Object.entries(where).every(([k, v]) => {
      if (k === 'created_at') return true; // purge 경로(LessThan)는 이 테스트에서 쓰지 않는다
      return (row as any)[k] === v;
    });
  const exhausted = (row: OtpRow, max: number) => row.failed_attempts >= max;
  const queryBuilder = (undo?: Array<() => void>) => {
    const p: any = {};
    let op: 'delete' | 'update' = 'delete';
    let setVals: any = null;
    const qb: any = {
      delete: () => ((op = 'delete'), qb),
      update: () => ((op = 'update'), qb),
      set: (v: any) => ((setVals = v), qb),
      from: () => qb,
      where: (_c: string, params: any) => (Object.assign(p, params), qb),
      andWhere: (_c: string, params: any) => (Object.assign(p, params), qb),
      execute: async () => {
        await tick();
        // verify-otp 경로: id + is_verified=0 조건의 조건부 UPDATE/DELETE (MySQL 한 문장처럼 동기 처리)
        if (p.id !== undefined) {
          const row = otps.find((o) => o.id === p.id && o.is_verified === p.unverified);
          if (!row) return { affected: 0 };
          if (op === 'delete') {
            if (p.max === undefined || !exhausted(row, p.max)) return { affected: 0 };
            otps.splice(otps.indexOf(row), 1);
            return { affected: 1 };
          }
          if (typeof setVals.failed_attempts === 'function') {
            if (setVals.failed_attempts() !== 'failed_attempts + 1') throw new Error('unexpected SET');
            row.failed_attempts += 1; // failed_attempts = failed_attempts + 1
            return { affected: 1 };
          }
          if ('code' in setVals) throw new Error('code 컬럼 변형 금지 (#171 QA)');
          if (p.max === undefined || exhausted(row, p.max)) return { affected: 0 };
          Object.assign(row, setVals);
          return { affected: 1 };
        }
        // consumeVerifiedOtp 경로
        const hit = otps.filter(
          (o) =>
            o.email === p.email &&
            o.is_verified === p.verified &&
            o.created_at.getTime() >= (p.since as Date).getTime() &&
            (p.code === undefined || o.code === p.code),
        );
        for (const h of hit) otps.splice(otps.indexOf(h), 1);
        undo?.push(() => otps.push(...hit));
        return { affected: hit.length };
      },
    };
    return qb;
  };
  const emailAuthRepo: any = {
    findOne: async ({ where, order }: any) => {
      const rows = otps.filter((o) => matches(o, where));
      if (order?.created_at === 'DESC') rows.sort((a, b) => b.id - a.id);
      return rows[0] ? { ...rows[0] } : null;
    },
    delete: async (crit: any) => {
      const before = otps.length;
      const keep = otps.filter((o) =>
        typeof crit === 'number' ? o.id !== crit : !matches(o, crit),
      );
      otps.splice(0, otps.length, ...keep);
      return { affected: before - otps.length };
    },
    create: (v: any) => ({ ...v }),
    save: async (v: any) => {
      const existing = otps.find((o) => o.id === v.id);
      if (existing) {
        Object.assign(existing, v);
        return v;
      }
      const row = { id: ++seq, is_verified: false, failed_attempts: 0, created_at: new Date(), ...v };
      otps.push(row);
      return row;
    },
    manager: { createQueryBuilder: () => queryBuilder() },
  };

  // ── users 저장소 ──
  const saveUser = async (u: any) => {
    await tick(); // 사전 조회가 동시에 통과하게 한 틱 양보
    const same = users.find((r) => r.id === u.id);
    if (same) {
      Object.assign(same, u); // 기존 행 갱신(비밀번호 재설정)
      return { ...same };
    }
    if (users.some((r) => sameEmail(r.email, u.email))) {
      throw Object.assign(new Error('Duplicate entry'), { code: 'ER_DUP_ENTRY', errno: 1062 });
    }
    users.push({ ...u });
    return { ...u };
  };
  const failNextUserSave = { on: false };
  /** 설정하면 트랜잭션 안 가입 여부 조회가 n건 모일 때까지 기다린다(사전 조회가 동시에 통과하는 경쟁 재현). */
  const findBarrier: { n: number; waiting: Array<() => void> } = { n: 0, waiting: [] };
  const barrier = async () => {
    if (findBarrier.n <= 1) return;
    await new Promise<void>((resolve) => {
      findBarrier.waiting.push(resolve);
      if (findBarrier.waiting.length >= findBarrier.n) findBarrier.waiting.forEach((f) => f());
    });
  };
  const userRepo: any = {
    findOne: async ({ where }: any) => users.find((r) => sameEmail(r.email, where.email)) ?? null,
    create: (v: any) => ({ ...v }),
    save: saveUser,
    delete: async ({ id }: any) => {
      const i = users.findIndex((r) => r.id === id);
      if (i >= 0) users.splice(i, 1);
      return { affected: i >= 0 ? 1 : 0 };
    },
  };

  const dataSource: any = {
    // 트랜잭션: 이 트랜잭션이 한 변경만 되돌리는 undo 로그로 롤백을 흉내 낸다(동시 트랜잭션끼리 간섭 없음).
    transaction: async (cb: (m: any) => Promise<unknown>) => {
      const undo: Array<() => void> = [];
      const manager = {
        createQueryBuilder: () => queryBuilder(undo),
        findOne: async (_e: unknown, opts: any) => {
          const r = await userRepo.findOne(opts);
          await barrier();
          return r;
        },
        save: async (_e: unknown, u: any) => {
          if (failNextUserSave.on) {
            failNextUserSave.on = false;
            throw new Error('INSERT failed (mock)');
          }
          const saved = await saveUser(u);
          undo.push(() => {
            const i = users.findIndex((r) => r.id === saved.id);
            if (i >= 0) users.splice(i, 1);
          });
          return saved;
        },
      };
      try {
        return await cb(manager);
      } catch (e) {
        for (const f of undo.reverse()) f();
        throw e;
      }
    },
  };

  const emailService = new EmailService(
    { get: () => 'test-key' } as unknown as ConfigService,
    emailAuthRepo,
  );
  (emailService as any).resend = { emails: { send: jest.fn(async () => ({ error: null })) } };

  const authSessions = {
    createSession: jest.fn(async () => ({
      access_token: 'a',
      access_token_expires_in: 3600,
      refresh_token: 'r',
    })),
    revokeAllForUser: jest.fn(async () => undefined),
  };
  const service = new UsersService(
    userRepo,
    {} as any,
    { sign: jest.fn(() => 'jwt-token') } as any,
    emailService,
    dataSource,
    authSessions as any,
  );

  /** send-otp → (선택) verify-otp. 발급된 code를 돌려준다. */
  const issueOtp = async (email: string, verify = true) => {
    await emailService.sendOtp(email);
    const row = otps.filter((o) => o.email === email).sort((a, b) => b.id - a.id)[0];
    if (verify) expect(await emailService.verifyOtp(email, row.code)).toBe(true);
    return row.code;
  };
  /** 쿨다운(60초)을 피하려고 기존 기록의 생성 시각을 과거로 민다. */
  const ageOtps = (email: string, ms: number) => {
    for (const o of otps) if (o.email === email) o.created_at = new Date(o.created_at.getTime() - ms);
  };

  return {
    service,
    emailService,
    users,
    otps,
    userRepo,
    issueOtp,
    ageOtps,
    failNextUserSave,
    findBarrier,
  };
}

const notVerified = (err: any) => {
  expect(err).toBeInstanceOf(BadRequestException);
  expect(err.getResponse()).toEqual({
    statusCode: 400,
    code: EMAIL_NOT_VERIFIED,
    message: '이메일 인증이 만료되었거나 완료되지 않았습니다. 인증을 다시 진행해 주세요.',
  });
};

describe('UsersService.signup OTP 서버 검증 (#171)', () => {
  let logSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;
  const savedMode = process.env.SIGNUP_OTP_MODE;

  beforeEach(() => {
    delete process.env.SIGNUP_OTP_MODE;
    resetSignupOtpModeWarningsForTest();
    logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (savedMode === undefined) delete process.env.SIGNUP_OTP_MODE;
    else process.env.SIGNUP_OTP_MODE = savedMode;
  });

  const logged = (spy: jest.SpyInstance) => spy.mock.calls.map((c) => String(c[0])).join('\n');

  it('AC-1 send → verify → signup(code) 이면 가입되고 인증 기록이 지워진다', async () => {
    const w = makeWorld();
    const code = await w.issueOtp('new@example.com');
    const res: any = await w.service.signup('new@example.com', 'password123', 'nick', {}, code);
    expect(res.access_token).toBe('jwt-token');
    expect(w.users).toHaveLength(1);
    expect(w.otps.filter((o) => o.email === 'new@example.com')).toHaveLength(0);
    expect(logged(logSpy)).toContain('signup ok signup_otp_path=code');
    expect(logged(logSpy)).not.toContain('new@example.com');
  });

  it.each(['compat', 'strict'])('AC-2 OTP 기록 없이 가입하면 400 EMAIL_NOT_VERIFIED (%s)', async (mode) => {
    process.env.SIGNUP_OTP_MODE = mode;
    const w = makeWorld();
    notVerified(await w.service.signup('a@example.com', 'password123').catch((e) => e));
    notVerified(
      await w.service.signup('a@example.com', 'password123', undefined, {}, '123456').catch((e) => e),
    );
    expect(w.users).toHaveLength(0);
  });

  it('AC-3 발송만 하고 verify하지 않은 code로는 가입할 수 없다', async () => {
    const w = makeWorld();
    const code = await w.issueOtp('a@example.com', false);
    notVerified(await w.service.signup('a@example.com', 'password123', undefined, {}, code).catch((e) => e));
    // compat 폴백(code 없음)도 verified가 아니면 실패
    notVerified(await w.service.signup('a@example.com', 'password123').catch((e) => e));
    expect(w.users).toHaveLength(0);
  });

  it('AC-4 A 이메일에서 인증한 code로 B 이메일을 가입할 수 없다', async () => {
    const w = makeWorld();
    const code = await w.issueOtp('a@example.com');
    notVerified(await w.service.signup('b@example.com', 'password123', undefined, {}, code).catch((e) => e));
    expect(w.users).toHaveLength(0);
    // A의 기록은 그대로 남아 A는 계속 가입할 수 있다
    await w.service.signup('a@example.com', 'password123', undefined, {}, code);
    expect(w.users).toHaveLength(1);
  });

  it('AC-5 가입에 쓴 code는 다시 쓸 수 없다 (탈퇴 후 재가입 포함)', async () => {
    const w = makeWorld();
    const code = await w.issueOtp('a@example.com');
    const res: any = await w.service.signup('a@example.com', 'password123', undefined, {}, code);
    // 탈퇴(행 삭제) 흉내
    await w.userRepo.delete({ id: res.user.id });
    notVerified(await w.service.signup('a@example.com', 'password123', undefined, {}, code).catch((e) => e));
    notVerified(await w.service.signup('a@example.com', 'password123').catch((e) => e));
    expect(w.users).toHaveLength(0);
  });

  it('AC-6 생성 후 30분이 지난 verified 기록은 쓸 수 없고, 29분이면 쓸 수 있다', async () => {
    const w = makeWorld();
    const code = await w.issueOtp('old@example.com');
    w.ageOtps('old@example.com', OTP_CONSUME_WINDOW_MS + 1000);
    notVerified(await w.service.signup('old@example.com', 'password123', undefined, {}, code).catch((e) => e));

    const code2 = await w.issueOtp('ok@example.com');
    w.ageOtps('ok@example.com', 29 * 60 * 1000);
    await w.service.signup('ok@example.com', 'password123', undefined, {}, code2);
    expect(w.users.map((u) => u.email)).toEqual(['ok@example.com']);
    expect(OTP_CONSUME_WINDOW_MS).toBe(30 * 60 * 1000);
  });

  it('AC-7 같은 email·code로 동시에 2건이면 201 1건 + 400 1건, 계정 1개', async () => {
    const w = makeWorld();
    const code = await w.issueOtp('race@example.com');
    const results = await Promise.allSettled([
      w.service.signup('race@example.com', 'password123', undefined, {}, code),
      w.service.signup('race@example.com', 'password123', undefined, {}, code),
    ]);
    expect(w.users).toHaveLength(1);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rej = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    notVerified(rej.reason);
  });

  it('AC-7b 같은 이메일의 서로 다른 verified code 2개로 동시 가입하면 201 1건 + 409 1건, 진 쪽 OTP는 롤백돼 남는다', async () => {
    const w = makeWorld();
    const c1 = await w.issueOtp('race2@example.com');
    w.ageOtps('race2@example.com', 61_000); // 재발송 쿨다운 통과
    const c2 = await w.issueOtp('race2@example.com');
    w.findBarrier.n = 2; // 두 요청 모두 "가입 안 됨"을 본 뒤 INSERT → 한쪽은 ER_DUP_ENTRY
    const results = await Promise.allSettled([
      w.service.signup('race2@example.com', 'password123', undefined, {}, c1),
      w.service.signup('race2@example.com', 'password123', undefined, {}, c2),
    ]);
    expect(w.users).toHaveLength(1);
    const rej = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rej.reason).toBeInstanceOf(ConflictException);
    expect(rej.reason.getResponse().code).toBe(EMAIL_ALREADY_REGISTERED);
    expect(w.otps.filter((o) => o.email === 'race2@example.com')).toHaveLength(1);
  });

  it('AC-8 compat에서도 틀린 code를 보내면 verified 기록이 있어도 400 (폴백 안 함)', async () => {
    const w = makeWorld();
    const code = await w.issueOtp('a@example.com');
    const wrong = code === '000000' ? '111111' : '000000';
    notVerified(await w.service.signup('a@example.com', 'password123', undefined, {}, wrong).catch((e) => e));
    expect(w.users).toHaveLength(0);
    expect(w.otps.filter((o) => o.is_verified)).toHaveLength(1); // 기록은 그대로
  });

  it('AC-9 compat: code 없이 verified 기록이 있으면 가입되고 legacy_verified 로그가 남는다', async () => {
    const w = makeWorld();
    await w.issueOtp('legacy@example.com');
    const res: any = await w.service.signup('legacy@example.com', 'password123');
    expect(res.access_token).toBe('jwt-token');
    expect(w.otps).toHaveLength(0);
    expect(logged(logSpy)).toContain('signup ok signup_otp_path=legacy_verified');
    // 빈 문자열 code도 구버전과 같게 본다
    await w.issueOtp('legacy2@example.com');
    await w.service.signup('legacy2@example.com', 'password123', undefined, {}, '  ');
    expect(w.users).toHaveLength(2);
  });

  it('AC-10 strict: code가 없으면 verified 기록이 있어도 400, code가 있으면 가입', async () => {
    process.env.SIGNUP_OTP_MODE = 'strict';
    const w = makeWorld();
    const code = await w.issueOtp('s@example.com');
    notVerified(await w.service.signup('s@example.com', 'password123').catch((e) => e));
    expect(w.otps.filter((o) => o.is_verified)).toHaveLength(1); // 소비하지 않음
    expect(logged(warnSpy)).toContain('strict_no_code');
    await w.service.signup('s@example.com', 'password123', undefined, {}, code);
    expect(w.users).toHaveLength(1);
  });

  it.each([[undefined], ['STRICTT'], ['']])(
    'AC-11 SIGNUP_OTP_MODE=%p 이면 compat로 동작하고 경고는 1번만 남는다',
    async (raw) => {
      if (raw === undefined) delete process.env.SIGNUP_OTP_MODE;
      else process.env.SIGNUP_OTP_MODE = raw;
      const w = makeWorld();
      await w.issueOtp('m1@example.com');
      await w.service.signup('m1@example.com', 'password123');
      await w.issueOtp('m2@example.com');
      await w.service.signup('m2@example.com', 'password123');
      expect(w.users).toHaveLength(2);
      const modeWarns = warnSpy.mock.calls.filter((c) => String(c[0]).includes('SIGNUP_OTP_MODE'));
      expect(modeWarns).toHaveLength(1);
    },
  );

  it('AC-12 가입된 이메일이라도 OTP 없이 보내면 409가 아니라 400 (열거 방지)', async () => {
    const w = makeWorld();
    const code = await w.issueOtp('taken@example.com');
    await w.service.signup('taken@example.com', 'password123', undefined, {}, code);

    const forTaken = await w.service.signup('taken@example.com', 'password123').catch((e) => e);
    const forNew = await w.service.signup('nobody@example.com', 'password123').catch((e) => e);
    notVerified(forTaken);
    notVerified(forNew);
    expect(forTaken.getResponse()).toEqual(forNew.getResponse());
    const forTakenCode = await w.service
      .signup('taken@example.com', 'password123', undefined, {}, '123456')
      .catch((e) => e);
    notVerified(forTakenCode);
  });

  it('AC-13 가입된 이메일로 인증을 마치고 가입하면 409 EMAIL_ALREADY_REGISTERED, OTP는 소비된다', async () => {
    const w = makeWorld();
    const c1 = await w.issueOtp('dup@example.com');
    await w.service.signup('dup@example.com', 'password123', undefined, {}, c1);
    w.ageOtps('dup@example.com', 61_000);
    const c2 = await w.issueOtp('dup@example.com');
    const err = await w.service.signup('dup@example.com', 'password123', undefined, {}, c2).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse().code).toBe(EMAIL_ALREADY_REGISTERED);
    expect(w.otps.filter((o) => o.email === 'dup@example.com')).toHaveLength(0);
    expect(logged(warnSpy)).not.toContain('dup@example.com');
  });

  it('AC-14 users INSERT가 실패하면 OTP가 되살아나 같은 code로 다시 가입할 수 있다', async () => {
    const w = makeWorld();
    const code = await w.issueOtp('tx@example.com');
    w.failNextUserSave.on = true;
    await expect(
      w.service.signup('tx@example.com', 'password123', undefined, {}, code),
    ).rejects.toThrow('INSERT failed');
    expect(w.users).toHaveLength(0);
    expect(w.otps.filter((o) => o.is_verified)).toHaveLength(1);

    await w.service.signup('tx@example.com', 'password123', undefined, {}, code);
    expect(w.users).toHaveLength(1);
  });

  it('AC-17 "User@Example.com " 으로 인증하고 "user@example.com"으로 가입할 수 있다', async () => {
    const w = makeWorld();
    // 컨트롤러가 send/verify 전에 normalizeEmail을 적용한다(#170). 같은 경로를 흉내 낸다.
    const code = await w.issueOtp(normalizeEmail('User@Example.com '));
    await w.service.signup('user@example.com', 'password123', undefined, {}, code);
    expect(w.users[0].email).toBe('user@example.com');
  });

  it('code가 숫자로 와도 문자열로 비교한다, 객체 등 이상한 값은 400', async () => {
    const w = makeWorld();
    const code = await w.issueOtp('n@example.com');
    notVerified(
      await w.service.signup('n@example.com', 'password123', undefined, {}, { $ne: '' }).catch((e) => e),
    );
    await w.service.signup('n@example.com', 'password123', undefined, {}, Number(code));
    expect(w.users).toHaveLength(1);
  });

  it('비밀번호 오류(400)는 OTP를 소비하지 않는다', async () => {
    const w = makeWorld();
    const code = await w.issueOtp('pw@example.com');
    await expect(
      w.service.signup('pw@example.com', 'short', undefined, {}, code),
    ).rejects.toThrow('비밀번호는 8자 이상');
    expect(w.otps.filter((o) => o.is_verified)).toHaveLength(1);
  });

  describe('AC-15 verify-otp 오답 횟수 제한', () => {
    const wrongOf = (c: string) => (c === '000000' ? '111111' : '000000');

    it(`오답 ${OTP_MAX_FAILED_ATTEMPTS - 1}번 뒤 정답은 성공`, async () => {
      const w = makeWorld();
      const code = await w.issueOtp('v@example.com', false);
      for (let i = 0; i < OTP_MAX_FAILED_ATTEMPTS - 1; i++) {
        expect(await w.emailService.verifyOtp('v@example.com', wrongOf(code))).toBe(false);
      }
      expect(await w.emailService.verifyOtp('v@example.com', code)).toBe(true);
    });

    it(`오답 ${OTP_MAX_FAILED_ATTEMPTS}번 뒤에는 정답도 실패하고 기록이 지워진다`, async () => {
      const w = makeWorld();
      const code = await w.issueOtp('v@example.com', false);
      for (let i = 0; i < OTP_MAX_FAILED_ATTEMPTS; i++) {
        expect(await w.emailService.verifyOtp('v@example.com', wrongOf(code))).toBe(false);
      }
      expect(w.otps).toHaveLength(0);
      expect(await w.emailService.verifyOtp('v@example.com', code)).toBe(false);
      notVerified(await w.service.signup('v@example.com', 'password123', undefined, {}, code).catch((e) => e));
    });

    it('다른 이메일의 오답은 서로 영향을 주지 않는다', async () => {
      const w = makeWorld();
      const ca = await w.issueOtp('a@example.com', false);
      const cb = await w.issueOtp('b@example.com', false);
      for (let i = 0; i < OTP_MAX_FAILED_ATTEMPTS; i++) {
        await w.emailService.verifyOtp('a@example.com', wrongOf(ca));
      }
      expect(await w.emailService.verifyOtp('b@example.com', cb)).toBe(true);
    });

    it('오답 횟수는 DB 행에 남는다: 서버 재시작·다른 인스턴스(새 EmailService)에서도 이어서 센다', async () => {
      const w = makeWorld();
      const code = await w.issueOtp('c@example.com', false);
      for (let i = 0; i < OTP_MAX_FAILED_ATTEMPTS - 1; i++) {
        await w.emailService.verifyOtp('c@example.com', wrongOf(code));
      }
      expect(w.otps[0]).toMatchObject({ code, failed_attempts: OTP_MAX_FAILED_ATTEMPTS - 1 });

      // 재시작 또는 다른 인스턴스: 메모리 상태 없이 같은 저장소를 보는 새 서비스
      const restarted = new EmailService(
        { get: () => 'k' } as unknown as ConfigService,
        (w.emailService as any).emailAuthRepository,
      );
      expect((restarted as any).failedAttempts).toBeUndefined();
      expect(await restarted.verifyOtp('c@example.com', wrongOf(code))).toBe(false);
      expect(w.otps).toHaveLength(0);
      expect(await w.emailService.verifyOtp('c@example.com', code)).toBe(false);
    });

    it('동시 오답이 몰려도 횟수가 새지 않는다(한도 이상 동시 요청 뒤 정답 실패)', async () => {
      const w = makeWorld();
      const code = await w.issueOtp('p@example.com', false);
      const results = await Promise.all(
        Array.from({ length: OTP_MAX_FAILED_ATTEMPTS + 2 }, () =>
          w.emailService.verifyOtp('p@example.com', wrongOf(code)),
        ),
      );
      expect(results.every((r) => r === false)).toBe(true);
      expect(w.otps).toHaveLength(0);
      expect(await w.emailService.verifyOtp('p@example.com', code)).toBe(false);
    });

    it('오답 뒤 정답 인증해도 code는 발송한 6자리 그대로라 가입에 쓰인다', async () => {
      const w = makeWorld();
      const code = await w.issueOtp('m@example.com', false);
      await w.emailService.verifyOtp('m@example.com', wrongOf(code));
      await w.emailService.verifyOtp('m@example.com', wrongOf(code));
      expect(await w.emailService.verifyOtp('m@example.com', code)).toBe(true);
      expect(w.otps[0]).toMatchObject({ code, is_verified: true, failed_attempts: 2 });
      await expect(
        w.service.signup('m@example.com', 'password123', undefined, {}, code),
      ).resolves.toBeDefined();
    });

    it('오답이 쌓여도 code 컬럼은 변하지 않고, 빈 문자열은 통과하지 않는다', async () => {
      const w = makeWorld();
      const code = await w.issueOtp('s@example.com', false);
      await w.emailService.verifyOtp('s@example.com', wrongOf(code));
      expect(w.otps[0].code).toBe(code);
      expect(w.otps[0].code).toMatch(/^\d{6}$/);
      expect(await w.emailService.verifyOtp('s@example.com', '')).toBe(false);
    });

    it('새 코드를 다시 받으면 오답 횟수는 새 코드 기준으로 0부터 센다', async () => {
      const w = makeWorld();
      const c1 = await w.issueOtp('n@example.com', false);
      for (let i = 0; i < OTP_MAX_FAILED_ATTEMPTS - 1; i++) {
        await w.emailService.verifyOtp('n@example.com', wrongOf(c1));
      }
      w.ageOtps('n@example.com', 61_000);
      const c2 = await w.issueOtp('n@example.com', false);
      expect(w.otps).toHaveLength(1);
      expect(w.otps[0]).toMatchObject({ code: c2, failed_attempts: 0 });
    });
  });

  describe('AC-16 비밀번호 재설정 회귀', () => {
    it('send → verify → reset 은 성공, 같은 code 재사용은 401', async () => {
      const w = makeWorld();
      const c0 = await w.issueOtp('r@example.com');
      await w.service.signup('r@example.com', 'password123', undefined, {}, c0);
      w.ageOtps('r@example.com', 61_000);
      const code = await w.issueOtp('r@example.com');
      await expect(w.service.resetPasswordWithOtp('r@example.com', code, 'newpass123')).resolves.toEqual({
        message: '비밀번호가 변경되었습니다.',
      });
      const err = await w.service.resetPasswordWithOtp('r@example.com', code, 'newpass123').catch((e) => e);
      expect(err).toBeInstanceOf(UnauthorizedException);
      expect(err.message).toBe('인증번호가 일치하지 않거나 만료되었습니다.');
    });

    it('verify 없이 reset 하면 401 (이전에는 통과했다)', async () => {
      const w = makeWorld();
      const c0 = await w.issueOtp('r2@example.com');
      await w.service.signup('r2@example.com', 'password123', undefined, {}, c0);
      w.ageOtps('r2@example.com', 61_000);
      const code = await w.issueOtp('r2@example.com', false);
      const err = await w.service.resetPasswordWithOtp('r2@example.com', code, 'newpass123').catch((e) => e);
      expect(err).toBeInstanceOf(UnauthorizedException);
      expect(w.otps).toHaveLength(1); // 미인증 기록은 소비하지 않음
    });
  });
});
