import { Logger } from '@nestjs/common';
import { createHmac } from 'crypto';
import { normalizeEmail } from '../common/normalize-email';

/**
 * 탈퇴 계정 클럽 체험 기록(#209, #208 통합)용 이메일 해시.
 *
 * - HMAC-SHA256(키 = 환경변수 `DELETED_ACCOUNT_HASH_KEY`). 키 없이 DB만 유출되면 이메일 목록 대입으로 원문을 찾을 수 없다.
 * - JWT_SECRET과 별도 키다(JWT 키 교체가 대조를 깨지 않게).
 * - 키가 없으면 기능을 끈다: 탈퇴는 보관 없이 진행, 가입은 대조 없이 진행(경고 1회). 파기 작업은 키와 무관하게 돈다.
 * - 키를 바꾸면 기존 기록은 더는 매칭되지 않는다(사실상 기록 초기화).
 * - 해시 입력은 `canonicalEmailForTrial`(#209 D3: +태그 제거, gmail 계열 점 제거)까지 정규화한 값.
 *   저장되는 users.email은 바꾸지 않는다. 해시 입력에만 쓴다.
 * - 해시 값·이메일 원문은 로그에 남기지 않는다.
 */
export const DELETED_ACCOUNT_HASH_KEY_ENV = 'DELETED_ACCOUNT_HASH_KEY';

/** 탈퇴 후 보관 기간 (#209 D2: 12개월 = 365일). 방침 §7·§11 문구와 맞춰야 한다. */
export const DELETED_ACCOUNT_TRIAL_RETENTION_MS = 365 * 24 * 60 * 60 * 1000;

const GMAIL_DOMAINS = new Set(['gmail.com', 'googlemail.com']);

const logger = new Logger('DeletedAccountHash');
let warned = false;

/** 키를 읽는다. 없거나 빈 값이면 null(경고는 프로세스당 1번, 이메일·키 값은 남기지 않음). */
export function resolveDeletedAccountHashKey(
  raw: string | undefined = process.env[DELETED_ACCOUNT_HASH_KEY_ENV],
): string | null {
  const v = (raw ?? '').trim();
  if (v) return v;
  if (!warned) {
    warned = true;
    logger.warn(
      `${DELETED_ACCOUNT_HASH_KEY_ENV} 미설정 → 탈퇴 계정 체험 기록 보관·대조를 건너뜀 (탈퇴·가입은 정상 동작)`,
    );
  }
  return null;
}

/** 보관 테이블 이름 (마이그레이션 1808000000000-CreateDeletedAccountTrials와 같아야 한다). */
export const DELETED_ACCOUNT_TRIALS_TABLE = 'deleted_account_trials';

/**
 * 보관 테이블 존재 여부 (#209 QA 문제 1·2 완화).
 * 서버 시작 시 `DeletedAccountTrialCleanupService.onModuleInit`이 실제 DB를 보고 확정한다.
 * 테이블이 없으면(마이그레이션 미반영) 키가 있어도 보관·대조를 끈다 → 탈퇴가 "테이블 없음"으로 롤백되지 않는다.
 * 확인 전 기본값은 true(단위 테스트·기존 동작). 확인 실패(DB 오류)는 false로 둔다(기능만 꺼짐).
 */
let tableReady = true;

export function setDeletedAccountTrialTableReady(ready: boolean): void {
  tableReady = ready;
}

export function isDeletedAccountTrialTableReady(): boolean {
  return tableReady;
}

/** 탈퇴 보관·가입 대조에 쓸 키. 키가 없거나 보관 테이블이 없으면 null(기능 꺼짐). */
export function resolveDeletedAccountTrialKey(): string | null {
  const key = resolveDeletedAccountHashKey();
  if (!key || !tableReady) return null;
  return key;
}

/** 테스트 전용: 경고 1회 기록과 테이블 상태를 초기화한다. */
export function resetDeletedAccountHashWarningForTest(): void {
  warned = false;
  tableReady = true;
}

/**
 * 해시 입력용 이메일 정규화 (#209 D3).
 * 1) normalizeEmail(앞뒤 공백·소문자) 2) 로컬 부분의 첫 `+` 뒤 제거(모든 도메인)
 * 3) gmail.com·googlemail.com은 로컬 부분의 점 제거, 도메인을 gmail.com으로 통일.
 * 다른 도메인의 점은 그대로 둔다. 로컬 부분이 비게 되면 해당 단계를 적용하지 않는다.
 */
export function canonicalEmailForTrial(email: string): string {
  const normalized = normalizeEmail(email);
  const at = normalized.lastIndexOf('@');
  if (at <= 0) return normalized;
  let local = normalized.slice(0, at);
  let domain = normalized.slice(at + 1);

  const plus = local.indexOf('+');
  if (plus > 0) local = local.slice(0, plus);

  if (GMAIL_DOMAINS.has(domain)) {
    const noDots = local.replace(/\./g, '');
    if (noDots) local = noDots;
    domain = 'gmail.com';
  }
  return `${local}@${domain}`;
}

/** 정규화한 이메일의 HMAC-SHA256 hex(64자). */
export function hashEmailForTrial(email: string, key: string): string {
  return createHmac('sha256', key).update(canonicalEmailForTrial(email)).digest('hex');
}
