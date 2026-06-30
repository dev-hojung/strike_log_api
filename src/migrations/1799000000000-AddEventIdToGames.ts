import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * games 테이블에 event_id 컬럼 추가.
 * 정기전에서 시작한 클럽게임에만 채워진다. 개인/일반 클럽게임은 NULL.
 * club_events 에 FK 걸지 않고 nullable int로만 추가 (정기전 삭제 시 게임 기록은 보존).
 */
export class AddEventIdToGames1799000000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE \`games\`
        ADD COLUMN \`event_id\` INT NULL AFTER \`series_index\`
    `);
    await queryRunner.query(`
      CREATE INDEX \`IDX_games_event_id\` ON \`games\` (\`event_id\`)
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX \`IDX_games_event_id\` ON \`games\``);
    await queryRunner.query(`
      ALTER TABLE \`games\`
        DROP COLUMN \`event_id\`
    `);
  }
}
