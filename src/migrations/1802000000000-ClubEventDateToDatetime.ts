import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * club_events.event_date 컬럼을 DATE → DATETIME으로 확장.
 *
 * MySQL은 DATE → DATETIME 변환 시 시간 부분을 00:00:00으로 채운다.
 * 기존 데이터는 손실 없이 유지된다.
 */
export class ClubEventDateToDatetime1802000000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE \`club_events\`
        MODIFY COLUMN \`event_date\` DATETIME NOT NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE \`club_events\`
        MODIFY COLUMN \`event_date\` DATE NOT NULL
    `);
  }
}
