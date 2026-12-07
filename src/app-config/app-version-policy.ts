/**
 * 최소 지원 앱 빌드 번호 정책 (#174).
 *
 * 앱은 시작 시 GET /app-config/version 을 호출해 자기 빌드 번호(Android versionCode)가
 * minBuild 보다 낮으면 강제 업데이트 화면을 띄운다. 값은 환경변수로만 관리한다.
 */
export const MIN_BUILD_MAX = 1_000_000;

export interface PlatformPolicy {
  minBuild: number;
}

export interface AppVersionPolicy {
  android: PlatformPolicy;
  ios: PlatformPolicy;
}

export interface ParsedMinBuild {
  value: number;
  /** 값이 있었지만 형식이 잘못돼 0으로 대체했으면 true */
  invalid: boolean;
}

/**
 * 환경변수 문자열을 최소 빌드 번호로 바꾼다.
 * - 없음/빈 문자열 → 0 (정상)
 * - 0 ~ 1,000,000 범위의 10진 정수만 허용. 그 밖(abc, -5, 1.5, 99999999 등) → 0 + invalid
 *   잘못된 값으로 모든 사용자가 막히지 않도록 "강제하지 않음(0)" 쪽으로 떨어뜨린다.
 */
export function parseMinBuild(raw: string | undefined | null): ParsedMinBuild {
  if (raw === undefined || raw === null) return { value: 0, invalid: false };
  const s = String(raw).trim();
  if (s === '') return { value: 0, invalid: false };
  if (!/^\d+$/.test(s)) return { value: 0, invalid: true };
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n > MIN_BUILD_MAX) {
    return { value: 0, invalid: true };
  }
  return { value: n, invalid: false };
}
