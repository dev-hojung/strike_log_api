import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 정기전 사전 알림 기능 지원 마이그레이션.
 *
 * 1) club_events.reminder_sent 플래그 추가 (cron 중복 발송 방지, 기존 행 false).
 * 2) notifications.type enum에 'club_event_reminder' 값 추가.
 *    MySQL enum 컬럼은 TS enum만 바꿔선 반영되지 않으므로 MODIFY로 확장한다.
 */
export class AddClubEventReminder1803000000000 implements MigrationInterface {
  private static readonly ENUM_WITH_REMINDER = `ENUM(
    'club_game_created','club_join_request','club_join_approved','club_join_rejected',
    'club_creation_request','club_creation_approved','club_creation_rejected',
    'club_trial_started','club_trial_expiring_soon','club_trial_expired',
    'new_best_score','badge_earned','club_kicked','club_announcement',
    'club_perfect_game','club_event_reminder'
  )`;

  private static readonly ENUM_WITHOUT_REMINDER = `ENUM(
    'club_game_created','club_join_request','club_join_approved','club_join_rejected',
    'club_creation_request','club_creation_approved','club_creation_rejected',
    'club_trial_started','club_trial_expiring_soon','club_trial_expired',
    'new_best_score','badge_earned','club_kicked','club_announcement',
    'club_perfect_game'
  )`;

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE \`club_events\`
        ADD COLUMN \`reminder_sent\` TINYINT(1) NOT NULL DEFAULT 0 AFTER \`created_by\`
    `);

    await queryRunner.query(`
      ALTER TABLE \`notifications\`
        MODIFY \`type\` ${AddClubEventReminder1803000000000.ENUM_WITH_REMINDER} NOT NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // 롤백 전, 신규 값을 쓰는 행이 남아 있으면 enum 축소가 실패하므로 먼저 정리.
    await queryRunner.query(`
      DELETE FROM \`notifications\` WHERE \`type\` = 'club_event_reminder'
    `);

    await queryRunner.query(`
      ALTER TABLE \`notifications\`
        MODIFY \`type\` ${AddClubEventReminder1803000000000.ENUM_WITHOUT_REMINDER} NOT NULL
    `);

    await queryRunner.query(`
      ALTER TABLE \`club_events\`
        DROP COLUMN \`reminder_sent\`
    `);
  }
}
