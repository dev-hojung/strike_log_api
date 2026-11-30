import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * refresh 토큰 세션 테이블 생성 (#124).
 *
 * 새 테이블만 추가한다(기존 테이블 변경 없음). 서버는 `migrationsRun: true`라
 * 배포 직후 자동 적용된다. 롤백은 `npm run migration:revert` → DROP TABLE.
 * 롤백하면 새 앱(v2) 사용자의 refresh 토큰이 모두 사라져 1회 재로그인이 필요하다.
 * 옛 앱(레거시 7일 토큰)에는 영향이 없다.
 */
export class CreateAuthSessions1807000000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE \`auth_sessions\` (
        \`id\` CHAR(36) NOT NULL,
        \`user_id\` VARCHAR(255) NOT NULL,
        \`current_token_hash\` CHAR(64) NOT NULL,
        \`previous_token_hash\` CHAR(64) NULL,
        \`rotated_at\` DATETIME(6) NULL,
        \`platform\` VARCHAR(16) NULL,
        \`legacy_token_hash\` CHAR(64) NULL,
        \`created_at\` DATETIME(6) NOT NULL,
        \`last_used_at\` DATETIME(6) NOT NULL,
        \`idle_expires_at\` DATETIME(6) NOT NULL,
        \`absolute_expires_at\` DATETIME(6) NOT NULL,
        \`revoked_at\` DATETIME(6) NULL,
        \`revoke_reason\` VARCHAR(32) NULL,
        PRIMARY KEY (\`id\`),
        UNIQUE INDEX \`UQ_auth_sessions_current_token_hash\` (\`current_token_hash\`),
        UNIQUE INDEX \`UQ_auth_sessions_legacy_token_hash\` (\`legacy_token_hash\`),
        INDEX \`IDX_auth_sessions_previous_token_hash\` (\`previous_token_hash\`),
        INDEX \`IDX_auth_sessions_user_id\` (\`user_id\`)
      ) ENGINE=InnoDB
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE \`auth_sessions\``);
  }
}
