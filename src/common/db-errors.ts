/**
 * MySQL 중복 키(ER_DUP_ENTRY, errno 1062) 판별 헬퍼 (#173).
 *
 * TypeORM `QueryFailedError`는 드라이버 오류의 code/errno/sqlMessage를 자신에게 복사하고
 * `driverError`에도 원본을 둔다. 둘 다 확인한다.
 *
 * `keyName`을 주면 어느 유니크 키가 충돌했는지까지 확인한다. MySQL 8.0.19+는
 * `Duplicate entry 'x' for key 'group_members.UQ_group_members_user_id'`처럼 테이블 접두어를 붙이고,
 * 그 이전 버전은 `for key 'UQ_group_members_user_id'`만 쓴다 → 접두어 유무와 관계없이 키 이름으로 판별한다.
 * 메시지에 키 이름이 없으면(드라이버·목 오류) `keyName` 판별은 false다 → 호출자가 원래 오류를 다시 던진다.
 */
type DbErrorLike = {
  code?: unknown;
  errno?: unknown;
  sqlMessage?: unknown;
  message?: unknown;
  driverError?: DbErrorLike;
};

function asErr(e: unknown): DbErrorLike | null {
  return e !== null && typeof e === 'object' ? (e as DbErrorLike) : null;
}

export function isDuplicateKeyError(e: unknown, keyName?: string): boolean {
  const err = asErr(e);
  if (!err) return false;
  const sources = [err, asErr(err.driverError)].filter((s): s is DbErrorLike => !!s);
  const isDup = sources.some((s) => s.code === 'ER_DUP_ENTRY' || s.errno === 1062);
  if (!isDup) return false;
  if (keyName === undefined) return true;
  return sources.some((s) => {
    const msg = [s.sqlMessage, s.message].filter((m) => typeof m === 'string').join(' ');
    // for key 'KEY' 또는 for key 'table.KEY'
    return new RegExp(`for key '(?:[^'.]+\\.)?${escapeRegExp(keyName)}'`).test(msg);
  });
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
