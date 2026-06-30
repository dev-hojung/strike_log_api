import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 정기전/모임 테이블 신규 생성.
 * - club_events: 정기전 헤더(이름, 날짜, 상태, 배치방식, 목표 게임수, 생성자)
 * - club_event_participants: 참가자 (복합 PK event_id + user_id, 레인/팀/핸디캡)
 */
export class CreateClubEvents1798000000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE \`club_events\` (
        \`id\`          INT          NOT NULL AUTO_INCREMENT,
        \`group_id\`    INT          NOT NULL,
        \`name\`        VARCHAR(100) NOT NULL,
        \`event_date\`  DATE         NOT NULL,
        \`status\`      ENUM('scheduled','in_progress','completed','cancelled')
                        NOT NULL DEFAULT 'scheduled',
        \`lane_mode\`   ENUM('random','balanced','team') NULL,
        \`game_target\` INT          NULL,
        \`created_by\`  CHAR(36)     NOT NULL,
        \`created_at\`  DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        \`updated_at\`  DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
        PRIMARY KEY (\`id\`),
        INDEX \`IDX_club_events_group_id\` (\`group_id\`),
        INDEX \`IDX_club_events_status\` (\`status\`),
        CONSTRAINT \`FK_club_events_group\`
          FOREIGN KEY (\`group_id\`) REFERENCES \`groups\` (\`id\`) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);

    await queryRunner.query(`
      CREATE TABLE \`club_event_participants\` (
        \`event_id\`  INT      NOT NULL,
        \`user_id\`   CHAR(36) NOT NULL,
        \`lane_no\`   INT      NULL,
        \`team_no\`   INT      NULL,
        \`handicap\`  INT      NOT NULL DEFAULT 0,
        PRIMARY KEY (\`event_id\`, \`user_id\`),
        INDEX \`IDX_club_event_participants_user_id\` (\`user_id\`),
        CONSTRAINT \`FK_club_event_participants_event\`
          FOREIGN KEY (\`event_id\`) REFERENCES \`club_events\` (\`id\`) ON DELETE CASCADE,
        CONSTRAINT \`FK_club_event_participants_user\`
          FOREIGN KEY (\`user_id\`) REFERENCES \`users\` (\`id\`) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS \`club_event_participants\``);
    await queryRunner.query(`DROP TABLE IF EXISTS \`club_events\``);
  }
}
