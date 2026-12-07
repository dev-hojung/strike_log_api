import { ConflictException, Logger } from '@nestjs/common';
import { EMAIL_ALREADY_REGISTERED, UsersService } from './users.service';
import { normalizeEmail } from '../common/normalize-email';

/**
 * #170 회원가입 409 회귀 테스트.
 * users 테이블은 메모리 배열로 흉내 낸다. email 고유 제약은 DB(utf8mb4_0900_ai_ci)처럼
 * 대소문자를 무시하고 비교하며, 위반 시 ER_DUP_ENTRY를 던진다.
 */
function makeRepo() {
  const rows: any[] = [];
  const sameEmail = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const repo = {
    rows,
    findOne: jest.fn(async ({ where }: any) =>
      rows.find((r) => sameEmail(r.email, where.email)) ?? null,
    ),
    create: jest.fn((v: any) => ({ ...v })),
    save: jest.fn(async (u: any) => {
      // 동시 요청 흉내: 저장 직전에 한 틱 양보해 사전 조회가 둘 다 통과하게 한다.
      await new Promise((r) => setImmediate(r));
      if (rows.some((r) => sameEmail(r.email, u.email))) {
        throw Object.assign(new Error('Duplicate entry'), {
          code: 'ER_DUP_ENTRY',
          errno: 1062,
        });
      }
      rows.push({ ...u });
      return { ...u };
    }),
    delete: jest.fn(async ({ id }: any) => {
      const i = rows.findIndex((r) => r.id === id);
      if (i >= 0) rows.splice(i, 1);
      return { affected: i >= 0 ? 1 : 0 };
    }),
  };
  return repo;
}

function makeService() {
  const users = makeRepo();
  const jwt = { sign: jest.fn(() => 'jwt-token') };
  const authSessions = {
    createSession: jest.fn(async () => ({
      access_token: 'a',
      access_token_expires_in: 3600,
      refresh_token: 'r',
    })),
  };
  // #171: 가입은 OTP 소비 + users 저장을 한 트랜잭션에서 한다.
  // 이 파일은 #170(409) 동작만 보므로 OTP는 항상 통과시키고, 트랜잭션 manager는 users 저장소로 연결한다.
  // OTP 검증 자체는 users.service.signup-otp.spec.ts에서 본다.
  const emailService = { consumeVerifiedOtp: jest.fn(async () => true) };
  const dataSource = {
    transaction: async (cb: (m: any) => Promise<unknown>) =>
      cb({
        findOne: (_entity: unknown, opts: any) => users.findOne(opts),
        save: (_entity: unknown, u: any) => users.save(u),
      }),
  };
  const service = new UsersService(
    users as any,
    {} as any,
    jwt as any,
    emailService as any,
    dataSource as any,
    authSessions as any,
  );
  return { service, users, authSessions };
}

describe('UsersService.signup (#170)', () => {
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('처음 쓰는 이메일이면 계정을 만들고 토큰을 준다', async () => {
    const { service, users } = makeService();
    const res: any = await service.signup('new@example.com', 'password123', 'nick');
    expect(res.access_token).toBe('jwt-token');
    expect(res.user.password).toBeUndefined();
    expect(users.rows).toHaveLength(1);
  });

  it('이미 가입된 이메일이면 409 + code EMAIL_ALREADY_REGISTERED', async () => {
    const { service } = makeService();
    await service.signup('dup@example.com', 'password123');
    const err = await service.signup('dup@example.com', 'password123').catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toEqual({
      statusCode: 409,
      code: EMAIL_ALREADY_REGISTERED,
      message: '이미 가입된 이메일입니다.',
    });
  });

  it('이메일 앞뒤 공백·대문자는 정규화해 저장하고, 같은 이메일로 보고 409를 낸다', async () => {
    const { service, users } = makeService();
    await service.signup('  User@Example.COM ', 'password123');
    expect(users.rows[0].email).toBe('user@example.com');
    expect(users.rows[0].nickname).toBe('user');

    const err = await service.signup('user@example.com', 'password123').catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(users.rows).toHaveLength(1);
  });

  it('같은 이메일로 동시에 2건 오면 계정 1개, 응답은 성공 1건 + 409 1건 (ER_DUP_ENTRY 경로)', async () => {
    const { service, users } = makeService();
    const results = await Promise.allSettled([
      service.signup('race@example.com', 'password123'),
      service.signup('RACE@example.com', 'password123'),
    ]);
    expect(users.rows).toHaveLength(1);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(ConflictException);
    expect(rejected[0].reason.getResponse().code).toBe(EMAIL_ALREADY_REGISTERED);
  });

  it('세션 발급이 실패하면 계정을 되돌려, 재시도가 409가 아니라 성공한다', async () => {
    const { service, users, authSessions } = makeService();
    authSessions.createSession.mockRejectedValueOnce(new Error("Table 'auth_sessions' doesn't exist"));

    await expect(
      service.signup('retry@example.com', 'password123', undefined, { authV2: true }),
    ).rejects.toThrow("auth_sessions");
    expect(users.rows).toHaveLength(0);

    const res: any = await service.signup('retry@example.com', 'password123', undefined, {
      authV2: true,
    });
    expect(res.refresh_token).toBe('r');
    expect(users.rows).toHaveLength(1);
  });

  it('세션 쪽 중복 키 오류를 "이미 가입된 이메일" 409로 바꾸지 않는다', async () => {
    const { service, users, authSessions } = makeService();
    authSessions.createSession.mockRejectedValueOnce(
      Object.assign(new Error('Duplicate entry'), { code: 'ER_DUP_ENTRY', errno: 1062 }),
    );
    const err = await service
      .signup('sess@example.com', 'password123', undefined, { authV2: true })
      .catch((e) => e);
    expect(err).not.toBeInstanceOf(ConflictException);
    expect(users.rows).toHaveLength(0);
  });

  it('409 로그에 이메일 원문을 남기지 않는다', async () => {
    const { service } = makeService();
    await service.signup('secretperson@example.com', 'password123');
    await service.signup('secretperson@example.com', 'password123').catch(() => undefined);
    const logged = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).toContain('signup conflict');
    expect(logged).not.toContain('secretperson@example.com');
    expect(logged).toContain('se***@example.com');
  });

  it('이메일이 없으면 400 (500 아님)', async () => {
    const { service } = makeService();
    await expect(service.signup(undefined as any, 'password123')).rejects.toMatchObject({
      status: 400,
    });
  });
});

describe('normalizeEmail', () => {
  it('trim + 소문자, 문자열이 아니면 그대로', () => {
    expect(normalizeEmail('  A@B.Com ')).toBe('a@b.com');
    expect(normalizeEmail(undefined)).toBeUndefined();
  });
});
