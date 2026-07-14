import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 클럽 초대 코드 마이그레이션.
 *
 * - groups.invite_code: 클럽 초대 코드(대문자 영숫자, 혼동 문자 제외). 미발급 클럽은 NULL.
 *   초대 코드를 아는 사용자는 승인 없이 즉시 가입(1인 1클럽 정책은 유지).
 *
 * additive + nullable 이므로 기존 클럽에 영향 없음(전부 NULL로 보존).
 * NULL 다수 허용을 위해 UNIQUE INDEX 사용(MySQL은 NULL 중복 허용).
 */
export class AddInviteCodeToGroups1805000000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE \`groups\`
        ADD COLUMN \`invite_code\` VARCHAR(12) NULL AFTER \`cover_image_url\`
    `);
    await queryRunner.query(`
      ALTER TABLE \`groups\`
        ADD UNIQUE INDEX \`UQ_groups_invite_code\` (\`invite_code\`)
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE \`groups\`
        DROP INDEX \`UQ_groups_invite_code\`
    `);
    await queryRunner.query(`
      ALTER TABLE \`groups\`
        DROP COLUMN \`invite_code\`
    `);
  }
}
