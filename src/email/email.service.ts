import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { randomInt } from 'crypto';
import { EntityManager, LessThan, Repository } from 'typeorm';
import { Resend } from 'resend';
import { EmailAuth } from './entities/email-auth.entity';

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
  ) {
    const apiKey = this.configService.get<string>('RESEND_API_KEY');
    if (!apiKey) {
      console.warn('RESEND_API_KEY is not defined in .env');
    }
    this.resend = new Resend(apiKey || 'your_resend_api_key');
  }

  async sendOtp(
    email: string,
    purpose: 'signup' | 'reset' = 'signup',
  ): Promise<boolean> {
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

    try {
      const otpCode = randomInt(100000, 1000000).toString();

      // 기존에 인증받지 않은 코드가 있다면 삭제하여 최신 코드만 유지
      await this.emailAuthRepository.delete({ email, is_verified: false });

      // 새 인증번호 DB 저장
      const emailAuth = this.emailAuthRepository.create({
        email,
        code: otpCode,
      });
      await this.emailAuthRepository.save(emailAuth);

      // 개발/테스트 편의를 위해 발급된 OTP를 콘솔에 출력합니다.
      if (process.env.NODE_ENV !== 'production') {
        console.log(`[Email Auth OTP/${purpose}] To: ${email}, Code: ${otpCode}`);
      }

      const fromAddress =
        this.configService.get<string>('RESEND_FROM_ADDRESS') ??
        'Strike Log <noreply@strikelog.xyz>';

      const isReset = purpose === 'reset';
      const subject = isReset
        ? '[STRIKE LOG] 비밀번호 재설정 인증번호'
        : '[STRIKE LOG] 회원가입 인증번호';
      const purposeLine = isReset
        ? '비밀번호 재설정을 위한 인증번호는'
        : '회원가입을 위한 인증번호는';

      const { error } = await this.resend.emails.send({
        from: fromAddress,
        to: email,
        subject,
        html: `<div style="font-family: sans-serif; padding: 20px;">
                <h2 style="color: #1A5CFF;">STRIKE LOG</h2>
                <p>안녕하세요!</p>
                <p>${purposeLine} <strong>${otpCode}</strong> 입니다.</p>
                <p>인증번호는 5분간 유효합니다. 앱에서 입력해주세요.</p>
               </div>`,
      });

      if (error) {
        // Resend 도메인 미인증으로 인한 에러 발생 시,
        // 콘솔에 안내를 띄우고 시스템은 정상(true)으로 진행되게 하여 테스트를 돕습니다.
        if (process.env.NODE_ENV !== 'production') {
          console.warn(
            `[Email Warning] Resend 이메일 발송 제한. OTP 코드는 콘솔에서 확인하세요. (${error.message})`,
          );
        }
        return true;
      }

      return true;
    } catch (e) {
      console.error('Email Error:', e);
      const errorMessage = e instanceof Error ? e.message : String(e);
      // 예기치 못한 에러라도 테스트 환경에서는 true를 반환하게 하여 차단을 방지할 수 있습니다.
      console.warn(
        `[Email Warning] 이메일 발송 중 예외 발생. OTP 코드는 콘솔에서 확인하세요. (${errorMessage})`,
      );
      return true;
    }
  }

  async verifyOtp(email: string, code: string): Promise<boolean> {
    // 가장 최근에 요청된 미인증 내역 조회
    const authRecord = await this.emailAuthRepository.findOne({
      where: { email, is_verified: false },
      order: { created_at: 'DESC' },
    });

    if (!authRecord) {
      console.warn(`[Email Auth Failed] (${email}) 인증 요청 내역이 없거나 이미 인증되었습니다.`);
      return false;
    }

    // 5분 만료 시간 체크
    const createdAt = new Date(authRecord.created_at);
    if (Date.now() - createdAt.getTime() > OTP_VERIFY_WINDOW_MS) {
      // 만료된 경우 삭제 처리
      console.warn(
        `[Email Auth Failed] (${email}) 인증 시간이 만료되었습니다. (요청 시각: ${createdAt.toISOString()})`,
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
      console.log(`[Email Auth Success] (${email}) 이메일 인증이 완료되었습니다.`);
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

    if (process.env.NODE_ENV !== 'production') {
      console.warn(
        `[Email Auth Failed] (${email}) 인증번호가 일치하지 않습니다.`,
      );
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
  @Cron(CronExpression.EVERY_HOUR)
  async purgeOldAuthRecords(): Promise<number> {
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
      return 0;
    }
  }
}
