import { HttpException, HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { randomInt } from 'crypto';
import { EntityManager, LessThan, Not, Repository } from 'typeorm';
import { Resend } from 'resend';
import { EmailAuth } from './entities/email-auth.entity';
import { emailForLog, isDevLike, runtimeEnvLabel } from '../common/runtime-env';
import { maskEmail } from '../common/mask-email';
import { DiscordNotifierService } from '../common/discord-notifier.service';
import { OtpDeliveryFailedException } from './otp-delivery.exception';

export type OtpPurpose = 'signup' | 'reset';

/**
 * sendOtp 결과 (#247).
 * - sent: Resend가 접수함
 * - delayed: 서버 시간 제한(OTP_SEND_TIMEOUT_MS) 초과. 행은 남기고 지연 응답
 * - dev_fallback: development·test에서 발송 실패. 콘솔 OTP로 진행(기존 동작)
 * 운영 취급 환경의 발송 실패는 반환하지 않고 OtpDeliveryFailedException(503)을 던진다.
 */
export interface SendOtpResult {
  delivery: 'sent' | 'delayed' | 'dev_fallback';
}

type DeliveryOutcome =
  | { kind: 'ok' }
  | { kind: 'error'; name: string; statusCode: number | null; message: string }
  | { kind: 'exception'; name: string; message: string }
  | { kind: 'timeout' };

/** Resend 응답을 기다리는 최대 시간(ms). 앱 Dio receiveTimeout(10초)보다 짧아야 한다 (#247 D6). */
export const OTP_SEND_TIMEOUT_MS = 8_000;

/** 같은 purpose·kind·오류 이름의 발송 실패 Discord 알림 묶음 간격(ms) (#247 D9). */
export const OTP_FAILURE_NOTIFY_DEDUP_MS = 10 * 60_000;

/** 로그용 오류 이름. 메시지 원문은 쓰지 않는다. */
function errorName(e: unknown): string {
  if (e instanceof Error) return e.name || e.constructor?.name || 'Error';
  return typeof e;
}

/** 같은 이메일로 OTP를 재발송할 수 있기까지의 최소 간격(ms). IP 우회 공격에도 한 메일함 폭탄을 차단. */
const OTP_RESEND_COOLDOWN_MS = 60_000;

/**
 * 인증 기록 보관 기간(ms). 이 시간이 지난 email_auth 행은 인증 여부와 관계없이 삭제한다.
 * OTP 유효기간(5분)·재발송 쿨다운(60초)보다 충분히 길어야 한다.
 * 개인정보처리방침은 "인증 기록은 생성 후 24시간 이내 삭제"라고 고지한다.
 * (보관 1시간 + 매시간 cron = 최대 약 2시간) 이 값을 늘리면 방침도 함께 갱신할 것.
 */
export const EMAIL_AUTH_RETENTION_MS = 60 * 60 * 1000;

/** verify-otp에서 코드를 입력할 수 있는 시간(ms). 생성 시각 기준. */
export const OTP_VERIFY_WINDOW_MS = 5 * 60 * 1000;

/**
 * 인증을 마친(is_verified) 기록으로 가입·비밀번호 재설정을 할 수 있는 시간(ms). 생성 시각 기준. (#171)
 * 인증 뒤 비밀번호·닉네임을 입력하는 동안 5분이 지나 실패하지 않도록 30분으로 둔다.
 * 보관 기간(EMAIL_AUTH_RETENTION_MS)보다 짧아야 한다.
 */
export const OTP_CONSUME_WINDOW_MS = 30 * 60 * 1000;

/**
 * 코드 하나에 허용하는 오답 횟수. 이 횟수에 닿으면 그 인증 기록을 지워 새 코드를 받게 한다. (#171)
 * IP를 바꿔 가며 verify-otp를 두드리는 6자리 추측을 막는다.
 */
export const OTP_MAX_FAILED_ATTEMPTS = 5;

/**
 * 오답 1회마다 email_auth.code 끝에 붙이는 표시 문자 (#171 QA 보완).
 *
 * 오답 횟수를 서버 메모리가 아니라 DB 행에 남겨, 서버 재시작·다중 인스턴스에서도 제한이 유지되게 한다.
 * 전용 컬럼(failed_attempts)을 추가하는 마이그레이션은 대표 확인 대기라, 그 전까지 기존 code 컬럼을 쓴다.
 *  - 미인증 행: code = "<6자리>" + "*" × 오답 횟수. 발송 코드는 숫자뿐이라 '*'와 겹치지 않는다.
 *  - 인증 성공 시 표시를 지우고 원래 6자리로 되돌린다 → verified 행의 code는 항상 원래 코드
 *    (consumeVerifiedOtp의 code 비교는 그대로 동작).
 *  - 증가·판정은 모두 조건부 UPDATE/DELETE 한 문장이라 동시 요청에도 횟수가 새지 않는다.
 * 마이그레이션이 승인되면 failed_attempts 컬럼으로 옮긴다(보고서 초안).
 */
export const OTP_FAILED_MARK = '*';

/** 저장된 code에서 원래 코드와 오답 횟수를 꺼낸다. */
export function parseStoredOtp(stored: string): { base: string; failed: number } {
  let end = stored.length;
  while (end > 0 && stored[end - 1] === OTP_FAILED_MARK) end--;
  return { base: stored.slice(0, end), failed: stored.length - end };
}

/** 오답이 한도에 닿은 code를 찾는 LIKE 패턴 ('%*****'). '*'는 LIKE 특수문자가 아니다. */
const EXHAUSTED_LIKE = `%${OTP_FAILED_MARK.repeat(OTP_MAX_FAILED_ATTEMPTS)}`;

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private resend: Resend;

  constructor(
    private configService: ConfigService,
    @InjectRepository(EmailAuth)
    private readonly emailAuthRepository: Repository<EmailAuth>,
    // @Global DiscordNotifierModule에서 주입. 단위 테스트·다른 모듈 조립에서는 없어도 된다.
    @Optional() private readonly discord?: DiscordNotifierService,
  ) {
    const apiKey = this.configService.get<string>('RESEND_API_KEY');
    if (!apiKey) {
      console.warn('RESEND_API_KEY is not defined in .env');
    }
    this.resend = new Resend(apiKey || 'your_resend_api_key');
  }

  async sendOtp(email: string, purpose: OtpPurpose = 'signup'): Promise<SendOtpResult> {
    // 이메일별 재발송 쿨다운: 같은 주소로 가장 최근 발송 후 60초가 안 지났으면 거부.
    // (IP 기반 throttler를 우회해도 특정 메일함으로의 OTP 폭탄을 막는다.)
    const lastSent = await this.emailAuthRepository.findOne({
      where: { email },
      order: { created_at: 'DESC' },
    });
    if (lastSent) {
      const elapsed = Date.now() - new Date(lastSent.created_at).getTime();
      if (elapsed < OTP_RESEND_COOLDOWN_MS) {
        const wait = Math.ceil((OTP_RESEND_COOLDOWN_MS - elapsed) / 1000);
        throw new HttpException(
          `인증번호는 ${wait}초 후에 다시 요청할 수 있습니다.`,
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    }

    const otpCode = randomInt(100000, 1000000).toString();

    // (#247 D4) 새 행을 먼저 저장한다. 이전 미인증 행은 발송이 성공한 뒤에만 지운다.
    // 발송에 실패하면 새 행만 지우므로 직전에 받은 코드는 계속 쓸 수 있다.
    // 발송 중 두 행이 함께 있어도 verifyOtp는 최신 미인증 행(새 코드)을 고른다.
    // DB 예외는 감싸지 않는다(D7): 성공으로 삼키지 않고 필터가 500으로 처리한다.
    const saved = await this.emailAuthRepository.save(
      this.emailAuthRepository.create({ email, code: otpCode }),
    );
    const newId = saved.id;

    // 개발/테스트 편의를 위해 발급된 OTP를 콘솔에 출력합니다.
    // NODE_ENV가 development·test일 때만 (fail-closed, #246). 미설정·오타값이면 운영처럼 출력하지 않는다.
    if (isDevLike()) {
      console.log(`[Email Auth OTP/${purpose}] To: ${email}, Code: ${otpCode}`);
    }

    const pending = this.deliverOtp(email, purpose, otpCode);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<DeliveryOutcome>((resolve) => {
      timer = setTimeout(() => resolve({ kind: 'timeout' }), OTP_SEND_TIMEOUT_MS);
    });
    const outcome = await Promise.race([pending, timeout]);
    if (timer) clearTimeout(timer);

    if (outcome.kind === 'ok') {
      await this.deleteOtherUnverified(email, newId);
      return { delivery: 'sent' };
    }

    if (outcome.kind === 'timeout') {
      // (#247 D6) 늦게라도 메일이 도착하면 입력한 코드가 맞아야 하므로 행을 남기고 지연 응답을 보낸다.
      this.logger.warn(
        `[Email] OTP 발송 지연 purpose=${purpose} to=${emailForLog(email)} kind=timeout limit=${OTP_SEND_TIMEOUT_MS}ms`,
      );
      void pending
        .then((late) => this.handleLateOutcome(email, purpose, newId, late))
        .catch((e: unknown) => {
          this.logger.error(`[Email] OTP 지연 발송 후처리 실패 (${errorName(e)})`);
        });
      return { delivery: 'delayed' };
    }

    if (isDevLike()) {
      // 개발/테스트: 지금처럼 성공으로 진행한다. 콘솔 OTP로 가입을 시험할 수 있게 행도 남긴다(#246 B5·B6).
      if (outcome.kind === 'error') {
        console.warn(
          `[Email Warning] Resend 이메일 발송 제한. OTP 코드는 콘솔에서 확인하세요. (${outcome.message})`,
        );
      } else {
        console.warn(
          `[Email Warning] 이메일 발송 중 예외 발생. OTP 코드는 콘솔에서 확인하세요. (${outcome.message})`,
        );
      }
      return { delivery: 'dev_fallback' };
    }

    // 운영 취급: 새 행만 지우고(쿨다운 해제·이전 코드 유지) 알린 뒤 503.
    await this.discardNewOtp(newId);
    this.reportDeliveryFailure(email, purpose, outcome.kind, outcome);
    throw new OtpDeliveryFailedException();
  }

  /**
   * Resend 호출만 감싼다. 결과를 ok / error / exception 으로 정규화하고 절대 reject하지 않는다.
   * (동기 throw도 exception으로 받는다.)
   */
  private deliverOtp(
    email: string,
    purpose: OtpPurpose,
    otpCode: string,
  ): Promise<DeliveryOutcome> {
    const fromAddress =
      this.configService.get<string>('RESEND_FROM_ADDRESS') ?? 'Strike Log <noreply@strikelog.xyz>';

    const isReset = purpose === 'reset';
    const subject = isReset
      ? '[STRIKE LOG] 비밀번호 재설정 인증번호'
      : '[STRIKE LOG] 회원가입 인증번호';
    const purposeLine = isReset
      ? '비밀번호 재설정을 위한 인증번호는'
      : '회원가입을 위한 인증번호는';

    return Promise.resolve()
      .then(() =>
        this.resend.emails.send({
          from: fromAddress,
          to: email,
          subject,
          html: `<div style="font-family: sans-serif; padding: 20px;">
                <h2 style="color: #1A5CFF;">STRIKE LOG</h2>
                <p>안녕하세요!</p>
                <p>${purposeLine} <strong>${otpCode}</strong> 입니다.</p>
                <p>인증번호는 5분간 유효합니다. 앱에서 입력해주세요.</p>
               </div>`,
        }),
      )
      .then(
        (res): DeliveryOutcome => {
          const error = res?.error;
          if (!error) return { kind: 'ok' };
          return {
            kind: 'error',
            name: String(error.name ?? 'unknown'),
            statusCode: error.statusCode ?? null,
            message: String(error.message ?? ''),
          };
        },
        (e: unknown): DeliveryOutcome => ({
          kind: 'exception',
          name: errorName(e),
          message: e instanceof Error ? e.message : String(e),
        }),
      );
  }

  /** 시간 제한을 넘긴 발송이 나중에 끝났을 때의 후처리 (#247 D6). 예외를 밖으로 던지지 않는다. */
  private async handleLateOutcome(
    email: string,
    purpose: OtpPurpose,
    newId: number,
    late: DeliveryOutcome,
  ): Promise<void> {
    if (late.kind === 'ok') {
      try {
        await this.deleteOtherUnverified(email, newId);
      } catch (e) {
        this.logger.error(`[Email] 이전 미인증 OTP 정리 실패 (${errorName(e)})`);
      }
      return;
    }
    if (late.kind === 'timeout') return;
    if (isDevLike()) {
      console.warn(`[Email Warning] 지연된 OTP 발송이 실패했습니다. (${late.message})`);
      return;
    }
    await this.discardNewOtp(newId);
    this.reportDeliveryFailure(email, purpose, 'late_failure', late);
  }

  /** 발송 성공 뒤 같은 이메일의 다른 미인증 행을 지운다(최신 코드만 유지). */
  private async deleteOtherUnverified(email: string, newId: number): Promise<void> {
    await this.emailAuthRepository.delete({ email, is_verified: false, id: Not(newId) });
  }

  /** 발송 실패한 새 행만 지운다. 삭제 실패는 로그만 남긴다(남은 행은 매시간 cron이 정리). */
  private async discardNewOtp(newId: number): Promise<void> {
    try {
      await this.emailAuthRepository.delete(newId);
    } catch (e) {
      this.logger.error(`[Email] 발송 실패 OTP 행 삭제 실패 id=${newId} (${errorName(e)})`);
    }
  }

  /**
   * 운영 취급 발송 실패 로그 + Discord 알림 (#247 F3·F4).
   * OTP·이메일 원문·Resend/예외 메시지 원문은 넣지 않는다(받는 주소가 들어 있을 수 있음).
   */
  private reportDeliveryFailure(
    email: string,
    purpose: OtpPurpose,
    kind: 'error' | 'exception' | 'late_failure',
    outcome: Extract<DeliveryOutcome, { kind: 'error' | 'exception' }>,
  ): void {
    const resend =
      outcome.kind === 'error' ? `${outcome.name}/${outcome.statusCode ?? '-'}` : outcome.name;
    this.logger.error(
      `[Email] OTP 발송 실패 purpose=${purpose} to=${emailForLog(email)} kind=${kind} resend=${resend}`,
    );
    if (!this.discord) return;
    void this.discord
      .notifyError({
        source: 'email',
        title: '📧 OTP 메일 발송 실패',
        message: `purpose=${purpose} · kind=${kind} · resend=${resend}`,
        extra: { to: maskEmail(email), env: runtimeEnvLabel() },
        dedupWindowMs: OTP_FAILURE_NOTIFY_DEDUP_MS,
      })
      .catch(() => undefined);
  }

  async verifyOtp(email: string, code: string): Promise<boolean> {
    // 가장 최근에 요청된 미인증 내역 조회
    const authRecord = await this.emailAuthRepository.findOne({
      where: { email, is_verified: false },
      order: { created_at: 'DESC' },
    });

    if (!authRecord) {
      console.warn(
        `[Email Auth Failed] (${emailForLog(email)}) 인증 요청 내역이 없거나 이미 인증되었습니다.`,
      );
      return false;
    }

    // 5분 만료 시간 체크
    const createdAt = new Date(authRecord.created_at);
    if (Date.now() - createdAt.getTime() > OTP_VERIFY_WINDOW_MS) {
      // 만료된 경우 삭제 처리
      console.warn(
        `[Email Auth Failed] (${emailForLog(email)}) 인증 시간이 만료되었습니다. (요청 시각: ${createdAt.toISOString()})`,
      );
      await this.emailAuthRepository.delete(authRecord.id);
      return false;
    }

    const { base, failed } = parseStoredOtp(authRecord.code);
    if (failed >= OTP_MAX_FAILED_ATTEMPTS) {
      // 다른 요청이 한도를 채우고 아직 지우기 전인 경우. 지우고 실패.
      await this.deleteIfExhausted(authRecord.id);
      return false;
    }

    // 코드 검증
    if (typeof code === 'string' && code.length > 0 && base === code) {
      // 조건부 UPDATE: 그 사이 다른 요청이 오답 한도를 채웠거나 인증·삭제했다면 affected=0 → 실패.
      const result = await this.emailAuthRepository.manager
        .createQueryBuilder()
        .update(EmailAuth)
        .set({ is_verified: true, code: base })
        .where('id = :id', { id: authRecord.id })
        .andWhere('is_verified = :unverified', { unverified: false })
        .andWhere('code NOT LIKE :notExhausted', { notExhausted: EXHAUSTED_LIKE })
        .execute();
      if ((result.affected ?? 0) === 0) return false;
      console.log(`[Email Auth Success] (${emailForLog(email)}) 이메일 인증이 완료되었습니다.`);
      return true;
    }

    // 오답 횟수 제한 (#171): 같은 코드에 OTP_MAX_FAILED_ATTEMPTS번 틀리면 기록을 지운다.
    // 횟수는 DB 행(code 끝 표시)에 원자적으로 더한다. 응답은 다른 실패와 같은 false라 추측하는 쪽은 차이를 모른다.
    await this.emailAuthRepository.manager
      .createQueryBuilder()
      .update(EmailAuth)
      .set({ code: () => `CONCAT(code, '${OTP_FAILED_MARK}')` })
      .where('id = :id', { id: authRecord.id })
      .andWhere('is_verified = :unverified', { unverified: false })
      .execute();
    if (await this.deleteIfExhausted(authRecord.id)) {
      this.logger.warn(
        `[verifyOtp] 오답 ${OTP_MAX_FAILED_ATTEMPTS}회로 인증 기록 폐기 id=${authRecord.id}`,
      );
    }

    // 오답 로그는 development·test에서만 (fail-closed, #246).
    if (isDevLike()) {
      console.warn(`[Email Auth Failed] (${email}) 인증번호가 일치하지 않습니다.`);
    }
    return false;
  }

  /** 오답 한도에 닿은 미인증 행이면 지운다. 지웠으면 true. */
  private async deleteIfExhausted(id: number): Promise<boolean> {
    const result = await this.emailAuthRepository.manager
      .createQueryBuilder()
      .delete()
      .from(EmailAuth)
      .where('id = :id', { id })
      .andWhere('is_verified = :unverified', { unverified: false })
      .andWhere('code LIKE :exhausted', { exhausted: EXHAUSTED_LIKE })
      .execute();
    return (result.affected ?? 0) > 0;
  }

  /**
   * 인증을 마친(is_verified) OTP를 1회 소비한다. 가입·비밀번호 재설정 공통. (#171)
   *
   * - code가 있으면: email + code + is_verified + 시간 창 조건이 모두 맞는 행을 지운다.
   * - code가 null이면(가입 compat 모드, 구버전 앱): 이 이메일의 시간 창 안 verified 행을 모두 지운다.
   * - 단일 DELETE라 동시 요청 중 한 건만 affected > 0이 된다(TOCTOU 방지).
   * - manager를 넘기면 그 트랜잭션 안에서 실행된다. 이후 작업이 실패해 롤백되면 OTP도 되살아난다.
   *
   * 이전 consumeOtp는 is_verified를 보지 않아 reset 엔드포인트가 verify-otp의 오답 제한을
   * 거치지 않는 코드 추측 창구가 될 수 있었다. 이제 verified 기록만 소비한다.
   */
  async consumeVerifiedOtp(
    email: string,
    code: string | null,
    opts: { windowMs?: number; manager?: EntityManager } = {},
  ): Promise<boolean> {
    const since = new Date(Date.now() - (opts.windowMs ?? OTP_CONSUME_WINDOW_MS));
    const qb = (opts.manager ?? this.emailAuthRepository.manager)
      .createQueryBuilder()
      .delete()
      .from(EmailAuth)
      .where('email = :email', { email })
      .andWhere('is_verified = :verified', { verified: true })
      .andWhere('created_at >= :since', { since });
    if (code !== null) {
      qb.andWhere('code = :code', { code });
    }
    const result = await qb.execute();
    return (result.affected ?? 0) > 0;
  }

  /**
   * 보관 기간(EMAIL_AUTH_RETENTION_MS)이 지난 인증 기록을 매시간 삭제한다.
   * 가입·재설정은 생성 후 OTP_CONSUME_WINDOW_MS(30분) 안의 verified 기록만 쓰므로(#171),
   * 그보다 긴 보관 기간이 지난 행은 지워도 된다. 오답 횟수도 행에 있으므로 함께 사라진다.
   */
  // 주기: scheduled-jobs/job-schedule.ts `email-auth-purge` (#564)
  // opts.rethrow: 예약 실행기(ScheduledJobExecutor)가 실패를 알 수 있게 오류를 다시 던진다 (#564 QA).
  async purgeOldAuthRecords(opts: { rethrow?: boolean } = {}): Promise<number> {
    const now = Date.now();
    try {
      const cutoff = new Date(now - EMAIL_AUTH_RETENTION_MS);
      const result = await this.emailAuthRepository.delete({
        created_at: LessThan(cutoff),
      });
      const affected = result.affected ?? 0;
      if (affected > 0) {
        this.logger.log(`[purgeOldAuthRecords] ${affected}건 삭제`);
      }
      return affected;
    } catch (err) {
      const error = err as Error;
      this.logger.error(`[purgeOldAuthRecords] cron failed: ${error.message}`, error.stack);
      if (opts.rethrow) throw err;
      return 0;
    }
  }
}
