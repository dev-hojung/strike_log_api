import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 클럽 생성 신청 미처리 재알림 마이그레이션 (#123).
 *
 * - group_creation_requests.admin_reminded_at: 24시간 넘게 PENDING인 신청을
 *   관리자에게 다시 알린 마지막 시각. 한 번도 재알림하지 않았으면 NULL.
 *
 * additive + nullable 이므로 기존 신청에 영향 없음(전부 NULL로 보존).
 * 배포 후 첫 정시 cron에서 24시간 지난 기존 PENDING 건이 한 번에 요약 재알림된다.
 */
export class AddAdminRemindedAtToCreationRequests1806000000000
  implements MigrationInterface
{
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE \`group_creation_requests\`
        ADD COLUMN \`admin_reminded_at\` DATETIME(6) NULL AFTER \`approved_group_id\`
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE \`group_creation_requests\`
        DROP COLUMN \`admin_reminded_at\`
    `);
  }
}
