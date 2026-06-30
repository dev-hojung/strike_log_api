# Groups 모듈

## 개요

**클럽(그룹) 도메인**을 담당하는 모듈. 사용자들이 볼링 클럽을 생성, 가입, 관리하고 클럽별 랭킹을 조회할 수 있게 지원합니다.

- 클럽 생성 신청 → 관리자 승인 플로우
- 클럽 가입 신청 → 클럽장 승인 플로우
- 클럽 리더보드 (평균 점수 기반 순위)
- 체험판 자동 관리 및 만료 알림 스케줄러
- **정기전/모임** 생성·참가자·레인배치·결과집계 (Phase 1 신규)
- **클럽 공지 링크** 필드 확장 (Phase 1 신규)

## 엔티티

| 엔티티 | 설명 |
|--------|------|
| `Group` | 클럽 정보 (이름, 설명, 커버 이미지, 구독 상태, 체험판 일정) |
| `GroupMember` | 클럽-사용자 관계 (역할: ADMIN/MEMBER, 가입 일시) |
| `GroupJoinRequest` | 클럽 가입 신청 (상태: pending/approved/rejected) |
| `GroupCreationRequest` | 클럽 생성 신청 (상태: pending/approved/rejected/cancelled, 반려 사유 기록) |
| `GroupAnnouncement` | 클럽 공지사항 (제목·본문·핀·작성자·**link_url** — Phase 1 추가) |
| `ClubEvent` | 정기전/모임 헤더 (이름·날짜·상태·배치방식·목표게임수·생성자) — **Phase 1 신규** |
| `ClubEventParticipant` | 정기전 참가자 (복합 PK event_id+user_id, 레인·팀·핸디캡) — **Phase 1 신규** |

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

### 클럽 생성 신청

| HTTP | 경로 | 설명 |
|------|------|------|
| `POST` | `/groups/creation-requests` | 클럽 생성 신청 (일반 사용자) |
| `GET` | `/groups/creation-requests/me` | 내 클럽 생성 신청 목록 |
| `GET` | `/groups/creation-requests` | 클럽 생성 신청 목록 조회 (관리자 전용) |
| `POST` | `/groups/creation-requests/:id/approve` | 클럽 생성 신청 승인 (관리자) |
| `POST` | `/groups/creation-requests/:id/reject` | 클럽 생성 신청 반려 (관리자) |
| `POST` | `/groups/creation-requests/:id/cancel` | 클럽 생성 신청 취소 (신청자) |

### 클럽 가입 신청

| HTTP | 경로 | 설명 |
|------|------|------|
| `POST` | `/groups/:id/join-requests` | 클럽 가입 신청 생성 |
| `GET` | `/groups/:id/join-requests` | 가입 신청 목록 조회 (클럽장 전용) |
| `POST` | `/groups/:id/join-requests/:requestId/approve` | 가입 신청 승인 (클럽장) |
| `POST` | `/groups/:id/join-requests/:requestId/reject` | 가입 신청 거절 (클럽장) |

### 클럽 멤버

| HTTP | 경로 | 설명 |
|------|------|------|
| `GET` | `/groups/:id/members` | 클럽 멤버 목록 조회 |
| `GET` | `/groups/:id/members-with-stats` | 클럽 멤버 목록 + 평균 점수 |
| `POST` | `/groups/:id/members/:userId/promote` | 멤버를 운영자(ADMIN)로 승격 (운영자만) |
| `DELETE` | `/groups/:id/members/:userId` | 회원 추방 (운영자만, ADMIN/본인은 차단) |
| `DELETE` | `/groups/:id/leave` | 클럽 탈퇴 (유일 ADMIN+다른 멤버 있으면 409) |
| `GET` | `/groups/me/pending-join-requests-count` | 내가 운영자인 클럽들의 pending 가입 신청 합계 (뱃지용) |

### 클럽 공지사항

| HTTP | 경로 | 설명 |
|------|------|------|
| `GET` | `/groups/:id/announcements` | 공지 목록 (멤버 전용) |
| `POST` | `/groups/:id/announcements` | 공지 작성 (운영자, link_url 포함 가능) |
| `PATCH` | `/groups/:id/announcements/:aid` | 공지 수정 (운영자, link_url 포함 가능) |
| `DELETE` | `/groups/:id/announcements/:aid` | 공지 삭제 (운영자) |

### 정기전/모임 (Phase 1 신규)

| HTTP | 경로 | 권한 | 설명 |
|------|------|------|------|
| `POST` | `/groups/:id/events` | ADMIN | 정기전 생성 |
| `GET` | `/groups/:id/events?status=` | 멤버 | 정기전 목록 (상태 필터) |
| `GET` | `/groups/:id/events/:eid` | 멤버 | 정기전 상세 (참가자·레인·팀) |
| `PATCH` | `/groups/:id/events/:eid` | ADMIN | 정기전 수정 |
| `POST` | `/groups/:id/events/:eid/complete` | ADMIN | 정기전 완료 처리 + 결과 반환 |
| `POST` | `/groups/:id/events/:eid/participants` | ADMIN | 참가자 추가 |
| `DELETE` | `/groups/:id/events/:eid/participants/:uid` | ADMIN | 참가자 제거 |
| `POST` | `/groups/:id/events/:eid/assign-lanes` | ADMIN | 레인/팀 배치 |
| `GET` | `/groups/:id/events/:eid/result` | 멤버 | 결과 집계 (참가자/팀 순위·평균) |

## 서비스 책임

### GroupsService (`src/groups/groups.service.ts`)

(기존과 동일 — 공지 create/update에 `link_url` 필드 추가)

### ClubEventsService (`src/groups/club-events.service.ts`) — Phase 1 신규

- **정기전 CRUD**: createEvent, listEvents, getEvent, updateEvent, completeEvent
- **참가자 관리**: addParticipants, removeParticipant
- **레인/팀 배치**: assignLanes (random/balanced/team 3종 알고리즘)
  - 평균 없는 신규 멤버는 클럽 평균으로 폴백
  - balanced/team: 스네이크 드래프트로 레인·팀 평균 합 균형화
- **결과 집계**: getEventResult — `games.event_id` 기반 참가자별·팀별 합계/평균/순위

### TrialReminderService

(변경 없음 — 기존 체험판 만료 알림 스케줄러)

## 마이그레이션 (Phase 1)

| 파일 | 내용 |
|------|------|
| `1798000000000-CreateClubEvents.ts` | `club_events` + `club_event_participants` 테이블 신규 생성 |
| `1799000000000-AddEventIdToGames.ts` | `games.event_id INT NULL` + 인덱스 추가 |
| `1800000000000-AddLinkUrlToAnnouncements.ts` | `group_announcements.link_url VARCHAR(500) NULL` 추가 |

> `migrationsRun: true` 설정으로 서버 기동 시 자동 적용됨. **배포 전 DB 백업 필수.**

## 권한 검증

### 정기전 (ClubEvents)
- **생성·수정·완료·참가자 추가/제거·레인배치**: `GroupRole.ADMIN` 전용 (ClubEventsService 내부 assertAdmin)
- **조회·결과**: `ClubAccessGuard` (구독 유효 멤버) — 정기전 생성과 동일 구독 게이트 적용

### 공지사항
- **작성·수정·삭제**: `GroupRole.ADMIN`
- **조회**: 클럽 멤버 (`ClubAccessGuard`)

### 인증
- 모든 엔드포인트는 Bearer 토큰 필수
- `@CurrentUser('id')` 데코레이터로 요청자 ID 추출

## D1 게임 event_id 태깅 (TODO)

정기전에서 클럽게임을 시작할 때 소켓 방 생성(`game-rooms`) 경로에 `event_id` 를 전달하고
게임 저장 시 `games.event_id` 에 기록하는 부분은 **프론트엔드 연동 시 구현** 예정.
현재는 `games.event_id` 컬럼만 추가됨(nullable). 결과 집계(`getEventResult`)는 이 컬럼을 기준으로 동작한다.

---

**참고**: 직접 클럽 가입(`POST /groups/:id/join`)은 폐기됨 (GoneException). `join-requests` 플로우 사용 필수.
