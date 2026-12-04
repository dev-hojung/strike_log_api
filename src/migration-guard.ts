/**
 * 마이그레이션 CLI 운영 DB 오접속 방지 가드 (#131).
 *
 * `MIGRATION_TARGET=test` 일 때만 검사한다 (opt-in).
 *  - 호스트가 로컬(127.0.0.1 / localhost / ::1)이 아니면 중단
 *  - DB 이름이 `_test`로 끝나지 않으면 중단
 *  - 값이 비어 있으면 중단 (기본값으로 채우지 않는다)
 * `MIGRATION_TARGET`이 없으면 아무 것도 하지 않는다 → 대표가 직접 실행하는 `npm run migration:*`는 그대로 동작.
 * `MIGRATION_TARGET`에 'test' 외의 값이 있으면 오타로 보고 중단한다 (fail-closed).
 *
 * 사용처: migration-test-data-source.ts (개발 AI 전용 테스트 DB 마이그레이션). 고정 상수를 연결 전에 검사한다.
 * NestJS 런타임(app.module.ts)은 이 파일을 쓰지 않으므로 서버 실행에는 영향이 없다.
 * 오류 메시지에 비밀번호는 넣지 않는다.
 */
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const TEST_DB = /^[A-Za-z0-9_]+_test$/;

export function assertTestMigrationTarget(env: NodeJS.ProcessEnv): void {
  const target = env.MIGRATION_TARGET;
  if (target === undefined || target === '') return;
  if (target !== 'test') {
    throw new Error(
      `[migration-guard] MIGRATION_TARGET="${target}" 는 허용되지 않습니다 ('test'만 가능).`,
    );
  }
  const host = (env.MYSQLHOST ?? '').trim();
  const database = (env.MYSQLDATABASE ?? '').trim();
  if (!LOCAL_HOSTS.has(host)) {
    throw new Error(
      `[migration-guard] 테스트 마이그레이션은 로컬 DB에만 접속합니다. MYSQLHOST="${host}" 거부.`,
    );
  }
  if (!TEST_DB.test(database)) {
    throw new Error(
      `[migration-guard] 테스트 마이그레이션은 이름이 _test로 끝나는 DB만 씁니다. MYSQLDATABASE="${database}" 거부.`,
    );
  }
}
