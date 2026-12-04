import {
  MIGRATION_TEST_DATABASE,
  MIGRATION_TEST_HOST,
  MigrationTestDataSource,
} from './migration-test-data-source';

describe('MigrationTestDataSource (#131)', () => {
  const o = MigrationTestDataSource.options as unknown as Record<string, unknown>;

  it('로컬 테스트 DB로 고정돼 있다', () => {
    expect(o.type).toBe('mysql');
    expect(o.host).toBe('127.0.0.1');
    expect(o.port).toBe(3306);
    expect(o.username).toBe('strike_log_test');
    expect(o.database).toBe('strike_log_test');
    expect(MIGRATION_TEST_HOST).toBe('127.0.0.1');
    expect(MIGRATION_TEST_DATABASE).toBe('strike_log_test');
  });

  it('엔티티를 불러오지 않고 src/migrations만 쓴다', () => {
    expect(o.entities).toEqual([]);
    expect(o.migrations).toEqual([__dirname + '/migrations/*{.ts,.js}']);
    expect(o.migrationsTableName).toBe('typeorm_migrations');
    expect(o.synchronize).toBe(false);
  });

  it('import만으로는 연결하지 않는다', () => {
    expect(MigrationTestDataSource.isInitialized).toBe(false);
  });
});
