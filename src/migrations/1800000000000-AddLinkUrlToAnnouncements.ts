import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * group_announcements 테이블에 link_url 컬럼 추가.
 * 오픈채팅·일정 등 외부 링크를 공지에 첨부할 수 있게 한다.
 */
export class AddLinkUrlToAnnouncements1800000000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE \`group_announcements\`
        ADD COLUMN \`link_url\` VARCHAR(500) NULL AFTER \`pinned\`
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE \`group_announcements\`
        DROP COLUMN \`link_url\`
    `);
  }
}
