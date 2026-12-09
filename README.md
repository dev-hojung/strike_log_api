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
npm run start:dev          # 개발 모드 (NODE_ENV=development, watch + .env 로드)
npm run build && npm run start:prod   # 운영 모드 (NODE_ENV=production)
```

> ⚠️ `npm run start`(= `nest start`)는 `NODE_ENV`를 넣지 않는다. 그래서 로컬에서도 **운영 모드**로 동작한다(OTP 콘솔 출력·Swagger·synchronize 꺼짐). 개발은 `start:dev`를 쓴다.

### `NODE_ENV`와 개발 모드 동작 (#246, fail-closed)

`NODE_ENV`가 **정확히 `development` 또는 `test`일 때만** 개발 동작을 켠다. 값이 없거나, 빈 값이거나, `production`이거나, 그 밖의 값(`staging`, `Production`, 공백 포함 등)이면 **운영으로 취급**한다. 판정은 `src/common/runtime-env.ts`(`isDevLike()`) 하나로만 한다. 다른 파일에서 `process.env.NODE_ENV`를 직접 비교하지 않는다.

| 동작 | development·test | 그 밖 (미설정 포함) |
|---|---|---|
| OTP 원문·이메일 콘솔 출력 (`[Email Auth OTP/…]`) | 출력 | 출력 안 함 |
| 인증 로그(verify-otp·Resend 실패)의 이메일 | 원문 | `bo***@gmail.com` 형태로 마스킹 |
| `POST /email/send-otp` Resend 오류·예외 (#247) | 성공 응답 + 콘솔 OTP(행 유지) | `503 OTP_DELIVERY_FAILED` + 새 행 삭제 + Discord 알림(10분 묶음) |
| `TYPEORM_SYNCHRONIZE=true` 적용 / `schema` 로그 | 적용 | 항상 꺼짐 |
| Swagger(`/api`) | 열림 | 404 |
| `.env.<NODE_ENV>(.local)` 파일 로드 | 그 값의 파일 | 미설정이면 `.env.local`, `.env`만 |

- `NODE_ENV`가 없거나 오타값이어도 서버는 멈추지 않는다. 운영 모드로 뜨면서 `[env] NODE_ENV=unset → production 모드로 동작` 경고 1줄을 남기고, 부팅 로그·Discord 부팅 알림에 `production (NODE_ENV unset)`으로 표시한다.
- 운영(Railway)에는 `NODE_ENV=production`을 명시해 두는 것을 권장한다(경고 로그가 사라진다).

### 환경변수 (`.env`)

```
NODE_ENV=development            # development|test만 개발 동작. 없음·기타 값은 운영 취급. 운영은 production
MYSQLHOST=localhost
MYSQLPORT=3306
MYSQLUSER=root
MYSQLPASSWORD=...
MYSQLDATABASE=strike_log
JWT_SECRET=...                  # openssl rand -base64 48
PORT=3001
SENTRY_DSN=...                  # (선택)
FIREBASE_PROJECT_ID=...
FIREBASE_CLIENT_EMAIL=...
FIREBASE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"
TYPEORM_SYNCHRONIZE=false       # 기본 false. NODE_ENV=development|test일 때만 true가 적용됨
ADMIN_USER_IDS=...              # 플랫폼 관리자 UUID 목록(쉼표 구분)
DISCORD_ERROR_WEBHOOK_URL=...   # (선택) 서버 에러 알림 채널
DISCORD_INQUIRY_WEBHOOK_URL=... # (선택) 인앱 문의 알림 채널
DISCORD_CLUB_REQUEST_WEBHOOK_URL=...  # (선택) 클럽 생성 신청 알림 채널. 없으면 문의 채널로 대체
DISCORD_CLUB_REQUEST_MENTION=<@사용자ID>  # (선택) 클럽 신청 알림 멘션
APP_MIN_BUILD_ANDROID=0         # (선택) 최소 지원 Android 빌드 번호(versionCode). 0/없음 = 강제 업데이트 안 함 (#174)
APP_MIN_BUILD_IOS=0             # (선택) 최소 지원 iOS 빌드 번호(CFBundleVersion = pubspec +N). iOS 출시됨(App Store id6782319771). 올리기 전 아래 "iOS 올리기 조건" 확인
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
`src/migrations/`의 파일 전체가 적용 대상이다 (목록은 폴더를 참고). 2026-12-08 기준 30개이며 첫 파일은 `1776754037207-InitBaseline`, 마지막 파일은 `1807000000000-CreateAuthSessions`이다. 적용 기록은 DB의 `typeorm_migrations` 테이블에 남는다.

- 부팅 실패 처리: DB 연결·마이그레이션 실패는 `NestFactory.create` 안에서 Nest가 exit 1로 종료한다. 그 밖의 부팅 실패(포트 충돌, 라이프사이클 훅, Swagger 문서 생성(dev·test만) 등)는 `main.ts`의 catch에서 `process.exit(1)`로 종료한다. 두 경우 모두 Railway에서 크래시로 보인다.
- Swagger(`/api`, `/api-json`, `/api-yaml`)는 `NODE_ENV`가 `development`·`test`일 때만 등록된다(`npm run start:dev`). `production`·값 없음·그 밖의 값이면 등록하지 않아 404다(fail-closed). 운영 헬스체크는 `/health`를 쓴다.
- 부팅에 성공하면 `[migrations] last=<마지막 마이그레이션 이름>` 1줄이 로그에 찍힌다. 조회에 실패하면 `[migrations] last=unknown` warn만 남기고 서버는 계속 동작한다.

### 운영 적용 확인 (대표, 조회만)
운영 로그(`logging=['error','warn']`)에는 마이그레이션 성공 메시지가 찍히지 않는다. 성공 줄이 없는 것은 정상이다.
1. Railway › strike_log_api › Deployments에서 최신 배포가 Active(성공)인지, 커밋 SHA가 의도한 것인지 확인한다.
2. 배포 로그에 `Migrations failed`, `Migration "` … `failed`, `QueryFailedError`, `ER_`, `Unable to connect to the database`, `Error starting server` 줄이 없는지 확인한다. `[migrations] last=…` 줄이 있으면 이름이 최신 파일과 같은지 본다.
3. `GET /health`가 200인지 확인한다.
4. 운영 DB 콘솔에서 아래 SQL을 실행한다 (SELECT만).
   ```sql
   SELECT COUNT(*) AS cnt, MAX(timestamp) AS last_ts FROM typeorm_migrations;
   SELECT name FROM typeorm_migrations ORDER BY timestamp DESC LIMIT 3;
   ```
   - 기대값: `cnt` = `src/migrations/` 파일 수, `last_ts`·마지막 이름 = 가장 최신 파일 (2026-12-08 기준 30 / `1807000000000` / `CreateAuthSessions1807000000000`).
   - `cnt`가 더 작으면 배포 커밋이 예상보다 오래됐거나 적용에 실패한 것이다. 1번 SHA와 2번 로그를 함께 확인한다.
5. 결과(숫자 2개, 이름 3개)를 업무 댓글로 남긴다. 접속 URL이나 비밀번호는 붙이지 않는다.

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

#### iOS 올리기 조건 (`APP_MIN_BUILD_IOS`, #205)
iOS는 App Store에 출시되어 있다(`com.strikelog.bowling`, id6782319771). 업데이트 버튼이 여는 링크는 앱 빌드에 들어간 상수(`strike_log_app` `StoreUrls.appStore`)이고 서버에서 받지 않는다.
1. `StoreUrls.appStore`가 채워진 iOS 빌드(이하 X, 빌드 번호 확인 필요)가 **App Store에 출시**되어야 한다. 저장소 값만 채워진 상태로는 부족하다.
2. App Store Connect에서 대부분 사용자가 X 이상으로 업데이트했는지 확인한 뒤 올린다.
   - ⚠️ 이 기능이 있지만 링크가 비어 있는 iOS 빌드(41 이상 X 미만)가 있다면, 차단될 때 앱 안에서 빠져나갈 수 없다(버튼을 눌러도 스낵바만 뜸). App Store 앱에서 직접 업데이트하는 방법뿐이다(추정).
   - ⚠️ **App Store에 출시된 최신 iOS 빌드 번호보다 큰 값을 넣으면 모든 iOS 사용자가 막힌다.** 넣기 전 App Store Connect의 최신 빌드 번호를 반드시 확인.
3. 반영은 Android와 같다: Railway `APP_MIN_BUILD_IOS` 변경 → 재배포 → `curl` 로 `"ios":{"minBuild":...}` 확인. 되돌릴 때도 아래 절차에서 변수 이름만 `APP_MIN_BUILD_IOS` 로 바꿔 따른다.

### 되돌리기 절차 (값을 잘못 넣어 사용자가 막혔을 때)
1. Railway `APP_MIN_BUILD_ANDROID` 를 `0` 으로 바꾸거나 변수를 삭제하고 재배포한다.
2. `curl` 로 `"minBuild":0` 확인. 응답 캐시는 최대 60초.
3. 앱은 강제 화면에서 백그라운드→복귀할 때마다 다시 확인하므로, 사용자가 앱을 다시 열면 바로 풀린다. 앱은 값을 기기에 저장하지 않는다.

## 출시 인프라

- Railway All-in-one (백엔드 + MySQL 같은 프로젝트)
- 도메인: `api.strikelog.xyz` (Cloudflare DNS, Railway TLS)
- 푸시: Firebase Spark
- 마이그레이션은 부팅 시 자동
- **배포 브랜치: `production`** (#189). `main` push는 운영에 배포되지 않는다. 운영 반영은 아래 "배포·롤백" 절차로만 한다.
- 헬스 체크: `GET /health` (Railway Healthcheck Path)

## 배포·롤백 (#189)

### 브랜치 역할
| 브랜치 | 역할 | 운영 배포 |
|---|---|---|
| `main` | 통합 브랜치. ai-company 승인 시 자동 push 대상 | ❌ (CI만 실행) |
| `production` | 운영 브랜치. Railway가 이 브랜치만 본다 | ✅ |

### 평소 운영 반영 (Promote)
1. `main`의 CI(Actions › CI: 타입 검사·테스트·빌드)가 초록색인지 확인한다.
2. GitHub › Actions › **Promote to production** › Run workflow (Branch: `main`).
   - `sha` 입력: 반영할 커밋. 비우면 main 최신.
3. 워크플로가 순서대로 검사한다. 하나라도 걸리면 production은 바뀌지 않는다.
   - sha가 main에 포함된 커밋인지
   - production 브랜치가 있는지, fast-forward가 가능한지 (force push 안 함)
   - 반영 범위에 `.github/workflows/` 변경이 있는지 → 있으면 중단하고 "직접 push" 안내 (GitHub 기본 토큰 제한)
   - 해당 sha의 CI 성공 기록
4. 실행 결과 Summary에서 **포함된 커밋**과 **⚠️ 마이그레이션 목록**을 확인한다.
5. production이 옮겨지면 Railway가 빌드 → 부팅(마이그레이션 자동 적용) → `/health` 확인 후 트래픽을 넘긴다.
6. `curl https://api.strikelog.xyz/health` 로 확인한다.

### 직접 반영 (워크플로 파일이 바뀐 경우·긴급)
```bash
git fetch origin
git push origin <sha>:refs/heads/production   # force(-f) 금지
```
- 이 push에서는 CI가 production에서 자동으로 돈다. Railway "Wait for CI"가 켜져 있으면 CI 실패 시 배포되지 않는다.

### 롤백 — 코드만 문제일 때
1. Railway › 서비스 › Deployments에서 직전 성공 배포를 Redeploy(또는 Rollback)한다 (추정: Railway 기본 기능).
   - 참고: Redeploy 후 "Wait for CI" 설정이 꺼진다는 사용자 보고가 있다 (추정). 롤백 뒤 설정을 다시 확인한다.
2. main에 수정 커밋 → CI 성공 → Promote.
3. production 브랜치는 되감지 않는다. 다음 Promote가 fast-forward로 이어 간다.

### 롤백 — 마이그레이션 문제일 때
- 코드 롤백만으로는 스키마가 돌아가지 않는다. 이전 코드가 새 스키마에서 동작하는지 먼저 판단한다.
- 우선 **되돌리는 마이그레이션을 새로 만들어 앞으로 반영(forward fix)** 한다.
- 운영 DB에서 `migration:revert`를 실행하는 일은 **대표만** 한다 (운영 DB 접속 정보 필요, 개발팀 금지).

### 마이그레이션 정책
- 부팅 시 자동 적용(`migrationsRun: true`)을 유지한다. 운영 `synchronize`는 꺼져 있다(`app.module.ts`).
- 배포 중에는 이전 서버와 구버전 앱이 함께 존재한다. 그래서 **확장 → 앱 전환 → 정리** 순서로 나눈다.
  - 컬럼·테이블 추가(nullable 또는 기본값) → 코드가 새 구조를 쓰게 반영 → 다음 배포에서 옛 컬럼 삭제
  - 컬럼·테이블 삭제, 이름 변경, NOT NULL 추가를 한 번에 하지 않는다.
- 이미 운영에 적용된 마이그레이션 파일은 고치거나 지우지 않는다 (Promote Summary에 "기존 파일 변경·삭제"로 표시됨).

### 마이그레이션 포함 배포 체크리스트 (Promote Summary에 ⚠️가 뜨면)
- [ ] 각 마이그레이션의 `down()`이 있고, 로컬 테스트 DB에서 run → revert → run 왕복을 확인했다 (#131 절차)
- [ ] 이전 서버 코드가 새 스키마에서도 동작한다 (확장만 하는 변경인가)
- [ ] Railway MySQL 백업(스냅샷)이 최근 것으로 있다 (대표 확인, 백업 기능 범위는 추정)
- [ ] 사용자가 적은 시간대에 반영한다
- [ ] 반영 후 `/health` 200, Railway 로그에 마이그레이션 오류가 없다 + `typeorm_migrations` 조회로 적용 확인 (위 "운영 적용 확인" 절)
