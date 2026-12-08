import { BadRequestException, ConflictException, Logger } from '@nestjs/common';
import { DataSource, EntityManager, Like } from 'typeorm';
import { assertTestMigrationTarget } from '../migration-guard';
import { EmailService, OTP_MAX_FAILED_ATTEMPTS } from '../email/email.service';
import { EmailAuth } from '../email/entities/email-auth.entity';
import { User } from './entities/user.entity';
import { DeletedAccountTrial } from './entities/deleted-account-trial.entity';
import {
  DELETED_ACCOUNT_HASH_KEY_ENV,
  DELETED_ACCOUNT_TRIAL_RETENTION_MS,
  hashEmailForTrial,
  resetDeletedAccountHashWarningForTest,
} from './deleted-account-hash';
import { DeletedAccountTrialCleanupService } from './deleted-account-trial-cleanup.service';
import {
  EMAIL_ALREADY_REGISTERED,
  EMAIL_NOT_VERIFIED,
  UsersService,
} from './users.service';

/**
 * #170·#171 QA 보완: 실제 MySQL(로컬 테스트 DB)에서 가입 동시성·탈퇴 후 재가입·OTP 서버 검증·INSERT 실패 롤백·오답 횟수 제한을 확인한다.
 *
 * - 기본 `npm test`/`npx jest`에서는 건너뛴다. `STRIKE_LOG_MYSQL_INT=1`일 때만 실행한다.
 * - 접속 대상은 127.0.0.1의 `strike_log_test`로 고정(#131 테스트 DB와 같은 계정). `.env`를 읽지 않는다.
 * - 스키마는 테스트 DB에 마이그레이션이 적용돼 있어야 한다(synchronize: false, DDL 실행 없음).
 * - 이 실행이 만든 행만(`int170-<runId>-*@example.test`) 지운다.
 *
 * - #209 탈퇴→재가입 시나리오는 마이그레이션 1808000000000-CreateDeletedAccountTrials가 테스트 DB에 적용돼 있어야 한다.
 *   보관 행은 이 실행이 만든 해시만 지운다(테스트 전용 키 사용).
 *
 * 실행: STRIKE_LOG_MYSQL_INT=1 npx jest --ci src/users/users.service.signup.mysql-int.spec.ts --runInBand
 */
const ENABLED = process.env.STRIKE_LOG_MYSQL_INT === '1';
const d = ENABLED ? describe : describe.skip;

const HOST = '127.0.0.1';
const DATABASE = 'strike_log_test';
const RUN_ID = `${Date.now()}`;
const PREFIX = `int170-${RUN_ID}-`;
const PASSWORD = 'Passw0rd!';

d('UsersService.signup — MySQL 통합 (#170 AC-4·AC-6·AC-7, #171)', () => {
  let ds: DataSource;
  let users: UsersService;
  let seq = 0;

  const newEmail = () => `${PREFIX}${++seq}@example.test`;
  /** #209: 이 실행이 만든 보관 행(afterAll에서 해시로만 지움) */
  const trialHashes = new Set<string>();

  /** verify-otp를 통과한 상태를 만든다(메일 발송 없이 email_auth 행을 직접 넣음). */
  async function seedVerifiedOtp(email: string, code: string) {
    const repo = ds.getRepository(EmailAuth);
    await repo.save(repo.create({ email, code, is_verified: true }));
  }

  async function countUsers(email: string) {
    return ds.getRepository(User).count({ where: { email } });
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
    });
    await ds.initialize();

    const config = { get: () => undefined };
    const emailService = new EmailService(config as any, ds.getRepository(EmailAuth));
    const jwt = { sign: () => 'jwt-token' };
    users = new UsersService(
      ds.getRepository(User),
      {} as any,
      jwt as any,
      emailService,
      ds,
      {} as any,
    );
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  }, 30_000);

  afterAll(async () => {
    if (ds?.isInitialized) {
      for (const h of trialHashes) {
        await ds.getRepository(DeletedAccountTrial).delete({ email_hash: h });
      }
      await ds.getRepository(User).delete({ email: Like(`${PREFIX}%`) });
      await ds.getRepository(EmailAuth).delete({ email: Like(`${PREFIX}%`) });
      await ds.destroy();
    }
    jest.restoreAllMocks();
  });

  it('OTP 없이 API를 직접 호출하면 400 EMAIL_NOT_VERIFIED, 계정은 생기지 않는다', async () => {
    const email = newEmail();
    await expect(users.signup(email, PASSWORD, 'n')).rejects.toMatchObject({
      response: { code: EMAIL_NOT_VERIFIED },
    });
    await expect(users.signup(email, PASSWORD, 'n', {}, '123456')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(await countUsers(email)).toBe(0);
  });

  it('인증되지 않은(is_verified=0) OTP로는 가입할 수 없다', async () => {
    const email = newEmail();
    const repo = ds.getRepository(EmailAuth);
    await repo.save(repo.create({ email, code: '111111', is_verified: false }));
    await expect(users.signup(email, PASSWORD, 'n', {}, '111111')).rejects.toMatchObject({
      response: { code: EMAIL_NOT_VERIFIED },
    });
    expect(await countUsers(email)).toBe(0);
  });

  it('AC-4 동시 2건(인증 기록 2개, 대소문자 다름): 201 1건·409 1건, 행 1개, 실패 쪽 OTP는 롤백으로 남는다', async () => {
    const email = newEmail();
    await seedVerifiedOtp(email, '111111');
    await seedVerifiedOtp(email, '222222');

    const results = await Promise.allSettled([
      users.signup(email, PASSWORD, 'a', {}, '111111'),
      users.signup(email.toUpperCase(), PASSWORD, 'b', {}, '222222'),
    ]);

    const ok = results.filter((r) => r.status === 'fulfilled');
    const fail = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(ok).toHaveLength(1);
    expect(fail).toHaveLength(1);
    expect(fail[0].reason).toBeInstanceOf(ConflictException);
    expect(fail[0].reason.getResponse()).toMatchObject({ code: EMAIL_ALREADY_REGISTERED });
    expect(await countUsers(email)).toBe(1);
  });

  it('AC-4 동시 2건(인증 기록 1개): OTP는 1번만 소비 → 201 1건·400 1건, 행 1개', async () => {
    const email = newEmail();
    await seedVerifiedOtp(email, '333333');

    const results = await Promise.allSettled([
      users.signup(email, PASSWORD, 'a', {}, '333333'),
      users.signup(email, PASSWORD, 'b', {}, '333333'),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const fail = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(fail.reason.getResponse()).toMatchObject({ code: EMAIL_NOT_VERIFIED });
    expect(await countUsers(email)).toBe(1);
    expect(await ds.getRepository(EmailAuth).count({ where: { email } })).toBe(0);
  });

  it('같은 OTP 재사용 불가: 가입 후 같은 code로 다시 요청하면 400', async () => {
    const email = newEmail();
    await seedVerifiedOtp(email, '444444');
    await users.signup(email, PASSWORD, 'a', {}, '444444');
    await expect(users.signup(email, PASSWORD, 'a', {}, '444444')).rejects.toMatchObject({
      response: { code: EMAIL_NOT_VERIFIED },
    });
  });

  it('AC-6 대문자·공백 이메일로 가입하면 소문자로 저장되고 소문자로 로그인된다', async () => {
    const email = newEmail();
    await seedVerifiedOtp(email, '555555');
    await users.signup(`  ${email.toUpperCase()} `, PASSWORD, 'a', {}, '555555');

    const row = await ds.getRepository(User).findOne({ where: { email } });
    expect(row?.email).toBe(email);
    await expect(users.login(email, PASSWORD)).resolves.toHaveProperty('access_token');
  });

  it('AC-7 가입 → 탈퇴 → 같은 이메일 재가입이 된다', async () => {
    const email = newEmail();
    await seedVerifiedOtp(email, '666666');
    const first: any = await users.signup(email, PASSWORD, 'a', {}, '666666');

    await users.deleteMe(first.user.id);
    expect(await countUsers(email)).toBe(0);

    await seedVerifiedOtp(email, '777777');
    const second: any = await users.signup(email, PASSWORD, 'a', {}, '777777');
    expect(second.user.id).not.toBe(first.user.id);
    expect(await countUsers(email)).toBe(1);
  });

  it('구버전 앱(code 없음, compat): verified 기록이 있으면 가입되고 기록은 소비된다', async () => {
    const prev = process.env.SIGNUP_OTP_MODE;
    process.env.SIGNUP_OTP_MODE = 'compat';
    try {
      const email = newEmail();
      await seedVerifiedOtp(email, '888888');
      await users.signup(email, PASSWORD, 'a');
      expect(await countUsers(email)).toBe(1);
      expect(await ds.getRepository(EmailAuth).count({ where: { email } })).toBe(0);
    } finally {
      if (prev === undefined) delete process.env.SIGNUP_OTP_MODE;
      else process.env.SIGNUP_OTP_MODE = prev;
    }
  });
  // ── #171 QA 보완 ──
  it('#171 users INSERT가 실패하면 트랜잭션 롤백으로 OTP가 되살아나 같은 code로 다시 가입된다', async () => {
    const email = newEmail();
    await seedVerifiedOtp(email, '121212');
    const orig = EntityManager.prototype.save;
    const spy = jest
      .spyOn(EntityManager.prototype, 'save')
      .mockImplementationOnce(() => Promise.reject(new Error('INSERT failed (forced)')));
    await expect(users.signup(email, PASSWORD, 'a', {}, '121212')).rejects.toThrow();
    spy.mockRestore();
    expect(EntityManager.prototype.save).toBe(orig);
    expect(await countUsers(email)).toBe(0);
    expect(await ds.getRepository(EmailAuth).count({ where: { email, is_verified: true } })).toBe(1);

    await users.signup(email, PASSWORD, 'a', {}, '121212');
    expect(await countUsers(email)).toBe(1);
  });

  it(`#171 verify-otp 오답 ${OTP_MAX_FAILED_ATTEMPTS}회 뒤에는 정답도 실패(횟수는 DB에, 새 인스턴스에서도 유지)`, async () => {
    const email = newEmail();
    const repo = ds.getRepository(EmailAuth);
    await repo.save(repo.create({ email, code: '343434', is_verified: false }));
    const config = { get: () => undefined };
    const a = new EmailService(config as any, repo);
    const b = new EmailService(config as any, repo); // 재시작·다른 인스턴스 가정
    for (let i = 0; i < OTP_MAX_FAILED_ATTEMPTS - 1; i++) {
      expect(await a.verifyOtp(email, '000000')).toBe(false);
    }
    expect((await repo.findOne({ where: { email } }))?.code).toBe(
      '343434' + '*'.repeat(OTP_MAX_FAILED_ATTEMPTS - 1),
    );
    expect(await b.verifyOtp(email, '000000')).toBe(false);
    expect(await repo.count({ where: { email } })).toBe(0);
    expect(await b.verifyOtp(email, '343434')).toBe(false);
  });

  it(`#171 오답 ${OTP_MAX_FAILED_ATTEMPTS - 1}회 뒤 정답은 성공하고 code는 원래 값으로 돌아온다`, async () => {
    const email = newEmail();
    const repo = ds.getRepository(EmailAuth);
    await repo.save(repo.create({ email, code: '565656', is_verified: false }));
    const svc = new EmailService({ get: () => undefined } as any, repo);
    for (let i = 0; i < OTP_MAX_FAILED_ATTEMPTS - 1; i++) await svc.verifyOtp(email, '000000');
    expect(await svc.verifyOtp(email, '565656')).toBe(true);
    expect(await repo.findOne({ where: { email } })).toMatchObject({ code: '565656', is_verified: true });
  });

  it('#171 동시 오답이 몰려도 횟수가 새지 않는다', async () => {
    const email = newEmail();
    const repo = ds.getRepository(EmailAuth);
    await repo.save(repo.create({ email, code: '787878', is_verified: false }));
    const svc = new EmailService({ get: () => undefined } as any, repo);
    await Promise.all(
      Array.from({ length: OTP_MAX_FAILED_ATTEMPTS + 3 }, () => svc.verifyOtp(email, '000000')),
    );
    expect(await svc.verifyOtp(email, '787878')).toBe(false);
  });

  // ── #209 탈퇴 계정 클럽 체험 기록 (QA 수정 요청 3) ──
  describe('#209 탈퇴→재가입 클럽 체험 승계 (실DB upsert·트랜잭션)', () => {
    const TRIAL_KEY = `int209-test-key-${RUN_ID}`;
    const DAY = 24 * 60 * 60 * 1000;
    let prevKey: string | undefined;

    /** TIMESTAMP는 초 단위라 밀리초를 버린다 */
    const sec = (ms: number) => new Date(Math.floor(ms / 1000) * 1000);
    const trialRepo = () => ds.getRepository(DeletedAccountTrial);

    beforeAll(() => {
      prevKey = process.env[DELETED_ACCOUNT_HASH_KEY_ENV];
      process.env[DELETED_ACCOUNT_HASH_KEY_ENV] = TRIAL_KEY;
      resetDeletedAccountHashWarningForTest();
    });
    afterAll(() => {
      if (prevKey === undefined) delete process.env[DELETED_ACCOUNT_HASH_KEY_ENV];
      else process.env[DELETED_ACCOUNT_HASH_KEY_ENV] = prevKey;
      resetDeletedAccountHashWarningForTest();
    });

    /** 가입 후 체험 시각을 직접 채운 계정을 만든다 */
    async function signupWithTrial(email: string, code: string, expiresMs: number | null) {
      await seedVerifiedOtp(email, code);
      const res: any = await users.signup(email, PASSWORD, 'a', {}, code);
      if (expiresMs !== null) {
        await ds.getRepository(User).update(
          { id: res.user.id },
          {
            club_trial_started_at: sec(expiresMs - 30 * DAY),
            club_trial_expires_at: sec(expiresMs),
          },
        );
      }
      return res.user.id as string;
    }

    it('보관 테이블이 테스트 DB에 있다 (마이그레이션 1808 적용 확인)', async () => {
      const cleanup = new DeletedAccountTrialCleanupService(trialRepo());
      expect(await cleanup.refreshTableReady()).toBe(true);
    });

    it('체험 중 탈퇴 → 4칸 1행 저장, +태그·대문자로 재가입하면 같은 만료일, 행 유지 → 재탈퇴해도 1행', async () => {
      const base = newEmail(); // int170-<run>-N@example.test
      const [local, domain] = base.split('@');
      const alias = `  ${local.toUpperCase()}+club@${domain.toUpperCase()} `;
      const hash = hashEmailForTrial(base, TRIAL_KEY);
      trialHashes.add(hash);
      const expires = Date.now() + 10 * DAY;

      const id1 = await signupWithTrial(base, '209001', expires);
      await users.deleteMe(id1);
      expect(await countUsers(base)).toBe(0);

      const rows = await trialRepo().find({ where: { email_hash: hash } });
      expect(rows).toHaveLength(1);
      expect(Object.keys(rows[0]).sort()).toEqual(
        ['deleted_at', 'email_hash', 'trial_expires_at', 'trial_started_at'].sort(),
      );
      expect(new Date(rows[0].trial_expires_at).getTime()).toBe(sec(expires).getTime());
      expect(JSON.stringify(rows[0])).not.toContain(local);
      const firstDeletedAt = new Date(rows[0].deleted_at).getTime();

      await seedVerifiedOtp(base, '209002');
      const again: any = await users.signup(alias, PASSWORD, 'a', {}, '209002');
      const u = await ds.getRepository(User).findOne({ where: { id: again.user.id } });
      expect(new Date(u!.club_trial_expires_at!).getTime()).toBe(sec(expires).getTime());
      expect(await trialRepo().count({ where: { email_hash: hash } })).toBe(1);

      await new Promise((r) => setTimeout(r, 1100)); // TIMESTAMP 초 단위
      await users.deleteMe(again.user.id);
      const after = await trialRepo().find({ where: { email_hash: hash } });
      expect(after).toHaveLength(1);
      expect(new Date(after[0].deleted_at).getTime()).toBeGreaterThan(firstDeletedAt);
      expect(new Date(after[0].trial_expires_at).getTime()).toBe(sec(expires).getTime());
    }, 30_000);

    it('체험을 시작하지 않은 계정은 탈퇴해도 행이 없다', async () => {
      const email = newEmail();
      const hash = hashEmailForTrial(email, TRIAL_KEY);
      trialHashes.add(hash);
      const id = await signupWithTrial(email, '209003', null);
      await users.deleteMe(id);
      expect(await trialRepo().count({ where: { email_hash: hash } })).toBe(0);
    });

    it('보관 기간이 지난 행은 파기 작업이 지우고, 그 뒤 재가입하면 체험이 NULL', async () => {
      const email = newEmail();
      const hash = hashEmailForTrial(email, TRIAL_KEY);
      trialHashes.add(hash);
      const id = await signupWithTrial(email, '209004', Date.now() - DAY);
      await users.deleteMe(id);
      await trialRepo().update(
        { email_hash: hash },
        { deleted_at: sec(Date.now() - DELETED_ACCOUNT_TRIAL_RETENTION_MS - DAY) },
      );

      const cleanup = new DeletedAccountTrialCleanupService(trialRepo());
      expect(await cleanup.purgeExpired()).toBeGreaterThanOrEqual(1);
      expect(await trialRepo().count({ where: { email_hash: hash } })).toBe(0);

      await seedVerifiedOtp(email, '209005');
      const res: any = await users.signup(email, PASSWORD, 'a', {}, '209005');
      const u = await ds.getRepository(User).findOne({ where: { id: res.user.id } });
      expect(u!.club_trial_started_at).toBeNull();
    }, 30_000);
  });
});
