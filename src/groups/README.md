# Groups 모듈

## 개요

**클럽(그룹) 도메인**을 담당하는 모듈. 사용자들이 볼링 클럽을 생성, 가입, 관리하고 클럽별 랭킹을 조회할 수 있게 지원합니다.

- 클럽 생성 → **즉시 생성** (#206: 관리자 승인제 폐지, Discord에 생성 알림만). 승인제 시절 남은 PENDING 신청은 기존 관리자 승인·반려로 정리
- 클럽 가입 신청 → 운영진 이상 승인 플로우
- **초대 코드** → 코드 보유자는 승인 없이 즉시 가입 (1인 1클럽 정책 유지)
- **1인 1클럽 정책**: 초대 코드 가입·가입 신청뿐 아니라 **클럽 생성·(기존 PENDING) 생성 승인·가입 승인**에서도 이미 소속 클럽이 있으면 409 (#169). 승인 단계에서 막힌 신청은 PENDING으로 남고, 관리자/운영진이 기존 반려·거절로 정리한다. 플랫폼 관리자의 직접 생성(`POST /groups`)은 예외. **동시성**: 클럽 생성·생성 승인·가입 승인·초대 코드 가입은 트랜잭션 안에서 신청자 `users` row를 `FOR UPDATE`로 잠근 뒤 소속을 검사·추가하므로, 같은 사용자에 대한 요청이 동시에 와도 1건만 성공한다. 멤버 저장의 `ER_DUP_ENTRY`도 같은 409로 변환한다. **반려·거절·취소(#173 QA)**는 `status=pending` 조건부 UPDATE라, 승인이 먼저 커밋되면 승인 결과를 덮어쓰지 않는다(늦은 쪽: 가입 거절 404 / 생성 반려·취소 400, 알림 없음).
- 클럽 리더보드 (평균 점수 기반 순위)
- 체험판 자동 관리 및 만료 알림 스케줄러
- **정기전/모임** 생성·참가자·레인배치·결과집계
- **클럽 공지 링크** 필드 확장

## 권한 3단계 모델 (RBAC)

```
OWNER(클럽장) > STAFF(운영진) > MEMBER(일반멤버)
```

| 역할 | 한국어 | 인원 | 정의 |
|------|--------|------|------|
| `OWNER` | 클럽장 | **클럽당 정확히 1명** | 클럽 소유자(생성자/이양받은 자) |
| `STAFF` | 운영진 | 다수 가능 | 클럽장이 임명한 운영 보조 |
| `MEMBER` | 일반멤버 | 다수 | 기본 가입자 |

**불변식**: 모든 클럽은 항상 OWNER 정확히 1명을 가진다.

### 권한 매트릭스

| 액션 | 클럽장 | 운영진 | 일반멤버 |
|------|:------:|:------:|:--------:|
| 클럽 조회/랭킹/통계 보기 | O | O | O |
| 정기전 참가/플레이 | O | O | O |
| 가입 신청 승인/거절 | O | O | - |
| 공지 작성/수정/삭제 | O | O | - |
| 정기전 생성/배치/완료 | O | O | - |
| 클럽 정보(소개·지역·볼링장·모집) 수정 | O | O | - |
| 일반멤버 추방 | O | O | - |
| 운영진 추방 | O | - | - |
| 운영진 임명/해제 | O | - | - |
| 클럽장 이양 | O | - | - |
| 클럽 삭제 | O | - | - |

> 핵심 경계: **운영진 = 운영 업무(가입·공지·정기전·일반멤버 관리)**, **클럽장 = 인사·소유권(운영진/소유권/삭제)**. 운영진은 동급/상위를 건드릴 수 없다.

### 권한 헬퍼

| 헬퍼 | 검증 범위 | 사용 위치 |
|------|-----------|-----------|
| `assertOwner(groupId, userId)` | OWNER만 | 운영진 임명/해제, 이양 |
| `assertStaffOrAbove(groupId, userId)` | STAFF + OWNER | 가입승인, 공지, 정기전, 추방 |
| `getMembership(groupId, userId)` | 멤버십 조회 | kickMember 내부 역할 비교 |

모든 헬퍼는 `isPlatformAdmin(userId)` 바이패스를 포함.

## 엔티티

| 엔티티 | 설명 |
|--------|------|
| `Group` | 클럽 정보 (이름, 설명, 커버 이미지, 구독 상태, 체험판 일정) |
| `GroupMember` | 클럽-사용자 관계 (역할: OWNER/STAFF/MEMBER, 가입 일시) |
| `GroupJoinRequest` | 클럽 가입 신청 (상태: pending/approved/rejected) |
| `GroupCreationRequest` | 클럽 생성 신청 (상태: pending/approved/rejected/cancelled, 반려 사유 기록) |
| `GroupAnnouncement` | 클럽 공지사항 (제목·본문·핀·작성자·link_url) |
| `ClubEvent` | 정기전/모임 헤더 (이름·날짜·상태·배치방식·목표게임수·생성자) |
| `ClubEventParticipant` | 정기전 참가자 (복합 PK event_id+user_id, 레인·팀·핸디캡) |

### ClubEvent 상태 (ClubEventStatus)
`scheduled` → `in_progress` → `completed` / `cancelled`

### 레인 배치 방식 (LaneMode)
- `random`: 셔플 후 레인당 라운드로빈
- `balanced`: 평균 내림차순 → 스네이크 드래프트 (레인 평균 합 균형)
- `team`: 평균 내림차순 → 스네이크 팀 분배, `team_no` 기록

## DTO

| DTO | 설명 |
|-----|------|
| `CreateGroupDto` | 클럽 생성 (현재 비어있음, 요청 본문은 인라인 정의) |
| `UpdateGroupDto` | 클럽 수정 (미사용) |
| `CreateJoinRequestDto` | 가입 신청 생성 (user_id, 선택적 message) |
| `CreateClubEventDto` | 정기전 생성 (name, event_date, game_target?, participantUserIds?) |
| `UpdateClubEventDto` | 정기전 수정 (name?, event_date?, status?, game_target?) |
| `AssignLanesDto` | 레인/팀 배치 (mode, laneCount) |
| `AddParticipantsDto` | 참가자 추가 (userIds[]) |

## 컨트롤러 엔드포인트

### 클럽 관리

| HTTP | 경로 | 설명 |
|------|------|------|
| `POST` | `/groups` | 새 클럽 생성 (플랫폼 관리자 전용) |
| `GET` | `/groups` | 전체 클럽 목록 조회 |
| `GET` | `/groups/me` | 내가 속한 클럽 목록 조회 |
| `GET` | `/groups/:id` | 클럽 상세 정보 조회 |
| `GET` | `/groups/:id/leaderboard` | 클럽 리더보드 (평균 점수 순) |

### 클럽 생성 (#206 즉시 생성)

| HTTP | 경로 | 설명 |
|------|------|------|
| `POST` | `/groups/creation-requests` | 클럽 즉시 생성 (일반 사용자). 응답: 신청 row `status=approved`, `approved_group_id`. 409: 1인 1클럽·기존 PENDING·이름 중복·24시간 2회 초과(플랫폼 관리자 제외) |
| `GET` | `/groups/creation-requests/me` | 내 클럽 생성 신청 목록 |
| `GET` | `/groups/creation-requests` | 클럽 생성 신청 목록 조회 (관리자 전용) |
| `POST` | `/groups/creation-requests/:id/approve` | 기존 PENDING 신청 승인 (관리자) |
| `POST` | `/groups/creation-requests/:id/reject` | 클럽 생성 신청 반려 (관리자) |
| `POST` | `/groups/creation-requests/:id/cancel` | 클럽 생성 신청 취소 (신청자) |

### 클럽 가입 신청

| HTTP | 경로 | 권한 | 설명 |
|------|------|------|------|
| `POST` | `/groups/:id/join-requests` | 누구나 | 클럽 가입 신청 생성 |
| `GET` | `/groups/:id/join-requests` | STAFF+ | 가입 신청 목록 조회 |
| `POST` | `/groups/:id/join-requests/:requestId/approve` | STAFF+ | 가입 신청 승인 |
| `POST` | `/groups/:id/join-requests/:requestId/reject` | STAFF+ | 가입 신청 거절 |

### 초대 코드

| HTTP | 경로 | 권한 | 설명 |
|------|------|------|------|
| `GET` | `/groups/by-code/:code` | 누구나 | 초대 코드로 클럽 미리보기(id·이름·설명·지역·멤버수). 무효 코드 404 |
| `POST` | `/groups/join-by-code` `{ code }` | 누구나 | 초대 코드로 즉시 가입(승인 생략). 무효 404, 이미 소속 409. 반환: 가입 클럽 상세 |
| `GET` | `/groups/:id/invite-code` | STAFF+ | 클럽 초대 코드 조회(없으면 지연 발급). 반환: `{ inviteCode }` |
| `POST` | `/groups/:id/invite-code` | STAFF+ | 초대 코드 재발급(회전, 이전 코드 무효화). 반환: `{ inviteCode }` |

> **정적 라우트 순서**: `by-code/:code`·`join-by-code`는 `@Get(':id')`보다 먼저 정의됨.
> 코드는 대문자 영숫자 8자(혼동 문자 0/O/1/I/L 제외), `groups.invite_code`에 전역 유니크로 저장.

### 클럽 멤버

| HTTP | 경로 | 권한 | 설명 |
|------|------|------|------|
| `GET` | `/groups/:id/members` | 멤버 | 클럽 멤버 목록 조회 |
| `GET` | `/groups/:id/members-with-stats` | 멤버 | 클럽 멤버 목록 + 평균 점수 |
| `POST` | `/groups/:id/members/:userId/promote` | OWNER | 운영진(STAFF) 임명 |
| `DELETE` | `/groups/:id/members/:userId/staff` | OWNER | 운영진(STAFF) 해제 |
| `DELETE` | `/groups/:id/members/:userId` | STAFF+ | 회원 추방 (동급/상위 불가) |
| `POST` | `/groups/:id/transfer-ownership` | OWNER | 클럽장 이양 |
| `DELETE` | `/groups/:id/leave` | 누구나 | 클럽 탈퇴 (OWNER는 이양 후) |
| `GET` | `/groups/me/pending-join-requests-count` | 누구나 | 내가 운영진+ 인 클럽의 pending 가입 신청 합계 (뱃지용) |

### 클럽 공지사항

| HTTP | 경로 | 권한 | 설명 |
|------|------|------|------|
| `GET` | `/groups/:id/announcements` | 멤버 | 공지 목록 |
| `POST` | `/groups/:id/announcements` | STAFF+ | 공지 작성 (link_url 포함 가능) |
| `PATCH` | `/groups/:id/announcements/:aid` | STAFF+ | 공지 수정 (link_url 포함 가능) |
| `DELETE` | `/groups/:id/announcements/:aid` | STAFF+ | 공지 삭제 |

### 정기전/모임

| HTTP | 경로 | 권한 | 설명 |
|------|------|------|------|
| `POST` | `/groups/:id/events` | STAFF+ | 정기전 생성 |
| `GET` | `/groups/:id/events?status=` | 멤버 | 정기전 목록 (상태 필터) |
| `GET` | `/groups/:id/events/:eid` | 멤버 | 정기전 상세 (참가자·레인·팀) |
| `PATCH` | `/groups/:id/events/:eid` | STAFF+ | 정기전 수정 |
| `POST` | `/groups/:id/events/:eid/complete` | STAFF+ | 정기전 완료 처리 + 결과 반환 |
| `POST` | `/groups/:id/events/:eid/participants` | STAFF+ | 참가자 추가 |
| `DELETE` | `/groups/:id/events/:eid/participants/:uid` | STAFF+ | 참가자 제거 |
| `POST` | `/groups/:id/events/:eid/assign-lanes` | STAFF+ | 레인/팀 배치 |
| `GET` | `/groups/:id/events/:eid/result` | 멤버 | 결과 집계 (참가자/팀 순위·평균) |

## 서비스 책임

### GroupsService (`groups.service.ts`)

- 클럽 CRUD + 구독/체험판 관리
- **권한 헬퍼**: `getMembership`, `assertOwner`, `assertStaffOrAbove` (중앙화, ClubEventsService에서도 재사용)
- 가입 신청 승인/거절 (알림 수신자: OWNER + STAFF 전원). 승인 시 신청자가 이미 다른 클럽 소속이면 409 (#169)
- **초대 코드**: `getOrCreateInviteCode`/`rotateInviteCode`(STAFF+), `getGroupByInviteCode`(미리보기), `joinByInviteCode`(즉시 가입). 코드 생성은 혼동 없는 8자 + 충돌 재시도로 전역 유니크 보장. 즉시 가입도 1인 1클럽·중복 멤버십 검증을 거침.
- 멤버 관리: `appointStaff`(임명), `revokeStaff`(해제), `transferOwnership`(이양), `kickMember`(추방)
- 공지사항 CRUD
- 리더보드 집계

### ClubEventsService (`club-events.service.ts`)

- **정기전 CRUD**: createEvent, listEvents, getEvent, updateEvent, completeEvent
- **참가자 관리**: addParticipants, removeParticipant
- **레인/팀 배치**: assignLanes (random/balanced/team 3종 알고리즘)
  - 평균 없는 신규 멤버는 클럽 평균으로 폴백
  - balanced/team: 스네이크 드래프트로 레인·팀 평균 합 균형화
- **결과 집계**: getEventResult — `games.event_id` 기반 참가자별·팀별 합계/평균/순위
- 권한 검증은 `GroupsService.assertStaffOrAbove`에 위임

### TrialReminderService

체험판 만료 알림 스케줄러. 알림 수신자: OWNER.

### 클럽 생성 알림 (#123 → #206)

- **#206부터** `createCreationRequest`는 즉시 클럽을 만든다: 신청자 `users` 잠금 트랜잭션 안에서 소속 재검사 → 계정 체험 확인·기록(#207) → 클럽 저장 → OWNER 등록 → 신청 row `approved`(+`approved_group_id`) 저장. 하나라도 실패하면 전부 롤백.
- **#207 클럽 체험은 계정당 1회 30일**: 새 클럽의 `trial_started_at`/`trial_expires_at`은 신청자 `users.club_trial_started_at`/`club_trial_expires_at`을 그대로 물려받는다. 계정 값이 비어 있으면 생성 시점에 now/+30일을 같은 트랜잭션에서 기록한다. 그래서 클럽을 지우고(혼자 탈퇴) 다시 만들어도 만료일이 늘지 않는다. `buildGroupEntity`는 일반 유저 클럽에 30일을 새로 계산하지 않는다.
  - 계정 체험이 끝난 유저(`club_trial_expires_at <= now`): 즉시 생성은 **403** `{ code: 'club_trial_expired' }`("클럽 무료 체험(계정당 30일)이 이미 끝나 새 클럽을 만들 수 없어요…", 앱 전역 체험 만료 다이얼로그로 연결). 신청 row·24시간 카운트·Discord 알림 없음. 기존 PENDING 승인(`approveCreationRequest`)은 **409**(코드 없음, "신청자의 클럽 무료 체험이 이미 끝나 승인할 수 없습니다…"), 신청은 PENDING 유지.
  - 플랫폼 관리자는 면제(`active`, 체험값 null, 계정 체험 검사 없음). 관리자 전용 `createGroup`은 비관리자 호출 시 403.
  - 기존 클럽 데이터는 소급하지 않는다. 가입 경로(초대 코드·가입 승인)의 `ensureClubTrialStarted`, `hasActiveClubAccess`, 리마인더는 그대로.
- 커밋 뒤: 배지·체험 알림(계정 체험이 이번에 시작되면 "클럽 무료 체험 시작 🎉", 이미 진행 중이면 "클럽 무료 체험 이어서 이용 중 / {N}일 남았어요", N은 올림), 신청자에게 `CLUB_CREATION_APPROVED`("클럽 생성 완료"). 관리자 알림함(`CLUB_CREATION_REQUEST`)은 **보내지 않는다**.
- Discord: `DiscordNotifierService.notifyClubCreated` — "🎳 새 클럽 생성됨 #클럽ID", "자동 생성 · 별도 조치 필요 없음". 필드는 클럽 이름·지역·소개(200자)·생성 시각만. **멘션 없음**(`allowed_mentions.parse=[]`), 생성자 이메일·UUID·닉네임 없음, 사용자 입력은 멘션 무력화·마크다운 이스케이프. 같은 클럽 ID는 프로세스당 1회. 실패해도 생성은 201(warn 로그만).
- 남용 방지: 1인 1클럽, 클럽 이름·PENDING 신청 이름 중복 차단, **일반 유저 24시간 안 자동 생성 최대 2회**(`approved` 신청 row 기준, 플랫폼 관리자 제외).
- 플랫폼 관리자가 `POST /groups`로 직접 만든 클럽은 Discord 알림을 보내지 않는다.
- 환경변수: `DISCORD_CLUB_REQUEST_WEBHOOK_URL`(없으면 `DISCORD_INQUIRY_WEBHOOK_URL`로 대체), `DISCORD_CLUB_REQUEST_MENTION`(생성 알림에는 쓰지 않고 아래 재알림에만 사용).

### CreationRequestReminderService (`creation-request-reminder.service.ts`)

미처리 클럽 생성 신청 재알림. **매시 정각** 실행. #206 이후 새 생성은 PENDING이 생기지 않으므로 승인제 시절 남은 PENDING에만 동작한다(남은 건을 모두 정리하면 제거 검토).
- 대상: `pending` AND `created_at ≤ now-24h` AND (`admin_reminded_at` IS NULL OR `≤ now-24h`).
- **먼저 선점, 그다음 발송.** 후보마다 조건부 UPDATE(`status=pending AND admin_reminded_at 조건 그대로`)로 `admin_reminded_at = now`를 선점하고, `affected=1`인 건만 보낸다. 인스턴스가 여럿이거나 배포 중 두 프로세스가 겹쳐도 InnoDB 행 잠금으로 한 쪽만 선점에 성공해 중복 발송이 없다. 조회 직후 승인·반려된 건도 선점에서 걸러진다.
- 선점한 건으로 Discord 요약 1건(최대 10건 + "외 N건") + 관리자 알림 1건. 같은 건은 하루 최대 1회.
- Discord(실패·비활성)와 알림함 저장이 **둘 다** 실패하면 선점을 원래 값으로 되돌려 다음 정시에 재시도한다. 한쪽이라도 성공하면 선점을 유지한다(Discord 장애 동안 알림함이 매시간 쌓이는 것 방지).
- 한계: 선점과 발송 사이에 프로세스가 죽으면 그 건의 재알림은 다음 24시간 주기로 밀린다(관리자 목록에는 남음). 즉 재알림은 "최대 1회(at-most-once) + 전송 실패 시 재시도" 정책이다.
- 신청 상태는 바꾸지 않는다(자동 승인·반려 없음). 실패 시 에러 채널(`notifyError`, source=cron) 보고.

### ClubEventReminderService (`club-event-reminder.service.ts`)

정기전 사전 알림 스케줄러. **10분마다** 실행 (API 안 `0 */10 * * * *` 또는 Railway Cron 러너 매 회차 — 루트 README 「예약 작업(스케줄러)」, #564).
- `scheduled` + `reminder_sent=false` 이면서 시작이 임박한(기본 **60분 전**, 과거 grace 120분) 정기전을 스캔.
- **먼저 선점, 그다음 발송 (#564).** 조건부 UPDATE(`reminder_sent=false → true`)가 affected=1인 정기전만 **참가자(RSVP 확정자) 전원**에게 `CLUB_EVENT_REMINDER` 알림 1회 발송. API와 러너가 겹쳐 돌아도 한 쪽만 보낸다.
- 발송(참가자 조회·`createBulk`)이 실패하면 `reminder_sent=false`로 되돌리고 오류를 던진다 → Discord 오류 알림 + 다음 회차 재시도.
- 푸시 `targetId = "groupId:eventId"` → 앱에서 파싱해 정기전 상세(순위표)로 딥링크.
- TZ: `event_date`(나이브 로컬)를 서버 로컬 시각과 비교. 크론 10분 주기 여유로 경계 오차 흡수.

## 마이그레이션

| 파일 | 내용 |
|------|------|
| `1798000000000-CreateClubEvents.ts` | `club_events` + `club_event_participants` 테이블 신규 생성 |
| `1799000000000-AddEventIdToGames.ts` | `games.event_id INT NULL` + 인덱스 추가 |
| `1800000000000-AddLinkUrlToAnnouncements.ts` | `group_announcements.link_url VARCHAR(500) NULL` 추가 |
| `1801000000000-SplitGroupRoles.ts` | enum ADMIN/MEMBER → OWNER/STAFF/MEMBER 전환 + 데이터 변환 |
| `1802000000000-ClubEventDateToDatetime.ts` | `club_events.event_date` DATE → DATETIME 확장 |
| `1803000000000-AddClubEventReminder.ts` | `club_events.reminder_sent` 추가 + `notifications.type` enum에 `club_event_reminder` 확장 |
| `1804000000000-AddTeamBetMode.ts` | `game_rooms.team_mode`/`team_count` + `game_room_participants.team_no` (내기 팀전) |
| `1805000000000-AddInviteCodeToGroups.ts` | `groups.invite_code VARCHAR(12) NULL` + `UQ_groups_invite_code` 유니크 인덱스 (초대 코드) |
| `1806000000000-AddAdminRemindedAtToCreationRequests.ts` | `group_creation_requests.admin_reminded_at DATETIME(6) NULL` (미처리 신청 재알림 기록, #123) |

> `migrationsRun: true` 설정으로 서버 기동 시 자동 적용됨. **배포 전 DB 백업 필수.**

## 인증

- 모든 엔드포인트는 Bearer 토큰 필수
- `@CurrentUser('id')` 데코레이터로 요청자 ID 추출

---

**참고**: 직접 클럽 가입(`POST /groups/:id/join`)은 폐기됨 (GoneException). `join-requests` 플로우 사용 필수.
