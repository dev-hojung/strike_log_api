import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { FindOperator } from 'typeorm';
import { AuthSessionService } from './auth-session.service';
import { AuthSession } from './entities/auth-session.entity';
import { sha256Hex } from './auth-tokens';
import type { JwtPayload } from './jwt.strategy';

/* ─── 메모리 저장소 (MySQL 대신). where 객체·배열, IsNull, MoreThan 만 지원 ─── */
function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([k, v]) => {
    const cur = row[k];
    if (v instanceof FindOperator) {
      if (v.type === 'isNull') return cur == null;
      if (v.type === 'moreThan') return cur != null && (cur as Date) > (v.value as Date);
      throw new Error(`unsupported operator ${v.type}`);
    }
    if (v instanceof Date) return cur instanceof Date && cur.getTime() === v.getTime();
    return cur === v;
  });
}
const clone = <T>(r: T): T => ({ ...(r as object) }) as T;

class FakeRepo<T extends Record<string, any>> {
  rows: T[] = [];
  constructor(private readonly uniques: (keyof T)[] = []) {}
  async insert(e: T) {
    await Promise.resolve();
    for (const u of this.uniques) {
      if (e[u] != null && this.rows.some((r) => r[u] === e[u])) {
        throw Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY', errno: 1062 });
      }
    }
    this.rows.push(clone(e));
  }
  async findOne(opts: { where: Record<string, unknown> | Record<string, unknown>[] }) {
    await Promise.resolve();
    const ws = Array.isArray(opts.where) ? opts.where : [opts.where];
    const r = this.rows.find((row) => ws.some((w) => matches(row, w)));
    return r ? clone(r) : null;
  }
  async find(opts: { where: Record<string, unknown>; order?: Record<string, 'ASC' | 'DESC'> }) {
    await Promise.resolve();
    let list = this.rows.filter((r) => matches(r, opts.where)).map(clone);
    const [key, dir] = Object.entries(opts.order ?? {})[0] ?? [];
    if (key) {
      list = list.sort((a, b) => {
        const d = (a[key] as Date).getTime() - (b[key] as Date).getTime();
        return dir === 'DESC' ? -d : d;
      });
    }
    return list;
  }
  async update(where: Record<string, unknown>, partial: Partial<T>) {
    await Promise.resolve();
    let affected = 0;
    for (const r of this.rows) {
      if (matches(r, where)) {
        Object.assign(r, partial);
        affected++;
      }
    }
    return { affected };
  }
}

class TestAuthSessionService extends AuthSessionService {
  clock = new Date('2026-12-01T00:00:00Z');
  protected now(): Date {
    return new Date(this.clock.getTime());
  }
  advance(ms: number) {
    this.clock = new Date(this.clock.getTime() + ms);
  }
}

const SEC = 1000;
const DAY = 24 * 60 * 60 * SEC;
const USER = { id: 'user-1', email: 'u1@test.com' };

describe('AuthSessionService (#124)', () => {
  let sessions: FakeRepo<AuthSession>;
  let users: FakeRepo<{ id: string; email: string }>;
  let jwt: JwtService;
  let svc: TestAuthSessionService;
  let env: Record<string, string>;
  let logs: string[];

  beforeEach(() => {
    sessions = new FakeRepo<AuthSession>(['current_token_hash', 'legacy_token_hash']);
    users = new FakeRepo<{ id: string; email: string }>();
    users.rows.push({ ...USER }, { id: 'user-2', email: 'u2@test.com' });
    jwt = new JwtService({ secret: 'test-secret', signOptions: { expiresIn: '7d' } });
    env = {};
    const config = { get: (k: string) => env[k] } as unknown as ConfigService;
    svc = new TestAuthSessionService(sessions as never, users as never, jwt, config);
    logs = [];
    for (const m of ['log', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, m).mockImplementation(((msg: unknown) => {
        logs.push(String(msg));
      }) as never);
    }
  });

  afterEach(() => jest.restoreAllMocks());

  const decode = (t: string) => jwt.decode<JwtPayload & { exp: number; iat: number }>(t);
  const only = () => {
    expect(sessions.rows).toHaveLength(1);
    return sessions.rows[0];
  };

  // AC-S1
  it('세션 생성: access(1h, ver:2, sid) + refresh, DB에는 해시만', async () => {
    const pair = await svc.createSession(USER, { platform: 'android' });
    const p = decode(pair.access_token);
    expect(p.ver).toBe(2);
    expect(p.sub).toBe(USER.id);
    expect(p.exp - p.iat).toBe(3600);
    expect(pair.access_token_expires_in).toBe(3600);
    const row = only();
    expect(p.sid).toBe(row.id);
    expect(row.current_token_hash).toBe(sha256Hex(pair.refresh_token));
    expect(JSON.stringify(row)).not.toContain(pair.refresh_token);
    expect(row.platform).toBe('android');
    expect(row.absolute_expires_at.getTime() - row.created_at.getTime()).toBe(365 * DAY);
    expect(row.idle_expires_at.getTime() - row.created_at.getTime()).toBe(60 * DAY);
  });

  it('JWT_ACCESS_EXPIRES_IN_V2=60s 로 만료를 줄일 수 있다', async () => {
    env.JWT_ACCESS_EXPIRES_IN_V2 = '60s';
    const pair = await svc.createSession(USER);
    const p = decode(pair.access_token);
    expect(p.exp - p.iat).toBe(60);
    expect(pair.access_token_expires_in).toBe(60);
  });

  // AC-S5
  it('정상 회전: 새 쌍, 이전 토큰은 previous로 이동, 유휴 만료 연장', async () => {
    const first = await svc.createSession(USER);
    svc.advance(10 * DAY);
    const next = await svc.refresh(first.refresh_token);
    expect(next.refresh_token).not.toBe(first.refresh_token);
    const row = only();
    expect(row.previous_token_hash).toBe(sha256Hex(first.refresh_token));
    expect(row.current_token_hash).toBe(sha256Hex(next.refresh_token));
    expect(row.idle_expires_at.getTime()).toBe(svc.clock.getTime() + 60 * DAY);
    expect(decode(next.access_token).sid).toBe(row.id);
  });

  // AC-S6
  it('회전 후 60초 안에 이전 토큰 재전송 → 200, 세션 유지', async () => {
    const first = await svc.createSession(USER);
    const second = await svc.refresh(first.refresh_token);
    svc.advance(30 * SEC);
    const retry = await svc.refresh(first.refresh_token);
    expect(retry.refresh_token).not.toBe(second.refresh_token);
    const row = only();
    expect(row.revoked_at).toBeNull();
    expect(row.current_token_hash).toBe(sha256Hex(retry.refresh_token));
    // 재시도로 받은 토큰으로 계속 회전 가능
    await expect(svc.refresh(retry.refresh_token)).resolves.toBeDefined();
  });

  // AC-S7
  it('회전 후 60초가 지나 이전 토큰 재사용 → 401, 세션 폐기, current도 401', async () => {
    const first = await svc.createSession(USER);
    const second = await svc.refresh(first.refresh_token);
    svc.advance(61 * SEC);
    await expect(svc.refresh(first.refresh_token)).rejects.toMatchObject({
      response: { code: 'refresh_invalid' },
      status: 401,
    });
    expect(only().revoke_reason).toBe('reuse_detected');
    await expect(svc.refresh(second.refresh_token)).rejects.toMatchObject({ status: 401 });
  });

  // AC-S8
  it('같은 refresh로 동시 2건 → 둘 다 성공, 이중 회전 없음, 세션 유지', async () => {
    const first = await svc.createSession(USER);
    const [a, b] = await Promise.all([
      svc.refresh(first.refresh_token),
      svc.refresh(first.refresh_token),
    ]);
    const row = only();
    expect(row.revoked_at).toBeNull();
    expect(row.previous_token_hash).toBe(sha256Hex(first.refresh_token));
    // 마지막으로 처리된 응답의 토큰이 current다
    expect([sha256Hex(a.refresh_token), sha256Hex(b.refresh_token)]).toContain(
      row.current_token_hash,
    );
  });

  // AC-S9
  it('유휴 60일 초과 → 401', async () => {
    const first = await svc.createSession(USER);
    svc.advance(60 * DAY + SEC);
    await expect(svc.refresh(first.refresh_token)).rejects.toMatchObject({ status: 401 });
  });

  it('계속 써도 절대 365일 초과 → 401 (유휴 만료는 절대 만료를 넘지 않음)', async () => {
    let pair = await svc.createSession(USER);
    for (let i = 0; i < 7; i++) {
      svc.advance(50 * DAY);
      pair = await svc.refresh(pair.refresh_token);
    }
    // 350일 경과
    expect(only().idle_expires_at.getTime()).toBe(only().absolute_expires_at.getTime());
    svc.advance(15 * DAY + SEC);
    await expect(svc.refresh(pair.refresh_token)).rejects.toMatchObject({ status: 401 });
  });

  it('모르는 토큰·형식 오류 → 401', async () => {
    await expect(svc.refresh('x'.repeat(43))).rejects.toMatchObject({ status: 401 });
    await expect(svc.refresh(undefined)).rejects.toMatchObject({ status: 401 });
    await expect(svc.refresh(123)).rejects.toMatchObject({ status: 401 });
  });

  it('탈퇴 등으로 사용자가 없으면 401 + 세션 폐기', async () => {
    const first = await svc.createSession(USER);
    users.rows = users.rows.filter((u) => u.id !== USER.id);
    await expect(svc.refresh(first.refresh_token)).rejects.toMatchObject({ status: 401 });
    expect(only().revoke_reason).toBe('user_missing');
  });

  // AC-S11
  it('로그아웃 후 refresh 401, 모르는 토큰 로그아웃은 조용히 성공', async () => {
    const first = await svc.createSession(USER);
    await svc.logout(first.refresh_token);
    expect(only().revoke_reason).toBe('logout');
    await expect(svc.refresh(first.refresh_token)).rejects.toMatchObject({ status: 401 });
    await expect(svc.logout('unknown-token-unknown-token')).resolves.toBeUndefined();
    await expect(svc.logout(undefined)).resolves.toBeUndefined();
  });

  // AC-S12
  it('revokeAllForUser: exceptSid 제외, 다른 사용자 영향 없음', async () => {
    const a = await svc.createSession(USER);
    const b = await svc.createSession(USER);
    const other = await svc.createSession({ id: 'user-2', email: 'u2@test.com' });
    const keepSid = decode(a.access_token).sid!;
    const n = await svc.revokeAllForUser(USER.id, 'password_changed', keepSid);
    expect(n).toBe(1);
    await expect(svc.refresh(a.refresh_token)).resolves.toBeDefined();
    await expect(svc.refresh(b.refresh_token)).rejects.toMatchObject({ status: 401 });
    await expect(svc.refresh(other.refresh_token)).resolves.toBeDefined();
    await svc.revokeAllForUser(USER.id, 'password_reset');
    expect(
      sessions.rows.filter((r) => r.user_id === USER.id && !r.revoked_at),
    ).toHaveLength(0);
  });

  // AC-S14
  it('11번째 로그인 시 가장 오래 안 쓴 세션 폐기', async () => {
    const pairs = [];
    for (let i = 0; i < 10; i++) {
      pairs.push(await svc.createSession(USER));
      svc.advance(SEC);
    }
    // 0번을 최근에 사용 → 가장 오래된 것은 1번
    await svc.refresh(pairs[0].refresh_token);
    svc.advance(SEC);
    await svc.createSession(USER);
    const revoked = sessions.rows.filter((r) => r.revoked_at);
    expect(revoked).toHaveLength(1);
    expect(revoked[0].id).toBe(decode(pairs[1].access_token).sid);
    expect(revoked[0].revoke_reason).toBe('limit_exceeded');
  });

  // AC-S10
  describe('upgradeLegacy', () => {
    const legacy = () => jwt.sign({ sub: USER.id, email: USER.email });

    it('1회 성공, 같은 토큰 2회째 409', async () => {
      const token = legacy();
      const pair = await svc.upgradeLegacy(USER, token, { authV2: true, platform: 'ios' });
      expect(decode(pair.access_token).ver).toBe(2);
      expect(only().legacy_token_hash).toBe(sha256Hex(token));
      await expect(
        svc.upgradeLegacy(USER, token, { authV2: true }),
      ).rejects.toMatchObject({ status: 409 });
    });

    it('동시 2건이면 DB UNIQUE로 하나만 성공', async () => {
      const token = legacy();
      const results = await Promise.allSettled([
        svc.upgradeLegacy(USER, token, { authV2: true }),
        svc.upgradeLegacy(USER, token, { authV2: true }),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.find((r) => r.status === 'rejected')).toMatchObject({
        reason: { status: 409 },
      });
    });

    it('v2 토큰(sid 있음)이나 헤더 없이 호출하면 400', async () => {
      await expect(
        svc.upgradeLegacy({ ...USER, sid: 'abc' }, legacy(), { authV2: true }),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        svc.upgradeLegacy(USER, legacy(), { authV2: false }),
      ).rejects.toMatchObject({ status: 400 });
    });
  });

  // AC-S15
  it('로그에 refresh·access 원문과 해시가 남지 않는다', async () => {
    const first = await svc.createSession(USER);
    const second = await svc.refresh(first.refresh_token);
    svc.advance(61 * SEC);
    await svc.refresh(first.refresh_token).catch(() => undefined);
    await svc.logout(second.refresh_token);
    const legacy = jwt.sign({ sub: USER.id, email: USER.email });
    await svc.upgradeLegacy(USER, legacy, { authV2: true });
    const all = logs.join('\n');
    expect(all.length).toBeGreaterThan(0);
    for (const secret of [
      first.refresh_token,
      second.refresh_token,
      first.access_token,
      second.access_token,
      legacy,
      sha256Hex(first.refresh_token),
      sha256Hex(second.refresh_token),
      sha256Hex(legacy),
    ]) {
      expect(all).not.toContain(secret);
    }
    expect(all).toContain('reuse_detected');
  });
});
