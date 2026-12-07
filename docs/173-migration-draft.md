# #173 마이그레이션 초안: AddUniqueUserIdToGroupMembers (대표 추가 필요)

`src/migrations/`는 개발 AI가 파일을 만들 수 없는 잠금 경로라, 아래 내용을 대표가 그대로
`src/migrations/1809000000000-AddUniqueUserIdToGroupMembers.ts`로 저장한다.

> 2026-12-07 검증: 아래 코드를 저장소 밖 임시 폴더에서 `tsc --strict`로 컴파일(오류 0)하고, 가짜 QueryRunner로
> 중복 2명→오류·쓰기 0건 / 중복 0→`CREATE UNIQUE INDEX` / down(FK 인덱스 있음→DROP만, 없음→일반 인덱스 생성 후 DROP)을 확인했다. 실제 MySQL 적용은 테스트 DB 준비 후.

- 번호 1809: #171 초안(`docs/171-migration-draft.md`)이 1808을 쓴다. #171을 먼저 넣고 그 다음 번호를 쓴다.
  #171을 넣지 않는다면 번호만 바뀌어도 동작은 같다(클래스 이름의 숫자도 같이 바꾼다).
- 코드(`group-member.entity.ts`의 `@Index('UQ_group_members_user_id')`, `groups.service.ts`의 409 변환)는
  이 제약이 **없어도** 동작한다(사용자 잠금 트랜잭션이 1차 방어). 제약은 DB 단 최종 방어선이다.
- 서버는 `migrationsRun: true`라 배포 기동 시 자동 적용된다. **운영 DB에 1인 1클럽 위반 데이터가 남아 있으면
  `up`이 오류로 중단되고 서버가 뜨지 않는다** → 배포 전에 아래 "운영 데이터 확인"을 반드시 먼저 한다.

```ts
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 1인 1클럽 DB 제약: group_members.user_id 유니크 인덱스 (#173).
 *
 * - 탈퇴·추방·클럽 삭제는 실제 DELETE라(소프트 삭제 없음) 단순 UNIQUE(user_id)로 재가입이 막히지 않는다.
 * - 사전 검사: 한 사용자가 2개 이상 클럽에 소속된 행이 있으면 데이터를 건드리지 않고 중단한다.
 *   정리는 대표가 docs/173-migration-draft.md "운영 데이터 확인" 절차로 직접 한다 (자동 삭제 금지).
 * - FK(user_id → users.id)는 기존 일반 인덱스(FK_20a555…)를 계속 쓴다. down에서 FK용 인덱스가 없으면 먼저 만든다.
 * 자동 적용(migrationsRun). 배포 전 중복 확인·DB 백업 필수.
 * 롤백: `migration:revert` (서버 코드는 제약 유무와 관계없이 동작하므로 서버 되돌리기는 필요 없음).
 */
export class AddUniqueUserIdToGroupMembers1809000000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    const dup: Array<{ n: string | number }> = await queryRunner.query(
      'SELECT COUNT(*) AS n FROM (SELECT `user_id` FROM `group_members` GROUP BY `user_id` HAVING COUNT(*) > 1) t',
    );
    const n = Number(dup[0]?.n ?? 0);
    if (n > 0) {
      throw new Error(
        `[#173] group_members에 1인 1클럽 위반 사용자 ${n}명. ` +
          'docs/173-migration-draft.md의 운영 데이터 확인·정리 절차를 먼저 수행하세요. (데이터는 변경하지 않았습니다)',
      );
    }
    await queryRunner.query(
      'CREATE UNIQUE INDEX `UQ_group_members_user_id` ON `group_members` (`user_id`)',
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // FK가 쓸 user_id 선두 인덱스가 UQ 말고 없으면(스키마가 baseline과 다른 경우) 먼저 만든다.
    const others: unknown[] = await queryRunner.query(
      `SELECT DISTINCT INDEX_NAME FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'group_members'
         AND COLUMN_NAME = 'user_id' AND SEQ_IN_INDEX = 1
         AND INDEX_NAME <> 'UQ_group_members_user_id'`,
    );
    if (others.length === 0) {
      await queryRunner.query(
        'CREATE INDEX `IDX_group_members_user_id` ON `group_members` (`user_id`)',
      );
    }
    await queryRunner.query('DROP INDEX `UQ_group_members_user_id` ON `group_members`');
  }
}
```

## 검증 순서 (테스트 DB 준비 후, 개발 AI가 #131 명령으로 실행)
1. `migration:show` → `[ ] AddUniqueUserIdToGroupMembers1809000000000` 확인
2. `migration:run` → `SHOW INDEX`(통합 스펙 AC-M1이 확인) → `migration:revert` → `migration:run` (AC-M3 왕복)
3. `STRIKE_LOG_MYSQL_INT=1 npx jest --ci src/groups/groups.service.membership.mysql-int.spec.ts --runInBand`
   (시나리오 AC-T2 (a)~(e), #173 QA (f) 가입 승인·거절 동시, (g) 생성 승인·반려 동시, 각 20회. 결과 원문을 보고서에 보관)
4. AC-T3(테스트 유효성): `migration:revert`로 1809만 되돌린 상태에서 3을 다시 실행 →
   `AC-M1 스키마`와 `AC-T3 DB 제약` 2건이 **실패**해야 정상(제약이 실제로 경쟁을 막고 있다는 증거). 확인 뒤 `migration:run`.
5. AC-M2(중복 시 중단): 대표가 테스트 DB에서 1809를 revert하고 같은 user_id로 group_members 2행을 넣은 뒤
   `migration:run` → `[#173] … 위반 사용자 1명` 오류로 중단, 행 수 그대로인지 확인 → 넣은 행 삭제 후 다시 run.
   (개발 AI는 SQL 직접 실행이 금지라 대표 작업)

## 운영 데이터 확인 (대표 작업, 배포 전 필수)

**1. 중복 확인 (읽기 전용)**
```sql
SELECT gm.user_id,
       COUNT(*) AS club_count,
       GROUP_CONCAT(CONCAT(gm.group_id, ':', gm.role, ':', gm.joined_at)
                    ORDER BY gm.joined_at SEPARATOR ' | ') AS memberships
FROM group_members gm
GROUP BY gm.user_id
HAVING COUNT(*) > 1;
```
결과 0행이면 3으로 건너뛴다.

**2. 중복이 있을 때 영향 확인 (읽기 전용)**
```sql
SELECT g.id, g.name, COUNT(m.user_id) AS members, SUM(m.role = 'OWNER') AS owners
FROM `groups` g JOIN group_members m ON m.group_id = g.id
WHERE g.id IN (/* 1에서 나온 group_id */)
GROUP BY g.id, g.name;
```
정리 방침안(PRD D2, 대표 확정): ① OWNER 소속을 남긴다 ② OWNER가 아니면 `joined_at`이 가장 이른 소속을 남긴다
③ 나머지는 앱의 탈퇴·추방 또는 DELETE로 정리. 이 사용자가 OWNER인 클럽을 정리해야 하면 소유권 이양·클럽 삭제를 먼저 결정
④ 관리자·테스트 계정 중복(가능성 높음, 추정)은 운영 클럽 영향 확인 후 정리. 정리 뒤 1을 다시 실행해 0행 확인.

**3. 배포 순서**: 1이 0행 → DB 백업 → 배포(자동 적용) → 기동 로그에서
`AddUniqueUserIdToGroupMembers1809000000000` 적용 확인 → `SHOW INDEX FROM group_members`에 `UQ_group_members_user_id`(Non_unique=0).
마이그레이션 실패로 서버가 뜨지 않으면 이전 빌드로 되돌리고(이전 빌드엔 이 파일이 없음) 1부터 다시 한다.
