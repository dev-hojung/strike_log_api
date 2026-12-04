import { DataSource } from 'typeorm';
import { assertTestMigrationTarget } from './migration-guard';

/**
 * 로컬 테스트 DB 전용 마이그레이션 DataSource (#131).
 *
 * 개발 AI는 이 파일로만 `migration:run` / `migration:revert` / `migration:show`를 실행한다.
 *  - 접속 정보를 코드에 고정한다. `.env`·환경변수를 읽지 않는다 (dotenv import 없음).
 *  - 엔티티를 불러오지 않는다 (`entities: []`). 마이그레이션은 SQL만 쓰므로 엔티티가 필요 없다.
 *    → 이 실행이 불러오는 저장소 코드·설정은 이 파일 + migration-guard.ts + src/migrations/** + tsconfig.json
 *      (+ node_modules)뿐이고, 모두 개발 AI 권한에서 수정 금지(잠금 패치 0131)라 코드 변경으로 운영 DB에 닿을 수 없다.
 *  - 마이그레이션 생성(`migration:generate`)은 엔티티가 필요하므로 기존 `data-source.ts`를 쓴다 (대표 작업).
 *
 * 테스트 계정은 로컬 접속·이 DB 권한만 가진다 (대표 체크리스트, 비밀번호 없음 = 비밀 아님).
 * 서버 런타임(app.module.ts)은 이 파일을 import하지 않는다.
 */
export const MIGRATION_TEST_HOST = '127.0.0.1';
export const MIGRATION_TEST_DATABASE = 'strike_log_test';

// 상수를 잘못 고쳐도 연결 전에 중단한다 (2차 방어).
assertTestMigrationTarget({
  MIGRATION_TARGET: 'test',
  MYSQLHOST: MIGRATION_TEST_HOST,
  MYSQLDATABASE: MIGRATION_TEST_DATABASE,
});

export const MigrationTestDataSource = new DataSource({
  type: 'mysql',
  host: MIGRATION_TEST_HOST,
  port: 3306,
  username: 'strike_log_test',
  password: '',
  database: MIGRATION_TEST_DATABASE,
  entities: [],
  migrations: [__dirname + '/migrations/*{.ts,.js}'],
  migrationsTableName: 'typeorm_migrations',
  synchronize: false,
});
