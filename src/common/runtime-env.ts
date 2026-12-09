import { maskEmail } from './mask-email';

/**
 * NODE_ENV 판정 공통 헬퍼 (#246, fail-closed 허용 목록).
 *
 * - 정확히 'development' 또는 'test'일 때만 개발 동작(OTP 콘솔 출력, synchronize 허용, Swagger 등)을 허용한다.
 * - 값이 없거나, 빈 문자열이거나, 'production'이거나, 그 밖의 값('staging', 'Production', 앞뒤 공백 등)이면
 *   운영으로 취급한다. 대소문자 보정·trim은 하지 않는다(모르는 값도 운영 쪽으로 닫힌다).
 * - 인자를 생략하면 호출할 때마다 process.env.NODE_ENV를 읽는다(모듈 로드 시 캐시하지 않음).
 *   인자를 넘기면 그 값으로만 판정한다. undefined를 명시로 넘겨도 '미설정'으로 본다
 *   (기본 인자 문법은 undefined를 process.env 값으로 바꿔 버려서 쓰지 않는다).
 *
 * NODE_ENV 분기는 이 파일의 함수만 쓴다. 다른 파일에서 process.env.NODE_ENV를 직접 비교하지 않는다.
 */

const DEV_LIKE_VALUES = ['development', 'test'] as const;

type EnvArg = [raw?: string | undefined];

/** 인자를 넘겼으면 그 값(undefined 포함), 생략했으면 현재 process.env.NODE_ENV. */
function resolveRaw(args: EnvArg): string | undefined {
  return args.length > 0 ? args[0] : process.env.NODE_ENV;
}

function isUnset(raw: string | undefined): boolean {
  return raw === undefined || raw === '';
}

/** 'development' 또는 'test'일 때만 true. 그 밖에는 모두 운영 취급(false). */
export function isDevLike(...args: EnvArg): boolean {
  const raw = resolveRaw(args);
  return raw === DEV_LIKE_VALUES[0] || raw === DEV_LIKE_VALUES[1];
}

/** NODE_ENV가 development·test·production 중 하나가 아니면 true(미설정·빈 값·오타값). */
export function isNodeEnvMisconfigured(...args: EnvArg): boolean {
  const raw = resolveRaw(args);
  return !isDevLike(raw) && raw !== 'production';
}

/**
 * 로그·알림에 표시할 실제 동작 모드.
 * - development / test → 그 값
 * - production → 'production'
 * - 미설정·빈 값 → 'production (NODE_ENV unset)'
 * - 그 밖의 값 → 'production (NODE_ENV=<값>)'
 */
export function runtimeEnvLabel(...args: EnvArg): string {
  const raw = resolveRaw(args);
  if (isDevLike(raw)) return raw as string;
  if (raw === 'production') return 'production';
  if (isUnset(raw)) return 'production (NODE_ENV unset)';
  return `production (NODE_ENV=${raw})`;
}

/** 부팅 시 남길 설정 누락 경고 문구. 정상 값이면 null. */
export function nodeEnvMisconfiguredWarning(...args: EnvArg): string | null {
  const raw = resolveRaw(args);
  if (!isNodeEnvMisconfigured(raw)) return null;
  return `[env] NODE_ENV=${isUnset(raw) ? 'unset' : raw} → production 모드로 동작`;
}

/** 로그용 이메일. 개발(dev-like)에서는 원문, 운영 취급이면 maskEmail()로 가린다. */
export function emailForLog(email: string | null | undefined, ...args: EnvArg): string {
  return isDevLike(resolveRaw(args)) ? String(email) : maskEmail(email);
}

/**
 * ConfigModule envFilePath 목록. NODE_ENV가 있을 때만 `.env.<NODE_ENV>(.local)`을 넣는다.
 * 값이 없으면 `.env.development`를 읽지 않는다(이전에는 'development'로 대체했다).
 */
export function buildEnvFilePaths(...args: EnvArg): string[] {
  const raw = resolveRaw(args);
  const paths: string[] = [];
  if (!isUnset(raw)) paths.push(`.env.${raw}.local`, `.env.${raw}`);
  paths.push('.env.local', '.env');
  return paths;
}
