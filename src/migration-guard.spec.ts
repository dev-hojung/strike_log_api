import { assertTestMigrationTarget } from './migration-guard';

describe('assertTestMigrationTarget (#131)', () => {
  const ok = { MIGRATION_TARGET: 'test', MYSQLHOST: '127.0.0.1', MYSQLDATABASE: 'strike_log_test' };

  it('MIGRATION_TARGET이 없으면 검사하지 않는다 (대표 수동 실행·서버 런타임 영향 없음)', () => {
    expect(() => assertTestMigrationTarget({})).not.toThrow();
    expect(() =>
      assertTestMigrationTarget({ MYSQLHOST: 'prod.example.net', MYSQLDATABASE: 'strike_log' }),
    ).not.toThrow();
    expect(() => assertTestMigrationTarget({ MIGRATION_TARGET: '' })).not.toThrow();
  });

  it('로컬 호스트 + _test DB는 허용한다', () => {
    expect(() => assertTestMigrationTarget(ok)).not.toThrow();
    expect(() =>
      assertTestMigrationTarget({ ...ok, MYSQLHOST: 'localhost', MYSQLDATABASE: 'x_test' }),
    ).not.toThrow();
    expect(() => assertTestMigrationTarget({ ...ok, MYSQLHOST: '::1' })).not.toThrow();
  });

  it.each([
    ['원격 호스트', { MYSQLHOST: 'containers-us-west-1.railway.app' }],
    ['사설 IP', { MYSQLHOST: '10.0.0.5' }],
    ['localhost를 흉내 낸 원격 이름', { MYSQLHOST: 'localhost.evil.com' }],
    ['빈 호스트', { MYSQLHOST: '' }],
    ['호스트 없음', { MYSQLHOST: undefined }],
    ['운영 DB 이름', { MYSQLDATABASE: 'strike_log' }],
    ['_test로 끝나지 않음', { MYSQLDATABASE: 'strike_log_test_prod' }],
    ['빈 DB 이름', { MYSQLDATABASE: '' }],
    ['DB 이름 없음', { MYSQLDATABASE: undefined }],
    ['이상한 문자', { MYSQLDATABASE: 'a;drop_test ' + 'x' }],
  ])('%s → 중단', (_label, patch) => {
    expect(() => assertTestMigrationTarget({ ...ok, ...patch })).toThrow(/migration-guard/);
  });

  it("MIGRATION_TARGET에 'test' 외 값이 있으면 중단한다 (오타 방지)", () => {
    expect(() => assertTestMigrationTarget({ ...ok, MIGRATION_TARGET: 'TEST' })).toThrow();
    expect(() => assertTestMigrationTarget({ ...ok, MIGRATION_TARGET: 'prod' })).toThrow();
  });

  it('오류 메시지에 비밀번호를 넣지 않는다', () => {
    let message = '';
    try {
      assertTestMigrationTarget({ ...ok, MYSQLHOST: 'remote', MYSQLPASSWORD: 's3cret' });
    } catch (e) {
      message = String(e);
    }
    expect(message).toContain('migration-guard');
    expect(message).not.toContain('s3cret');
  });
});
