import { ConfigService } from '@nestjs/config';
import { FindOperator, Repository } from 'typeorm';
import { EmailService, EMAIL_AUTH_RETENTION_MS } from './email.service';
import { EmailAuth } from './entities/email-auth.entity';

describe('EmailService.purgeOldAuthRecords', () => {
  const makeService = (repo: Partial<Repository<EmailAuth>>) =>
    new EmailService(
      { get: () => 'test-key' } as unknown as ConfigService,
      repo as Repository<EmailAuth>,
    );

  it('보관 기간보다 오래된 기록을 인증 여부와 관계없이 삭제한다', async () => {
    const del = jest.fn().mockResolvedValue({ affected: 3 });
    const service = makeService({ delete: del });

    const before = Date.now();
    const affected = await service.purgeOldAuthRecords();

    expect(affected).toBe(3);
    expect(del).toHaveBeenCalledTimes(1);
    const where = del.mock.calls[0][0] as { created_at: FindOperator<Date>; is_verified?: unknown };
    expect(where.is_verified).toBeUndefined();
    expect(where.created_at.type).toBe('lessThan');
    const cutoff = (where.created_at.value as Date).getTime();
    expect(cutoff).toBeLessThanOrEqual(before - EMAIL_AUTH_RETENTION_MS + 1000);
    expect(cutoff).toBeGreaterThanOrEqual(before - EMAIL_AUTH_RETENTION_MS - 1000);
  });

  it('보관 기간은 OTP 유효기간(5분)보다 길고 방침 고지(24시간)보다 짧다', () => {
    expect(EMAIL_AUTH_RETENTION_MS).toBeGreaterThan(5 * 60 * 1000);
    expect(EMAIL_AUTH_RETENTION_MS + 60 * 60 * 1000).toBeLessThan(24 * 60 * 60 * 1000);
  });

  it('DB 오류가 나도 예외를 던지지 않고 0을 반환한다', async () => {
    const service = makeService({ delete: jest.fn().mockRejectedValue(new Error('db down')) });
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(service.purgeOldAuthRecords()).resolves.toBe(0);
  });
});

describe('EmailService.verifyOtp 오답 횟수 failed_attempts 컬럼 기록 (#171 QA 재보완)', () => {
  type Call = { op: string; set?: any; conds: Array<[string, Record<string, unknown>]> };
  const setup = (stored: string, affected = 1, failed = 0) => {
    const calls: Call[] = [];
    const manager = {
      createQueryBuilder: () => {
        const call: Call = { op: '', conds: [] };
        calls.push(call);
        const qb: any = {
          update: () => ((call.op = 'update'), qb),
          delete: () => ((call.op = 'delete'), qb),
          set: (v: any) => ((call.set = v), qb),
          from: () => qb,
          where: (c: string, p: Record<string, unknown>) => (call.conds.push([c, p]), qb),
          andWhere: (c: string, p: Record<string, unknown>) => (call.conds.push([c, p]), qb),
          execute: jest.fn().mockResolvedValue({ affected }),
        };
        return qb;
      },
    };
    const repo = {
      findOne: jest.fn().mockResolvedValue({
        id: 7,
        email: 'a@b.c',
        code: stored,
        failed_attempts: failed,
        is_verified: false,
        created_at: new Date(),
      }),
      delete: jest.fn(),
      save: jest.fn(() => {
        throw new Error('메모리 객체 save로 인증 처리 금지(조건부 UPDATE 사용)');
      }),
      manager,
    };
    const service = new EmailService({ get: () => 'k' } as unknown as ConfigService, repo as any);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    return { service, calls };
  };

  it('정답: id·미인증·failed_attempts<5 조건의 UPDATE 한 번으로 인증하고 code는 건드리지 않는다', async () => {
    const { service, calls } = setup('123456', 1, 2);
    await expect(service.verifyOtp('a@b.c', '123456')).resolves.toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].op).toBe('update');
    expect(calls[0].set).toEqual({ is_verified: true });
    const sql = calls[0].conds.map((c) => c[0]).join(' AND ');
    expect(sql).toContain('failed_attempts < :max');
    expect(Object.assign({}, ...calls[0].conds.map((c) => c[1]))).toMatchObject({
      id: 7,
      unverified: false,
      max: 5,
    });
  });

  it('정답이어도 조건부 UPDATE가 0건이면(동시에 한도 도달) 실패', async () => {
    const { service } = setup('123456', 0);
    await expect(service.verifyOtp('a@b.c', '123456')).resolves.toBe(false);
  });

  it('오답: failed_attempts = failed_attempts + 1(원자적 증가) 뒤 failed_attempts >= 5 인 행만 지우는 DELETE', async () => {
    const { service, calls } = setup('123456');
    await expect(service.verifyOtp('a@b.c', '000000')).resolves.toBe(false);
    expect(calls.map((c) => c.op)).toEqual(['update', 'delete']);
    expect(Object.keys(calls[0].set)).toEqual(['failed_attempts']);
    expect(calls[0].set.failed_attempts()).toBe('failed_attempts + 1');
    expect(calls[1].conds.map((c) => c[0]).join(' AND ')).toContain('failed_attempts >= :max');
    expect(Object.assign({}, ...calls[1].conds.map((c) => c[1]))).toMatchObject({
      id: 7,
      unverified: false,
      max: 5,
    });
  });

  it('이미 한도(5)에 닿은 행이면 정답이어도 인증 UPDATE 없이 삭제만 시도하고 실패', async () => {
    const { service, calls } = setup('123456', 1, 5);
    await expect(service.verifyOtp('a@b.c', '123456')).resolves.toBe(false);
    expect(calls.map((c) => c.op)).toEqual(['delete']);
  });

  it('code 컬럼 값은 변형하지 않는다(어떤 UPDATE도 code를 set하지 않음)', async () => {
    const { service, calls } = setup('123456');
    await service.verifyOtp('a@b.c', '000000');
    await service.verifyOtp('a@b.c', '123456');
    expect(calls.filter((c) => c.op === 'update').every((c) => !('code' in c.set))).toBe(true);
  });
});

describe('EmailService.consumeVerifiedOtp (#171)', () => {
  const capture = () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const qb: any = {
      delete: () => qb,
      from: () => qb,
      where: (c: string, p: Record<string, unknown>) => (calls.push([c, p]), qb),
      andWhere: (c: string, p: Record<string, unknown>) => (calls.push([c, p]), qb),
      execute: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    return { calls, qb, manager: { createQueryBuilder: () => qb } };
  };

  it('code가 있으면 email·is_verified·30분 창·code 조건으로 지운다', async () => {
    const { calls, manager } = capture();
    const repo = { manager: { createQueryBuilder: () => { throw new Error('repo manager 사용 금지'); } } };
    const service = new EmailService({ get: () => 'k' } as unknown as ConfigService, repo as any);
    const before = Date.now();
    await expect(service.consumeVerifiedOtp('a@b.c', '123456', { manager: manager as any })).resolves.toBe(true);
    const params = Object.assign({}, ...calls.map((c) => c[1]));
    expect(params.email).toBe('a@b.c');
    expect(params.verified).toBe(true);
    expect(params.code).toBe('123456');
    const since = (params.since as Date).getTime();
    expect(Math.abs(since - (before - 30 * 60 * 1000))).toBeLessThan(1000);
  });

  it('code가 null이면 code 조건 없이 지운다(compat 폴백), affected 0이면 false', async () => {
    const { calls, qb, manager } = capture();
    qb.execute.mockResolvedValue({ affected: 0 });
    const service = new EmailService({ get: () => 'k' } as unknown as ConfigService, { manager } as any);
    await expect(service.consumeVerifiedOtp('a@b.c', null)).resolves.toBe(false);
    expect(calls.some((c) => 'code' in c[1])).toBe(false);
    expect(calls.some((c) => c[1].verified === true)).toBe(true);
  });
});
