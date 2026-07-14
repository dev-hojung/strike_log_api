import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 내기 팀전 지원 마이그레이션.
 *
 * - game_rooms.team_mode: 내기 팀전 여부 (기존 방 전부 false).
 * - game_rooms.team_count: 팀 수 (2~3, 개인전 null).
 * - game_room_participants.team_no: 참가자 팀 번호 (1..team_count, 미배정 null).
 *
 * 전부 additive + nullable/default 이므로 기존 방/참가자에 영향 없음.
 */
export class AddTeamBetMode1804000000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE \`game_rooms\`
        ADD COLUMN \`team_mode\` TINYINT(1) NOT NULL DEFAULT 0 AFTER \`bet_memo\`,
        ADD COLUMN \`team_count\` TINYINT UNSIGNED NULL AFTER \`team_mode\`
    `);

    await queryRunner.query(`
      ALTER TABLE \`game_room_participants\`
        ADD COLUMN \`team_no\` TINYINT UNSIGNED NULL AFTER \`handicap\`
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE \`game_room_participants\`
        DROP COLUMN \`team_no\`
    `);
    await queryRunner.query(`
      ALTER TABLE \`game_rooms\`
        DROP COLUMN \`team_count\`,
        DROP COLUMN \`team_mode\`
    `);
  }
}
