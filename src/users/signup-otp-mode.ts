import { Logger } from '@nestjs/common';

/**
 * 가입 API의 OTP 검증 모드 (#171). 환경변수 `SIGNUP_OTP_MODE`.
 *
 * - `compat`(기본): code가 오면 code까지 맞아야 가입. code가 없으면(구버전 앱 1.0.5+40 이하)
 *   이 이메일의 verified 기록(생성 30분 이내)이 있을 때만 가입.
 * - `strict`: code가 없으면 무조건 400. 구버전 앱 가입이 충분히 줄어든 뒤 대표 결정으로 전환.
 *
 * 두 모드 모두 OTP를 전혀 거치지 않은 가입은 막는다.
 */
export type SignupOtpMode = 'compat' | 'strict';

const logger = new Logger('SignupOtpMode');
const warned = new Set<string>();

/**
 * 값이 없거나 잘못됐으면 compat로 보고 값마다 경고를 1번만 남긴다.
 * 매 요청 process.env를 읽으므로 재배포 없이 환경변수만 바꿔 재시작하면 전환된다.
 */
export function resolveSignupOtpMode(
  raw: string | undefined = process.env.SIGNUP_OTP_MODE,
): SignupOtpMode {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === 'compat' || v === 'strict') return v;
  const key = raw === undefined ? '<unset>' : raw;
  if (!warned.has(key)) {
    warned.add(key);
    logger.warn(
      raw === undefined
        ? 'SIGNUP_OTP_MODE 미설정 → compat (code 없는 구버전 앱 가입은 verified 기록이 있을 때만 허용)'
        : `SIGNUP_OTP_MODE 값이 잘못됨(${JSON.stringify(raw)}) → compat로 동작`,
    );
  }
  return 'compat';
}

/** 테스트 전용: 경고 1회 기록을 초기화한다. */
export function resetSignupOtpModeWarningsForTest(): void {
  warned.clear();
}

/**
 * 요청 본문의 code를 정리한다.
 * - 없음/null/빈 문자열 → null (구버전 앱으로 간주)
 * - 문자열·숫자 → 앞뒤 공백을 뺀 문자열
 * - 그 밖의 타입 → '' (어떤 기록과도 맞지 않아 400이 된다. 폴백하지 않음)
 */
export function normalizeSignupCode(code: unknown): string | null {
  if (code === undefined || code === null) return null;
  if (typeof code === 'string') {
    const t = code.trim();
    return t === '' ? null : t;
  }
  if (typeof code === 'number') return String(code);
  return '';
}
