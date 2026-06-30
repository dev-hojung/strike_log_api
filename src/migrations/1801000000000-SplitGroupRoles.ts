import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 클럽 권한 3단계 분리: ADMIN/MEMBER → OWNER/STAFF/MEMBER.
 *
 * 변환 규칙 (멀티 ADMIN 정리):
 *  - 클럽당 joined_at ASC 첫 번째 ADMIN → OWNER
 *  - 그 외 ADMIN → STAFF
 *  - MEMBER → 그대로
 */
export class SplitGroupRoles1801000000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    // 1) enum 확장: 기존 ADMIN/MEMBER에 OWNER, STAFF 추가
    await queryRunner.query(`
      ALTER TABLE \`group_members\`
        MODIFY COLUMN \`role\` ENUM('ADMIN','MEMBER','OWNER','STAFF') NOT NULL DEFAULT 'MEMBER'
    `);

    // 2) 클럽당 joined_at ASC 첫 ADMIN → OWNER
    await queryRunner.query(`
      UPDATE \`group_members\` gm
      INNER JOIN (
        SELECT group_id, MIN(joined_at) AS min_joined
        FROM \`group_members\`
        WHERE role = 'ADMIN'
        GROUP BY group_id
      ) earliest ON gm.group_id = earliest.group_id
                 AND gm.joined_at = earliest.min_joined
                 AND gm.role = 'ADMIN'
      SET gm.role = 'OWNER'
    `);

    // 3) 남은 ADMIN → STAFF
    await queryRunner.query(`
      UPDATE \`group_members\`
      SET role = 'STAFF'
      WHERE role = 'ADMIN'
    `);

    // 4) enum 축소: ADMIN 제거 (더 이상 사용하지 않음)
    await queryRunner.query(`
      ALTER TABLE \`group_members\`
        MODIFY COLUMN \`role\` ENUM('OWNER','STAFF','MEMBER') NOT NULL DEFAULT 'MEMBER'
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // 1) enum 확장: ADMIN 복원
    await queryRunner.query(`
      ALTER TABLE \`group_members\`
        MODIFY COLUMN \`role\` ENUM('OWNER','STAFF','MEMBER','ADMIN') NOT NULL DEFAULT 'MEMBER'
    `);

    // 2) OWNER + STAFF → ADMIN
    await queryRunner.query(`
      UPDATE \`group_members\`
      SET role = 'ADMIN'
      WHERE role IN ('OWNER', 'STAFF')
    `);

    // 3) enum 축소: OWNER, STAFF 제거
    await queryRunner.query(`
      ALTER TABLE \`group_members\`
        MODIFY COLUMN \`role\` ENUM('ADMIN','MEMBER') NOT NULL DEFAULT 'MEMBER'
    `);
  }
}
