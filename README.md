# Strike Log API

Strike Log 앱(Flutter)의 NestJS 백엔드. 볼링 점수/시리즈/클럽/알림/배지 도메인을 제공.

## 기술 스택

- **Framework**: NestJS 11
- **Language**: TypeScript
- **ORM**: TypeORM 0.3 (마이그레이션 자동 실행 `migrationsRun: true`)
- **DB**: MySQL 8 (운영: Railway)
- **인증**: JWT (Bearer 토큰, `@Public()` 데코레이터로 무인증 라우트 지정)
- **실시간**: Socket.IO (클럽 게임 점수 공유)
- **푸시**: Firebase Admin SDK (FCM)
- **스케줄**: `@nestjs/schedule` (체험판 만료 리마인더 등)

## 디렉터리 구조

```
src/
├── main.ts                — 부트스트랩, CORS, PORT
├── app.module.ts          — TypeOrm + 모든 도메인 모듈 + 전역 JwtAuthGuard
├── data-source.ts         — TypeORM CLI(마이그레이션)용 DataSource
├── auth/                  — JwtAuthGuard, @Public, @CurrentUser
├── users/                 — 회원/프로필/인증
├── email/                 — 이메일 OTP
├── games/                 — Game·Frame·GameSeries (핵심)
├── groups/                — 클럽·멤버·가입/생성 신청·체험판
├── notifications/         — 인앱 알림 + FCM 송신 + 토큰 관리
├── badges/                — 배지 카탈로그 + 검출 + 출석 streak
├── game-rooms/            — 클럽 게임 Socket.IO 방
├── app-config/            — 최소 지원 앱 빌드 번호 공개 API (#174)
└── migrations/            — TypeORM 마이그레이션 파일
```

각 모듈에는 상세 `README.md`가 있음.

## 도메인 ERD (요약)

```mermaid
erDiagram
    users ||--o{ games : "plays"
    users ||--o{ game_series : "owns"
    games ||--o{ frames : "records"
    games }o--|| game_series : "belongs to"
    users ||--o{ group_members : "joins"
    groups ||--o{ group_members : "has"
    groups ||--o{ group_join_requests : "receives"
    users ||--o{ group_creation_requests : "submits"
    users ||--o{ notifications : "receives"
    users ||--o{ fcm_tokens : "owns"
    users ||--o{ user_badges : "earns"
```

## 빌드 & 실행

```bash
npm install
npm run start:dev          # 개발 모드 (watch + .env 로드)
npm run build && npm run start:prod
```

### 환경변수 (`.env`)

```
DB_HOST=localhost
DB_PORT=3306
DB_USERNAME=root
DB_PASSWORD=...
DB_DATABASE=strike_log
JWT_SECRET=...                  # openssl rand -base64 48
PORT=3001
SENTRY_DSN=...                  # (선택)
FIREBASE_PROJECT_ID=...
FIREBASE_CLIENT_EMAIL=...
FIREBASE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"
TYPEORM_SYNCHRONIZE=false       # 기본 false. 개발에서만 true
ADMIN_USER_IDS=...              # 플랫폼 관리자 UUID 목록(쉼표 구분)
DISCORD_ERROR_WEBHOOK_URL=...   # (선택) 서버 에러 알림 채널
DISCORD_INQUIRY_WEBHOOK_URL=... # (선택) 인앱 문의 알림 채널
DISCORD_CLUB_REQUEST_WEBHOOK_URL=...  # (선택) 클럽 생성 신청 알림 채널. 없으면 문의 채널로 대체
DISCORD_CLUB_REQUEST_MENTION=<@사용자ID>  # (선택) 클럽 신청 알림 멘션
APP_MIN_BUILD_ANDROID=0         # (선택) 최소 지원 Android 빌드 번호(versionCode). 0/없음 = 강제 업데이트 안 함 (#174)
APP_MIN_BUILD_IOS=0             # (선택) iOS용. App Store ID 확정 전까지 0 유지
```

## 마이그레이션

```bash
npm run migration:show         # 적용 상태 확인
npm run migration:run          # 실행
npm run migration:revert       # 가장 최근 1개 롤백
npm run migration:generate src/migrations/<Name>
```

NestJS 런타임에서는 `app.module.ts`의 `migrationsRun: true`로 부팅 시 자동 적용.

### 적용된 마이그레이션
1. `1776754037207-InitBaseline` — 기본 스키마 (users, games, frames, groups, group_members, notifications, fcm_tokens, email_auths)
2. `1779000000000-AddGameSeries` — `game_series` + `games.series_id/series_index`
3. `1780000000000-AddNewBestScoreNotificationType` — enum 확장
4. `1781000000000-CreateUserBadges` — `user_badges`
5. `1782000000000-AddBadgeEarnedNotificationType` — enum 확장

## API 권한 메모

- 전역 `JwtAuthGuard` 적용 → 기본 인증 필요
- `@Public()` 라우트: `/users/login`, `/users/signup`, `/users/sync`, `/email/*`, `/system-notices/active`, `/app-config/version`
- 컨트롤러에서 `@CurrentUser('id') userId: string`로 토큰의 user id 주입
- 일부 라우트(`/groups/creation-requests` 관리자, `/groups/:id/join-requests` 클럽장)는 서비스 레이어에서 권한 검증

## 최소 지원 앱 버전 (강제 업데이트, #174)

`GET /app-config/version` (인증 없음, `Cache-Control: public, max-age=60`)

```json
{ "android": { "minBuild": 0 }, "ios": { "minBuild": 0 } }
```

- 앱은 실행 시(2초 상한)와 복귀 시(1시간 경과, 강제 화면에서는 매번) 이 값을 확인하고,
  **자기 빌드 번호 < minBuild** 일 때만 닫을 수 없는 업데이트 화면을 띄운다.
- 요청 실패·시간 초과·이상한 값이면 앱은 **그냥 통과**한다(fail-open). 이 기능이 없는 구버전(빌드 ≤ 40)은 값과 무관하게 막을 수 없다.
- 값은 서버 시작 시 1회 읽는다. 정수 0~1,000,000이 아니면 0으로 처리하고 경고 로그 1회.
- 값 변경 → 서버 재시작 필요. Railway는 서비스 Variables를 바꾸면 변경 사항을 배포(Deploy)해야 반영된다(추정, 대표 확인 필요).

### 올리기 절차
1. 이 기능이 들어간 앱 버전(예: 빌드 41)이 Play에 출시되고, 대부분 사용자가 업데이트할 때까지 기다린다(Play Console 버전별 설치 수 확인).
2. Railway `APP_MIN_BUILD_ANDROID` 를 막을 경계 빌드로 설정한다. 예: 빌드 41 미만을 막으려면 `41`.
   - ⚠️ **현재 Play에 출시된 최신 빌드 번호보다 큰 값을 넣으면 모든 사용자가 막힌다.** 넣기 전 Play Console의 최신 버전 코드를 반드시 확인.
3. 재배포 후 `curl https://<운영 도메인>/app-config/version` 으로 값 확인.
4. (#171) 그 다음에 `SIGNUP_OTP_MODE=strict` 로 전환한다.

### 되돌리기 절차 (값을 잘못 넣어 사용자가 막혔을 때)
1. Railway `APP_MIN_BUILD_ANDROID` 를 `0` 으로 바꾸거나 변수를 삭제하고 재배포한다.
2. `curl` 로 `"minBuild":0` 확인. 응답 캐시는 최대 60초.
3. 앱은 강제 화면에서 백그라운드→복귀할 때마다 다시 확인하므로, 사용자가 앱을 다시 열면 바로 풀린다. 앱은 값을 기기에 저장하지 않는다.

## 출시 인프라

- Railway All-in-one (백엔드 + MySQL 같은 프로젝트)
- 도메인: `api.strikelog.xyz` (Cloudflare DNS, Railway TLS)
- 푸시: Firebase Spark
- 마이그레이션은 부팅 시 자동
