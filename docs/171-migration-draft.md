# #171 마이그레이션 초안: AddFailedAttemptsToEmailAuth (대표 추가 필요)

`src/migrations/`는 개발 AI가 파일을 만들 수 없는 잠금 경로라, 아래 내용을 대표가 그대로
`src/migrations/1808000000000-AddFailedAttemptsToEmailAuth.ts`로 저장한다.

현재 코드(`email-auth.entity.ts`의 `failed_attempts`, `@Index('IDX_email_auth_email')`)는 이 마이그레이션이 적용된 DB를 전제로 한다.
서버는 `migrationsRun: true`라, 이 파일이 같은 커밋에 있으면 배포 기동 시 먼저 적용된다. **파일 없이 배포하면 안 된다.**

```ts
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * email_auth에 OTP 오답 횟수 컬럼과 email 인덱스 추가 (#171).
 *
 * - failed_attempts: verify-otp 오답 횟수. 5회면 행을 지운다(email.service.ts OTP_MAX_FAILED_ATTEMPTS).
 *   기존 행은 DEFAULT 0으로 채워진다. 행은 최대 약 2시간만 남으므로 데이터 이전은 없다.
 * - IDX_email_auth_email: send/verify/consume의 email 조건 DELETE·SELECT가 테이블 전체를 훑지 않게 한다.
 * 롤백: 서버를 이전 버전으로 먼저 되돌린 뒤 `migration:revert`. (새 코드가 떠 있는 채로 revert하면 Unknown column)
 */
export class AddFailedAttemptsToEmailAuth1808000000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'ALTER TABLE `email_auth` ADD `failed_attempts` INT NOT NULL DEFAULT 0',
    );
    await queryRunner.query(
      'CREATE INDEX `IDX_email_auth_email` ON `email_auth` (`email`)',
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP INDEX `IDX_email_auth_email` ON `email_auth`');
    await queryRunner.query('ALTER TABLE `email_auth` DROP COLUMN `failed_attempts`');
  }
}
```

## 검증 순서 (테스트 DB 준비 후)
1. #131 `migration:show` → `[ ] AddFailedAttemptsToEmailAuth1808000000000` 확인
2. `migration:run` → `migration:revert` → `migration:run` (AC-20 up/down/up 왕복)
3. `STRIKE_LOG_MYSQL_INT=1 npx jest --ci src/users/users.service.signup.mysql-int.spec.ts --runInBand`
   (스키마 검사·동시 가입·INSERT 실패 롤백·오답 5회 포함)
