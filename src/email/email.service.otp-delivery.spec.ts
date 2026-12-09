import { ArgumentsHost, HttpException, InternalServerErrorException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FindOperator } from 'typeorm';
import { EmailService, OTP_FAILURE_NOTIFY_DEDUP_MS, OTP_SEND_TIMEOUT_MS } from './email.service';
import { EmailController } from './email.controller';
import {
  OTP_DELIVERY_DELAYED_MESSAGE,
  OTP_DELIVERY_FAILED_CODE,
  OTP_DELIVERY_FAILED_MESSAGE,
  OtpDeliveryFailedException,
} from './otp-delivery.exception';
import { AllExceptionsFilter } from '../common/all-exceptions.filter';
import { DiscordNotifierService } from '../common/discord-notifier.service';

/**
 * #247 OTP 메일 발송 실패 응답 재설계 (spec §5 T1~T11).
 * Resend는 실제로 호출하지 않는다(send를 jest.fn으로 바꾼다).
 */
const EMAIL = 'bowler@gmail.com';
const MASKED = 'bo***@gmail.com';

type Row = { id: number; email: string; code: string; is_verified: boolean; created_at: Date };

/** EmailService가 sendOtp에서 쓰는 메서드만 흉내 내는 메모리 저장소. */
function makeRepo(initial: Row[] = []) {
  const rows: Row[] = [...initial];
  let seq = rows.reduce((m, r) => Math.max(m, r.id), 0);
  const match = (row: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) =>
      v instanceof FindOperator && v.type === 'not'
        ? (row as any)[k] !== v.value
        : (row as any)[k] === v,
    );
  const repo = {
    rows,
    findOne: jest.fn(async ({ where }: { where: Record<string, unknown> }) => {
      const hit = rows.filter((r) => match(r, where)).sort((a, b) => b.id - a.id);
      return hit[0] ?? null;
    }),
    create: jest.fn((v: Partial<Row>) => ({ ...v })),
    save: jest.fn(async (v: Partial<Row>) => {
      const row = { id: ++seq, is_verified: false, created_at: new Date(), ...v } as Row;
      rows.push(row);
      return row;
    }),
    delete: jest.fn(async (crit: number | Record<string, unknown>) => {
      const before = rows.length;
      const keep = rows.filter((r) => (typeof crit === 'number' ? r.id !== crit : !match(r, crit)));
      rows.splice(0, rows.length, ...keep);
      return { affected: before - rows.length };
    }),
  };
  return repo;
}

function makeService(opts: { initial?: Row[]; send?: jest.Mock } = {}) {
  const repo = makeRepo(opts.initial);
  const discord = { notifyError: jest.fn().mockResolvedValue(undefined) };
  const service = new EmailService(
    { get: () => undefined } as unknown as ConfigService,
    repo as any,
    discord as unknown as DiscordNotifierService,
  );
  const send = opts.send ?? jest.fn().mockResolvedValue({ data: { id: 'x' }, error: null });
  (service as any).resend = { emails: { send } };
  return { service, repo, discord, send };
}

const oldRow = (id = 1): Row => ({
  id,
  email: EMAIL,
  code: '111111',
  is_verified: false,
  created_at: new Date(Date.now() - 2 * 60_000), // 쿨다운(60초) 지난 직전 코드
});

describe('EmailService.sendOtp 발송 실패 처리 (#247)', () => {
  const savedEnv = process.env.NODE_ENV;
  let spies: jest.SpyInstance[];

  const setEnv = (v: string | undefined) => {
    if (v === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = v;
  };
  const allLogText = () =>
    spies
      .flatMap((s) => s.mock.calls)
      .map((args) =>
        args.map((a: unknown) => (a instanceof Error ? a.message : String(a))).join(' '),
      )
      .join('\n');

  beforeEach(() => {
    spies = [
      jest.spyOn(console, 'log').mockImplementation(() => undefined),
      jest.spyOn(console, 'warn').mockImplementation(() => undefined),
      jest.spyOn(console, 'error').mockImplementation(() => undefined),
      jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined),
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined),
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined),
    ];
  });

  afterEach(() => {
    setEnv(savedEnv);
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it.each([
    ['미설정', undefined],
    ['production', 'production'],
  ])(
    'T1 운영 취급(%s) + 성공: sent, 이전 미인증 행만 삭제, 새 행 유지, Discord 0회',
    async (_n, env) => {
      setEnv(env);
      const { service, repo, discord } = makeService({ initial: [oldRow()] });
      await expect(service.sendOtp(EMAIL, 'signup')).resolves.toEqual({ delivery: 'sent' });
      expect(repo.rows.map((r) => r.id)).toEqual([2]);
      const crit = repo.delete.mock.calls[0][0] as Record<string, unknown>;
      expect(crit).toMatchObject({ email: EMAIL, is_verified: false });
      expect((crit.id as FindOperator<number>).type).toBe('not');
      expect((crit.id as FindOperator<number>).value).toBe(2);
      expect(discord.notifyError).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      'T2 {error}',
      () =>
        jest.fn().mockResolvedValue({
          data: null,
          error: {
            name: 'rate_limit_exceeded',
            statusCode: 429,
            message: `Too many requests for ${EMAIL}`,
          },
        }),
      'error',
      'rate_limit_exceeded/429',
    ],
    [
      'T3 예외',
      () => jest.fn().mockRejectedValue(new TypeError(`fetch failed ${EMAIL}`)),
      'exception',
      'TypeError',
    ],
  ])(
    '%s(운영 취급): 503, 새 행만 삭제(이전 코드 유지), Discord 1회(마스킹), OTP·원문 0건',
    async (_n, mkSend, kind, resend) => {
      setEnv('production');
      const { service, repo, discord } = makeService({ initial: [oldRow()], send: mkSend() });
      let code = '';
      repo.save.mockImplementationOnce(async (v: Partial<Row>) => {
        code = v.code!;
        const row = { id: 2, is_verified: false, created_at: new Date(), ...v } as Row;
        repo.rows.push(row);
        return row;
      });

      const err = await service.sendOtp(EMAIL, 'signup').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(OtpDeliveryFailedException);
      const ex = err as HttpException;
      expect(ex.getStatus()).toBe(503);
      expect(ex.getResponse()).toEqual({
        statusCode: 503,
        error: 'Service Unavailable',
        code: OTP_DELIVERY_FAILED_CODE,
        message: OTP_DELIVERY_FAILED_MESSAGE,
      });

      // 새 행(id=2)만 id로 지웠고 이전 미인증 행(id=1)은 남는다.
      expect(repo.delete.mock.calls).toEqual([[2]]);
      expect(repo.rows.map((r) => r.id)).toEqual([1]);

      expect(discord.notifyError).toHaveBeenCalledTimes(1);
      const arg = discord.notifyError.mock.calls[0][0];
      expect(arg).toMatchObject({
        source: 'email',
        title: '📧 OTP 메일 발송 실패',
        message: `purpose=signup · kind=${kind} · resend=${resend}`,
        extra: { to: MASKED, env: 'production' },
        dedupWindowMs: OTP_FAILURE_NOTIFY_DEDUP_MS,
      });
      expect(arg.stack).toBeUndefined();
      const dump =
        JSON.stringify(arg) + '\n' + allLogText() + '\n' + JSON.stringify(ex.getResponse());
      expect(dump).not.toContain(code);
      expect(dump).not.toContain(EMAIL);
      expect(dump).not.toContain('Too many requests');
      expect(dump).not.toContain('fetch failed');
    },
  );

  it.each([
    [
      'development',
      'development',
      { error: { name: 'validation_error', statusCode: 403, message: 'x' } },
    ],
    ['test', 'test', new Error('network down')],
  ])(
    'T4 %s + 실패: dev_fallback, 행 삭제 0회, Discord 0회, 콘솔 OTP 유지',
    async (_n, env, result) => {
      setEnv(env);
      const send =
        result instanceof Error
          ? jest.fn().mockRejectedValue(result)
          : jest.fn().mockResolvedValue(result);
      const { service, repo, discord } = makeService({ initial: [oldRow()], send });
      await expect(service.sendOtp(EMAIL, 'signup')).resolves.toEqual({ delivery: 'dev_fallback' });
      expect(repo.delete).not.toHaveBeenCalled();
      expect(discord.notifyError).not.toHaveBeenCalled();
      expect(allLogText()).toContain(
        `[Email Auth OTP/signup] To: ${EMAIL}, Code: ${repo.rows[1].code}`,
      );
    },
  );

  describe('T5 8초 초과', () => {
    const deferredSend = () => {
      let resolve!: (v: unknown) => void;
      let reject!: (e: unknown) => void;
      const p = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { send: jest.fn(() => p), resolve, reject };
    };
    const flush = async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };

    const startDelayed = async (d: ReturnType<typeof deferredSend>) => {
      jest.useFakeTimers();
      setEnv('production');
      const ctx = makeService({ initial: [oldRow()], send: d.send });
      const pending = ctx.service.sendOtp(EMAIL, 'reset');
      await flush();
      jest.advanceTimersByTime(OTP_SEND_TIMEOUT_MS);
      await expect(pending).resolves.toEqual({ delivery: 'delayed' });
      expect(ctx.repo.delete).not.toHaveBeenCalled();
      expect(ctx.repo.rows).toHaveLength(2);
      return ctx;
    };

    it('늦게 {error}로 끝나면 새 행 id 삭제 + Discord late_failure 1회', async () => {
      const d = deferredSend();
      const { repo, discord } = await startDelayed(d);
      d.resolve({
        data: null,
        error: { name: 'application_error', statusCode: 500, message: 'boom' },
      });
      await flush();
      expect(repo.delete.mock.calls).toEqual([[2]]);
      expect(repo.rows.map((r) => r.id)).toEqual([1]);
      expect(discord.notifyError).toHaveBeenCalledTimes(1);
      expect(discord.notifyError.mock.calls[0][0].message).toBe(
        'purpose=reset · kind=late_failure · resend=application_error/500',
      );
    });

    it('늦게 성공하면 새 행은 남기고 이전 미인증 행만 정리', async () => {
      const d = deferredSend();
      const { repo, discord } = await startDelayed(d);
      d.resolve({ data: { id: 'x' }, error: null });
      await flush();
      expect(repo.rows.map((r) => r.id)).toEqual([2]);
      expect(discord.notifyError).not.toHaveBeenCalled();
    });

    it('늦은 예외 + 후처리 DB 오류도 unhandled rejection 없이 로그만 남긴다', async () => {
      const d = deferredSend();
      const { repo, discord } = await startDelayed(d);
      repo.delete.mockRejectedValueOnce(new Error('db down'));
      d.reject(new Error('socket hang up'));
      await flush();
      expect(discord.notifyError).toHaveBeenCalledTimes(1);
      expect(allLogText()).toContain('발송 실패 OTP 행 삭제 실패 id=2');
    });
  });

  it('T6 실패 직후 같은 이메일로 재요청하면 쿨다운(429)이 아니라 다시 발송을 시도한다', async () => {
    setEnv('production');
    const send = jest
      .fn()
      .mockResolvedValueOnce({
        data: null,
        error: { name: 'application_error', statusCode: 500, message: 'x' },
      })
      .mockResolvedValueOnce({ data: { id: 'ok' }, error: null });
    const { service, repo } = makeService({ initial: [oldRow()], send });
    await expect(service.sendOtp(EMAIL, 'signup')).rejects.toBeInstanceOf(
      OtpDeliveryFailedException,
    );
    await expect(service.sendOtp(EMAIL, 'signup')).resolves.toEqual({ delivery: 'sent' });
    expect(send).toHaveBeenCalledTimes(2);
    expect(repo.rows).toHaveLength(1);
    expect(repo.rows[0].id).toBe(3);
  });

  it('T7 save가 실패하면(DB 예외) 그대로 throw, Resend 호출 0회', async () => {
    setEnv('production');
    const { service, repo, send } = makeService();
    repo.save.mockRejectedValueOnce(new Error('ER_CON_COUNT_ERROR'));
    const err = await service.sendOtp(EMAIL, 'signup').catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(OtpDeliveryFailedException);
    expect((err as Error).message).toBe('ER_CON_COUNT_ERROR');
    expect(send).not.toHaveBeenCalled();
  });

  it('T8 signup과 reset의 실패 응답 본문이 완전히 같다(계정 존재 노출 없음)', async () => {
    setEnv('production');
    const failing = () =>
      jest
        .fn()
        .mockResolvedValue({ data: null, error: { name: 'x', statusCode: 500, message: 'x' } });
    const a = await makeService({ send: failing() })
      .service.sendOtp(EMAIL, 'signup')
      .catch((e) => e);
    const b = await makeService({ send: failing() })
      .service.sendOtp(EMAIL, 'reset')
      .catch((e) => e);
    expect((a as HttpException).getStatus()).toBe((b as HttpException).getStatus());
    expect((a as HttpException).getResponse()).toEqual((b as HttpException).getResponse());
  });
});

describe('EmailController.sendOtp 응답 (#247 T9)', () => {
  const make = (impl: () => Promise<unknown>) => {
    const svc = { sendOtp: jest.fn(impl) };
    return { ctrl: new EmailController(svc as any), svc };
  };

  it.each(['sent', 'dev_fallback'])('%s → 기존 성공 본문', async (delivery) => {
    const { ctrl } = make(async () => ({ delivery }));
    await expect(ctrl.sendOtp({ email: ' Bowler@Gmail.com ' })).resolves.toEqual({
      success: true,
      message: '인증번호가 발송되었습니다.',
    });
  });

  it('delayed → delivery·지연 문구', async () => {
    const { ctrl } = make(async () => ({ delivery: 'delayed' }));
    await expect(ctrl.sendOtp({ email: EMAIL, purpose: 'reset' })).resolves.toEqual({
      success: true,
      delivery: 'delayed',
      message: OTP_DELIVERY_DELAYED_MESSAGE,
    });
  });

  it('서비스 예외는 그대로 전파된다', async () => {
    const { ctrl } = make(async () => {
      throw new OtpDeliveryFailedException();
    });
    await expect(ctrl.sendOtp({ email: EMAIL })).rejects.toBeInstanceOf(OtpDeliveryFailedException);
  });
});

describe('AllExceptionsFilter alreadyNotified (#247 T10)', () => {
  const run = (exception: unknown) => {
    const discord = { notifyError: jest.fn().mockResolvedValue(undefined) };
    const filter = new AllExceptionsFilter(discord as unknown as DiscordNotifierService);
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const host = {
      switchToHttp: () => ({
        getResponse: () => res,
        getRequest: () => ({ method: 'POST', url: '/email/send-otp' }),
      }),
    } as unknown as ArgumentsHost;
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    filter.catch(exception, host);
    return { discord, res };
  };
  afterEach(() => jest.restoreAllMocks());

  it('OtpDeliveryFailedException: Discord 0회, 503 본문 그대로', () => {
    const { discord, res } = run(new OtpDeliveryFailedException());
    expect(discord.notifyError).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith({
      statusCode: 503,
      error: 'Service Unavailable',
      code: OTP_DELIVERY_FAILED_CODE,
      message: OTP_DELIVERY_FAILED_MESSAGE,
    });
  });

  it('일반 5xx는 기존처럼 1회 알림', () => {
    const { discord } = run(new InternalServerErrorException('boom'));
    expect(discord.notifyError).toHaveBeenCalledTimes(1);
  });
});

describe('DiscordNotifierService.notifyError dedupWindowMs (#247 T11)', () => {
  const KEY = 'DISCORD_ERROR_WEBHOOK_URL';
  const saved = process.env[KEY];
  let fetchMock: jest.Mock;

  beforeEach(() => {
    process.env[KEY] = 'https://discord.test/error';
    fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 204, statusText: '' });
    global.fetch = fetchMock as unknown as typeof fetch;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env[KEY];
    else process.env[KEY] = saved;
    jest.restoreAllMocks();
  });

  const opts = (extra: Record<string, unknown> = {}) => ({
    source: 'email',
    title: '📧 OTP 메일 발송 실패',
    message: 'purpose=signup · kind=error · resend=x/500',
    ...extra,
  });

  it('10분 창: 10분 안 2번째는 생략, 10분 1초 뒤에는 다시 보낸다', async () => {
    const now = jest.spyOn(Date, 'now');
    const svc = new DiscordNotifierService();
    now.mockReturnValue(1_000_000);
    await svc.notifyError(opts({ dedupWindowMs: 10 * 60_000, extra: { to: 'a***@x.com' } }));
    now.mockReturnValue(1_000_000 + 9 * 60_000);
    await svc.notifyError(opts({ dedupWindowMs: 10 * 60_000, extra: { to: 'b***@y.com' } }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    now.mockReturnValue(1_000_000 + 10 * 60_000 + 1_000);
    await svc.notifyError(opts({ dedupWindowMs: 10 * 60_000 }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('값이 없으면 기존 60초 창', async () => {
    const now = jest.spyOn(Date, 'now');
    const svc = new DiscordNotifierService();
    now.mockReturnValue(5_000_000);
    await svc.notifyError(opts());
    now.mockReturnValue(5_000_000 + 61_000);
    await svc.notifyError(opts());
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('웹훅 실패해도 throw 하지 않는다', async () => {
    fetchMock.mockRejectedValue(new Error('network'));
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await expect(new DiscordNotifierService().notifyError(opts())).resolves.toBeUndefined();
  });
});
