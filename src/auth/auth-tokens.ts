import { createHash, randomBytes } from 'crypto';

/** 새 앱이 보내는 인증 버전 헤더 (#124). 값이 '2'일 때만 refresh 토큰 방식을 쓴다. */
export const AUTH_VERSION_HEADER = 'x-auth-version';
/** 선택: 세션에 기록할 플랫폼 (android/ios) */
export const CLIENT_PLATFORM_HEADER = 'x-client-platform';

export function isAuthV2(headerValue: unknown): boolean {
  return typeof headerValue === 'string' && headerValue.trim() === '2';
}

export function normalizePlatform(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();
  return v === 'android' || v === 'ios' ? v : null;
}

/** 엔트로피가 높은 불투명 토큰이라 bcrypt 대신 SHA-256으로 충분하다. */
export function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

/** refresh 토큰 원문: 32바이트 랜덤, base64url (43자) */
export function generateRefreshToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * "1h", "60s", "15m", "7d" 또는 초 단위 숫자 문자열을 초로 바꾼다.
 * 해석할 수 없으면 [fallbackSec]를 쓴다.
 */
export function parseDurationSec(
  value: string | undefined | null,
  fallbackSec: number,
): number {
  if (value == null) return fallbackSec;
  const v = String(value).trim();
  if (/^\d+$/.test(v)) {
    const n = Number(v);
    return n > 0 ? n : fallbackSec;
  }
  const m = /^(\d+)\s*(s|m|h|d)$/i.exec(v);
  if (!m) return fallbackSec;
  const n = Number(m[1]);
  if (n <= 0) return fallbackSec;
  const unit = m[2].toLowerCase();
  const mult = unit === 's' ? 1 : unit === 'm' ? 60 : unit === 'h' ? 3600 : 86400;
  return n * mult;
}

/** 양의 정수 환경변수 파싱. 잘못된 값이면 기본값. */
export function parsePositiveInt(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** 로그용: sid 앞 8자만 남긴다. */
export function shortId(id: string | null | undefined): string {
  return id ? id.slice(0, 8) : '-';
}
