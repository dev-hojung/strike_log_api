# 예약 작업 실행 기록 테이블 `scheduled_job_runs` (#564)

Cron 러너(`src/cron-runner.ts`)가 늦거나 건너뛴 회차를 보충하고, 오래 성공하지 못한 작업을 Discord로 경고하는 데 쓰는 테이블이다.
코드(`src/scheduled-jobs/job-run-ledger.service.ts`)는 이미 들어 있다. 테이블이 없으면 러너는 경고 로그 1줄을 남기고 보조 모드로 동작한다: 정시 회차 + 매시·매일 작업은 바로 다음 회차에 1번 더(1회차 누락까지 보충), 지연 경고 없음, 하루 1번 Discord 알림 (#564 QA 3차).

**상태 (2026-12-24, #565 QA 재작업 후): 마이그레이션 파일은 아직 저장소에 없다. 테스트 DB도 접속 불가. 둘 다 대표 작업 대기.**
- #564 3차(2026-12-24): QA가 다시 마이그레이션 부재를 높음으로 지적했다. 개발 AI 권한으로는 여전히 `src/migrations/**`에 파일을 만들 수 없어, 테이블이 없을 때의 보조 모드를 보강했다(위 설명). 마이그레이션 추가와 #131 왕복 검증은 대표 확인 필요.
- #565 1차·QA 재작업(2차)에서 아래 초안을 `src/migrations/1808000000000-CreateScheduledJobRuns.ts`로 쓰려 했으나 두 번 모두 `File is in a directory that is denied by your permission settings.`로 거부됐다. 2차의 업무 실행 경계(R2, `service_edit`, owned paths에 이 경로 포함)와 개발 AI 권한 설정(`src/migrations/**` 쓰기 금지, #131 잠금)이 서로 맞지 않는다. 쉘 우회는 금지라 시도하지 않았다. 초안은 그대로 유효하다.
- 초안과 코드 대조는 끝났다. 열 9개가 `job-run-ledger.service.ts:41-42`의 SELECT와 같고, 2장 SQL도 `:85-92`·`:109-113`·`:119`·`:129`와 같다.
- #131 고정 명령 `migration:show`를 1차·2차 모두 실행했고, 두 번 다 `ER_ACCESS_DENIED_ERROR (1045) Access denied for user 'strike_log_test'@'localhost' (using password: NO)`로 실패했다. 로컬 MySQL(클라이언트 9.6.0)은 핸드셰이크에 응답하므로 떠 있지만, 테스트 계정이나 DB가 없다. 그래서 왕복 검증과 2장 SQL 확인은 아직 하지 못했다.
- 운영 반영 전이다. #564 Promote와 함께 대표 승인 후에 반영한다.

개발 AI는 `src/migrations/**`에 새 파일을 만들 수 없어서 아래에 초안만 둔다.

## 1. 마이그레이션 초안

파일: `src/migrations/1808000000000-CreateScheduledJobRuns.ts`

```ts
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 예약 작업 실행 기록 테이블 (#564).
 *
 * 새 테이블만 추가한다(기존 테이블 변경 없음). Cron 러너만 읽고 쓰며 API는 쓰지 않는다.
 * 시각은 epoch ms(BIGINT)라 서버·DB 시간대와 관계없이 비교한다.
 * 롤백(`npm run migration:revert`) → DROP TABLE. 러너는 테이블이 없으면 보조 모드(1회차 누락까지 보충)로 돌아간다.
 */
export class CreateScheduledJobRuns1808000000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE \`scheduled_job_runs\` (
        \`job_id\` VARCHAR(64) NOT NULL,
        \`last_due_slot_ms\` BIGINT NULL,
        \`attempts_for_due_slot\` INT NOT NULL DEFAULT 0,
        \`last_success_slot_ms\` BIGINT NULL,
        \`last_started_at_ms\` BIGINT NULL,
        \`last_success_at_ms\` BIGINT NULL,
        \`last_error\` VARCHAR(500) NULL,
        \`last_alerted_at_ms\` BIGINT NULL,
        \`created_at_ms\` BIGINT NOT NULL,
        PRIMARY KEY (\`job_id\`)
      ) ENGINE=InnoDB
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE \`scheduled_job_runs\``);
  }
}
```

| 열 | 뜻 |
|---|---|
| `job_id` | 작업 id (`job-schedule.ts`의 `ScheduledJobId`) |
| `last_due_slot_ms` | 마지막으로 시도한 정시 회차 (보충 실행이면 원래 회차) |
| `attempts_for_due_slot` | 그 회차를 몇 번 시도했는지 (최대 3번) |
| `last_success_slot_ms` | 마지막으로 성공한 회차 — 보충 판정 기준 |
| `last_started_at_ms`·`last_success_at_ms` | 실제 시작·성공 시각 — 지연 경고 기준 |
| `last_error` | 마지막 실패 메시지 (500자, 성공하면 NULL) |
| `last_alerted_at_ms` | 마지막 지연 경고 시각 (6시간 쿨다운) |
| `created_at_ms` | 행이 처음 생긴 시각 (한 번도 성공하지 못한 작업의 지연 판정 기준) |

## 2. 러너가 쓰는 SQL (job-run-ledger.service.ts)

```sql
-- 실행 시작: 같은 회차 재시도면 attempts+1, 새 회차면 1.
-- ON DUPLICATE KEY UPDATE는 왼쪽부터 적용되므로 attempts를 last_due_slot_ms보다 먼저 계산한다.
INSERT INTO scheduled_job_runs (job_id, last_due_slot_ms, attempts_for_due_slot, last_started_at_ms, created_at_ms)
VALUES (?, ?, 1, ?, ?)
ON DUPLICATE KEY UPDATE
  attempts_for_due_slot = IF(last_due_slot_ms <=> VALUES(last_due_slot_ms), attempts_for_due_slot + 1, 1),
  last_due_slot_ms = VALUES(last_due_slot_ms),
  last_started_at_ms = VALUES(last_started_at_ms);

-- 성공: 마지막 성공 회차는 올리기만 한다
UPDATE scheduled_job_runs SET last_success_slot_ms = GREATEST(COALESCE(last_success_slot_ms, 0), ?),
       last_success_at_ms = ?, last_error = NULL WHERE job_id = ?;

-- 실패
UPDATE scheduled_job_runs SET last_error = ? WHERE job_id = ?;

-- 지연 경고 후
UPDATE scheduled_job_runs SET last_alerted_at_ms = ? WHERE job_id IN (?, ...);
```

`VALUES()` 함수는 MySQL 8.0.20부터 "deprecated" 경고가 나지만 8.x·9.x에서 동작한다(추정, 실제 DB 확인 필요). 로컬 테스트 DB 서버는 MySQL 9.6이다(클라이언트 `mysql Ver 9.6.0` 기준, 서버 `SELECT VERSION()`은 미확인). 운영 Railway MySQL 버전도 아직 확인하지 않았다.

## 3. 반영 절차 (대표)

| 단계 | 상태 (2026-12-24, #565 QA 재작업 후) |
|---|---|
| 1. 위 초안을 `src/migrations/1808000000000-CreateScheduledJobRuns.ts`로 추가 | **대표 작업 대기.** 개발 AI가 1차·2차 모두 이 경로에 쓰려 했으나 권한 설정이 거부했다. 대표가 직접 추가하거나, 이 파일 1개만 쓸 수 있게 권한을 열어 줘야 한다. |
| 2. #131 테스트 DB 왕복 검증: `migration:show` → `migration:run` → (테이블 확인) → `migration:revert` → (삭제 확인) → `migration:run` (개발 지침의 3개 고정 명령) | **대표 작업 대기(테스트 DB 준비).** `migration:show`가 두 번 모두 `Access denied for user 'strike_log_test'@'localhost' (using password: NO)`로 실패했다. 준비가 끝나면 개발 AI가 실행하고 출력 원문을 남긴다. |
| 3. 테스트 DB에서 2장 SQL을 실행해 `attempts_for_due_slot` 확인 (같은 회차 재시도 2·3, 새 회차 1, `GREATEST`, `<=>` NULL, `SHOW WARNINGS`) | **대표 작업 대기.** 지침상 SQL 직접 조회는 대표가 한다. 아래 3-1장 스크립트를 위에서부터 그대로 실행하고, 단계별 SELECT 결과를 기대값 표와 비교한다. |
| 4. Promote → API 부팅 때 자동 적용 (`migrationsRun: true`). 러너 다음 실행 로그가 `ledger=on`이면 끝 | 운영 반영 전. #564 Promote와 함께 대표 승인 후에 한다. |

**테스트 DB 준비 (대표, 로컬 root로 실행)**

```sql
CREATE DATABASE IF NOT EXISTS strike_log_test;
-- 접속 호스트는 로컬 2개만 만든다. '%'(모든 호스트) 계정은 만들지 않는다.
CREATE USER IF NOT EXISTS 'strike_log_test'@'localhost' IDENTIFIED BY '';
CREATE USER IF NOT EXISTS 'strike_log_test'@'127.0.0.1' IDENTIFIED BY '';
-- 권한은 이 DB에만 준다. *.* 권한, GRANT OPTION은 주지 않는다.
GRANT ALL ON strike_log_test.* TO 'strike_log_test'@'localhost', 'strike_log_test'@'127.0.0.1';
SHOW GRANTS FOR 'strike_log_test'@'localhost';
```

- **빈 비밀번호를 쓰는 이유와 위험 줄이기 (QA #565 낮음 항목):** 개발 AI가 실행할 수 있는 접속 설정은 `src/migration-test-data-source.ts`(#131 잠금)에 `host: '127.0.0.1'`, `username: 'strike_log_test'`, `password: ''`로 고정돼 있다. 그래서 임시 비밀번호나 소켓 인증(`auth_socket`)으로 바꾸려면 이 잠금 파일을 고쳐야 하고, 그건 대표 확인 대상이다. 빈 비밀번호를 쓰는 동안에는 아래를 지킨다.
  - 이 블록을 운영 DB(Railway)나 다른 서버의 MySQL에서 실행하지 않는다. 로컬 Mac의 Homebrew MySQL에서만 실행한다.
  - 로컬 MySQL이 외부에서 접속되지 않게 한다. `SHOW VARIABLES LIKE 'bind_address';`가 `127.0.0.1`인지 확인한다. Homebrew 기본 설정은 `127.0.0.1`로 알려져 있다(추정).
  - 이 DB에는 운영 데이터를 복사하지 않는다. 시험 행만 넣는다.
  - 테스트가 끝나면 필요할 때 `DROP USER 'strike_log_test'@'localhost', 'strike_log_test'@'127.0.0.1';`로 지운다.
- 빈 DB에서 시작하면 첫 `migration:run`이 1776(InitBaseline)부터 1808까지 31개를 모두 적용한다.

### 3-1. 2장 SQL 확인용 스크립트 (테스트 DB `strike_log_test`, 1808 적용 후)

모든 단계를 완전한 SQL로 적었다. `mysql -h 127.0.0.1 -u strike_log_test strike_log_test`로 접속해 위에서부터 그대로 붙여 넣으면 된다. 각 단계 뒤의 SELECT가 기대값 표의 값과 같아야 한다. 시험 행 `job_id`는 실제 작업 id(`job-schedule.ts`)와 겹치지 않는 `qa-565-test`다.

```sql
SELECT VERSION();
DELETE FROM scheduled_job_runs WHERE job_id = 'qa-565-test';  -- 이전 시험 잔여물 정리

-- S1 첫 시작(due=A=1000, started=11) → 새 행, attempts=1, created_at_ms=11
INSERT INTO scheduled_job_runs (job_id, last_due_slot_ms, attempts_for_due_slot, last_started_at_ms, created_at_ms)
VALUES ('qa-565-test', 1000, 1, 11, 11)
ON DUPLICATE KEY UPDATE
  attempts_for_due_slot = IF(last_due_slot_ms <=> VALUES(last_due_slot_ms), attempts_for_due_slot + 1, 1),
  last_due_slot_ms = VALUES(last_due_slot_ms),
  last_started_at_ms = VALUES(last_started_at_ms);
SELECT 'S1' AS step, last_due_slot_ms, attempts_for_due_slot, last_started_at_ms, created_at_ms FROM scheduled_job_runs WHERE job_id = 'qa-565-test';

-- S2 같은 회차 재시도(due=1000, started=12) → attempts=2, created_at_ms=11 유지
INSERT INTO scheduled_job_runs (job_id, last_due_slot_ms, attempts_for_due_slot, last_started_at_ms, created_at_ms)
VALUES ('qa-565-test', 1000, 1, 12, 12)
ON DUPLICATE KEY UPDATE
  attempts_for_due_slot = IF(last_due_slot_ms <=> VALUES(last_due_slot_ms), attempts_for_due_slot + 1, 1),
  last_due_slot_ms = VALUES(last_due_slot_ms),
  last_started_at_ms = VALUES(last_started_at_ms);
SHOW WARNINGS;  -- VALUES() deprecated 경고(1287) 여부 기록
SELECT 'S2' AS step, last_due_slot_ms, attempts_for_due_slot, last_started_at_ms, created_at_ms FROM scheduled_job_runs WHERE job_id = 'qa-565-test';

-- S3 같은 회차 한 번 더(due=1000, started=13) → attempts=3
INSERT INTO scheduled_job_runs (job_id, last_due_slot_ms, attempts_for_due_slot, last_started_at_ms, created_at_ms)
VALUES ('qa-565-test', 1000, 1, 13, 13)
ON DUPLICATE KEY UPDATE
  attempts_for_due_slot = IF(last_due_slot_ms <=> VALUES(last_due_slot_ms), attempts_for_due_slot + 1, 1),
  last_due_slot_ms = VALUES(last_due_slot_ms),
  last_started_at_ms = VALUES(last_started_at_ms);
SELECT 'S3' AS step, last_due_slot_ms, attempts_for_due_slot, last_started_at_ms, created_at_ms FROM scheduled_job_runs WHERE job_id = 'qa-565-test';

-- S4 새 회차(due=B=2000, started=14) → attempts=1, last_due_slot_ms=2000
--    (attempts 식이 last_due_slot_ms 갱신보다 먼저 계산되는지 = 왼쪽부터 적용 확인)
INSERT INTO scheduled_job_runs (job_id, last_due_slot_ms, attempts_for_due_slot, last_started_at_ms, created_at_ms)
VALUES ('qa-565-test', 2000, 1, 14, 14)
ON DUPLICATE KEY UPDATE
  attempts_for_due_slot = IF(last_due_slot_ms <=> VALUES(last_due_slot_ms), attempts_for_due_slot + 1, 1),
  last_due_slot_ms = VALUES(last_due_slot_ms),
  last_started_at_ms = VALUES(last_started_at_ms);
SELECT 'S4' AS step, last_due_slot_ms, attempts_for_due_slot, last_started_at_ms, created_at_ms FROM scheduled_job_runs WHERE job_id = 'qa-565-test';

-- S5 성공(slot=2000) 다음 늦게 도착한 성공(slot=1000) → last_success_slot_ms=2000 유지, last_error=NULL
UPDATE scheduled_job_runs SET last_success_slot_ms = GREATEST(COALESCE(last_success_slot_ms, 0), 2000), last_success_at_ms = 15, last_error = NULL WHERE job_id = 'qa-565-test';
SELECT 'S5a' AS step, last_success_slot_ms, last_success_at_ms, last_error FROM scheduled_job_runs WHERE job_id = 'qa-565-test';
UPDATE scheduled_job_runs SET last_success_slot_ms = GREATEST(COALESCE(last_success_slot_ms, 0), 1000), last_success_at_ms = 16, last_error = NULL WHERE job_id = 'qa-565-test';
SELECT 'S5b' AS step, last_success_slot_ms, last_success_at_ms, last_error FROM scheduled_job_runs WHERE job_id = 'qa-565-test';

-- S6 실패 기록 → last_error 설정 (500자 자르기는 코드 MAX_ERROR_LEN 담당이라 짧은 문자열로 확인)
UPDATE scheduled_job_runs SET last_error = 'qa-565 failure' WHERE job_id = 'qa-565-test';
SELECT 'S6' AS step, last_error, last_success_slot_ms FROM scheduled_job_runs WHERE job_id = 'qa-565-test';

-- S7 NULL 회차: last_due_slot_ms를 NULL로 맞춘 뒤 due=NULL로 시작 → <=>가 NULL끼리 같다고 보므로 attempts 1→2
--    (코드는 NULL due를 보내지 않으므로 기록용, 추정)
UPDATE scheduled_job_runs SET last_due_slot_ms = NULL, attempts_for_due_slot = 1 WHERE job_id = 'qa-565-test';
INSERT INTO scheduled_job_runs (job_id, last_due_slot_ms, attempts_for_due_slot, last_started_at_ms, created_at_ms)
VALUES ('qa-565-test', NULL, 1, 18, 18)
ON DUPLICATE KEY UPDATE
  attempts_for_due_slot = IF(last_due_slot_ms <=> VALUES(last_due_slot_ms), attempts_for_due_slot + 1, 1),
  last_due_slot_ms = VALUES(last_due_slot_ms),
  last_started_at_ms = VALUES(last_started_at_ms);
SELECT 'S7' AS step, last_due_slot_ms, attempts_for_due_slot, last_started_at_ms FROM scheduled_job_runs WHERE job_id = 'qa-565-test';

-- S8 지연 경고 기록 → last_alerted_at_ms=17
UPDATE scheduled_job_runs SET last_alerted_at_ms = 17 WHERE job_id IN ('qa-565-test');
SELECT 'S8' AS step, last_alerted_at_ms FROM scheduled_job_runs WHERE job_id = 'qa-565-test';

-- 전체 행 확인 후 정리 (정리 뒤 0행이어야 함)
SELECT * FROM scheduled_job_runs WHERE job_id = 'qa-565-test';
DELETE FROM scheduled_job_runs WHERE job_id = 'qa-565-test';
SELECT COUNT(*) AS remaining FROM scheduled_job_runs WHERE job_id = 'qa-565-test';
```

| 단계 | 기대값 | 판정 |
|---|---|---|
| S1 | `last_due_slot_ms=1000`, `attempts=1`, `last_started_at_ms=11`, `created_at_ms=11` | 필수 |
| S2 | `1000`, `attempts=2`, `12`, `created_at_ms=11`(그대로) | 필수 |
| S3 | `1000`, `attempts=3`, `13`, `11` | 필수 |
| S4 | `2000`, `attempts=1`, `14`, `11` | 필수 |
| S5a / S5b | `last_success_slot_ms=2000`(두 번 모두), `last_success_at_ms` 15 → 16, `last_error=NULL` | 필수 |
| S6 | `last_error='qa-565 failure'`, `last_success_slot_ms=2000` | 기록 |
| S7 | `last_due_slot_ms=NULL`, `attempts=2`, `18` | 기록 |
| S8 | `last_alerted_at_ms=17` | 기록 |
| 정리 | `remaining=0` | 필수 |
| `SHOW WARNINGS`(S2 직후) | 비어 있거나 1287(`'VALUES function' is deprecated ...`) 경고만 있으면 합격. Error 행이면 불합격 | 필수 |

`SELECT VERSION()` 결과와 위 SELECT 결과를 그대로 업무 결과물에 붙인다.

## 4. 기록 기반 디스패치 규칙 (요약)

- 회차 = (시작 시각 + 1분)을 10분 단위로 내림.
- 작업마다 보충 범위(매 회차 0, 매시 50분, 매일 6시간) 안에서 가장 최근의 정시 회차 `due`를 구한다.
- `last_success_slot_ms ≥ due` → 건너뜀 (이미 성공).
- `last_due_slot_ms = due`이고 `attempts_for_due_slot ≥ 3` → 건너뜀 (다음 정시 회차까지 대기).
- 그 밖에는 실행. 기록 행이 없으면 처음 실행으로 보고 실행한다 (모든 작업은 여러 번 돌아도 안전 — README 작업 표).
- 테스트: `src/scheduled-jobs/job-schedule.spec.ts` 「planDispatch」 (6·9분 지연 하루 시뮬레이션, 3회차마다 1번 SKIPPED, 같은 회차 이중 실행, 재시도 상한, 보충 범위).
