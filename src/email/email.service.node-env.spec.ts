import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EmailService } from './email.service';
import { OtpDeliveryFailedException } from './otp-delivery.exception';

/**
 * #246 T3~T5: NODE_ENV가 development·test가 아니면(미설정·production·오타값)
 * OTP 원문·이메일 원문이 어떤 콘솔에도 남지 않는다.
 */
describe('EmailService NODE_ENV fail-closed 로그 (#246)', () => {
  const EMAIL = 'bowler@gmail.com';
  const MASKED = 'bo***@gmail.com';
  const savedEnv = process.env.NODE_ENV;
  let log: jest.SpyInstance;
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;
  let loggerError: jest.SpyInstance;
  let loggerWarn: jest.SpyInstance;

  const setEnv = (v: string | undefined) => {
    if (v === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = v;
  };

  beforeEach(() => {
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    loggerError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    loggerWarn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    setEnv(savedEnv);
    jest.restoreAllMocks();
  });

  /** sendOtp용 서비스. save로 저장된 OTP를 꺼낼 수 있게 한다. */
  const makeSendService = (sendResult: unknown) => {
    const stored: { code?: string } = {};
    const repo = {
      findOne: jest.fn().mockResolvedValue(null),
      delete: jest.fn().mockResolvedValue({ affected: 0 }),
      create: jest.fn((v: { code: string }) => v),
      save: jest.fn(async (v: { code: string }) => {
        stored.code = v.code;
        return { ...v, id: 1 };
      }),
    };
    const service = new EmailService(
      { get: () => undefined } as unknown as ConfigService,
      repo as any,
    );
    const send =
      sendResult instanceof Error
        ? jest.fn().mockRejectedValue(sendResult)
        : jest.fn().mockResolvedValue(sendResult);
    (service as any).resend = { emails: { send } };
    // 생성자의 RESEND_API_KEY 경고는 검사 대상이 아니므로 지운다.
    warn.mockClear();
    return { service, stored, send };
  };

  const allConsoleText = () =>
    [
      ...log.mock.calls,
      ...warn.mock.calls,
      ...error.mock.calls,
      ...loggerError.mock.calls,
      ...loggerWarn.mock.calls,
    ]
      .map((args) =>
        args.map((a: unknown) => (a instanceof Error ? a.message : String(a))).join(' '),
      )
      .join('\n');

  const cases: Array<[string, string | undefined, boolean]> = [
    ['미설정', undefined, false],
    ['production', 'production', false],
    ['development', 'development', true],
    ['test', 'test', true],
    ['오타값 staging', 'staging', false],
  ];

  it.each(cases)(
    'T3 NODE_ENV=%s: 발송 성공 시 OTP 콘솔 출력은 dev·test에서만',
    async (_n, env, devLike) => {
      setEnv(env);
      const { service, stored, send } = makeSendService({ error: null });
      await expect(service.sendOtp(EMAIL, 'signup')).resolves.toEqual({ delivery: 'sent' });
      expect(send).toHaveBeenCalledTimes(1);
      expect(stored.code).toMatch(/^\d{6}$/);
      const text = allConsoleText();
      if (devLike) {
        expect(text).toContain(`[Email Auth OTP/signup] To: ${EMAIL}, Code: ${stored.code}`);
      } else {
        expect(text).not.toContain(stored.code!);
        expect(text).not.toContain(EMAIL);
        expect(text).not.toContain('[Email Auth OTP');
      }
    },
  );

  it.each([
    ['미설정', undefined],
    ['production', 'production'],
    ['오타값 staging', 'staging'],
  ])(
    'T4 NODE_ENV=%s + Resend 오류: 503(#247), 로그 1줄(마스킹·오류 이름만), OTP·원문·error.message 없음',
    async (_n, env) => {
      setEnv(env);
      const { service, stored } = makeSendService({
        error: {
          name: 'validation_error',
          statusCode: 403,
          message: `domain not verified ${EMAIL}`,
        },
      });
      await expect(service.sendOtp(EMAIL, 'reset')).rejects.toBeInstanceOf(
        OtpDeliveryFailedException,
      );
      expect(loggerError).toHaveBeenCalledTimes(1);
      expect(String(loggerError.mock.calls[0][0])).toBe(
        `[Email] OTP 발송 실패 purpose=reset to=${MASKED} kind=error resend=validation_error/403`,
      );
      const text = allConsoleText();
      expect(text).not.toContain(stored.code!);
      expect(text).not.toContain(EMAIL);
      expect(text).not.toContain('domain not verified');
      expect(text).not.toContain('콘솔에서 확인');
    },
  );

  it('T4 development + Resend 오류: 기존 안내 문구 유지, 반환 true', async () => {
    setEnv('development');
    const { service } = makeSendService({ error: { message: 'domain not verified' } });
    await expect(service.sendOtp(EMAIL, 'signup')).resolves.toEqual({ delivery: 'dev_fallback' });
    expect(warn.mock.calls.map((c) => String(c[0]))).toContain(
      '[Email Warning] Resend 이메일 발송 제한. OTP 코드는 콘솔에서 확인하세요. (domain not verified)',
    );
  });

  it('B6 미설정 + 발송 예외: 503(#247), 예외 이름만 로그, OTP·메시지 원문 없음', async () => {
    setEnv(undefined);
    const { service, stored } = makeSendService(new Error('network down'));
    await expect(service.sendOtp(EMAIL, 'signup')).rejects.toBeInstanceOf(
      OtpDeliveryFailedException,
    );
    expect(loggerError.mock.calls.map((c) => String(c[0]))).toEqual([
      `[Email] OTP 발송 실패 purpose=signup to=${MASKED} kind=exception resend=Error`,
    ]);
    expect(allConsoleText()).not.toContain('network down');
    const text = allConsoleText();
    expect(text).not.toContain(stored.code!);
    expect(text).not.toContain('콘솔에서 확인');
  });

  it('B6 development + 발송 예외: "콘솔에서 확인" 안내 유지', async () => {
    setEnv('development');
    const { service } = makeSendService(new Error('network down'));
    await service.sendOtp(EMAIL, 'signup');
    expect(warn.mock.calls.map((c) => String(c[0]))).toContain(
      '[Email Warning] 이메일 발송 중 예외 발생. OTP 코드는 콘솔에서 확인하세요. (network down)',
    );
  });

  /** verifyOtp용 서비스. record=null이면 "내역 없음" 경로. */
  const makeVerifyService = (record: unknown) => {
    const qb: any = {
      update: () => qb,
      delete: () => qb,
      set: () => qb,
      from: () => qb,
      where: () => qb,
      andWhere: () => qb,
      execute: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    const repo = {
      findOne: jest.fn().mockResolvedValue(record),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
      manager: { createQueryBuilder: () => qb },
    };
    return new EmailService({ get: () => 'k' } as unknown as ConfigService, repo as any);
  };
  const record = (createdAt: Date) => ({
    id: 7,
    email: EMAIL,
    code: '123456',
    is_verified: false,
    created_at: createdAt,
  });

  it.each([
    ['미설정', undefined, MASKED],
    ['development', 'development', EMAIL],
  ])('T5 NODE_ENV=%s: verifyOtp 실패·만료·성공 로그 이메일 표기', async (_n, env, shown) => {
    setEnv(env);
    await makeVerifyService(null).verifyOtp(EMAIL, '123456');
    await makeVerifyService(record(new Date(Date.now() - 10 * 60 * 1000))).verifyOtp(
      EMAIL,
      '123456',
    );
    await makeVerifyService(record(new Date())).verifyOtp(EMAIL, '123456');
    const lines = [...warn.mock.calls, ...log.mock.calls].map((c) => String(c[0]));
    expect(lines.some((l) => l.includes(`(${shown}) 인증 요청 내역이 없거나`))).toBe(true);
    expect(lines.some((l) => l.includes(`(${shown}) 인증 시간이 만료되었습니다`))).toBe(true);
    expect(lines.some((l) => l.includes(`(${shown}) 이메일 인증이 완료되었습니다`))).toBe(true);
    if (shown === MASKED) expect(allConsoleText()).not.toContain(EMAIL);
  });

  it.each([
    ['미설정', undefined, false],
    ['production', 'production', false],
    ['development', 'development', true],
  ])('B8 NODE_ENV=%s: 오답 로그(이메일 원문)는 dev·test에서만', async (_n, env, devLike) => {
    setEnv(env);
    await makeVerifyService(record(new Date())).verifyOtp(EMAIL, '000000');
    const hasWrong = warn.mock.calls.some((c) =>
      String(c[0]).includes('인증번호가 일치하지 않습니다'),
    );
    expect(hasWrong).toBe(devLike);
    if (!devLike) expect(allConsoleText()).not.toContain(EMAIL);
  });
});
