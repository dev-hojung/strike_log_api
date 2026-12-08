# Users 모듈

회원 도메인을 담당하는 NestJS 모듈입니다. 회원가입, 로그인, JWT 토큰 발급, 프로필 관리, 비밀번호 변경 등의 기능을 제공합니다.

## 개요

- 이메일/비밀번호 기반 회원가입 및 로그인
- JWT 토큰 발급 및 인증 통합 (AuthModule)
- 소셜 로그인 후 사용자 동기화 (Supabase Auth)
- 프로필 정보 조회 및 수정
- 비밀번호 변경 (bcrypt 해싱 사용)
- 관리자/본인만 접근 가능하도록 권한 검증

## 엔티티

| 이름 | 설명 |
|------|------|
| `User` (`src/users/entities/user.entity.ts`) | 사용자 정보를 저장하는 메인 엔티티. UUID ID, 이메일(unique), 해싱된 비밀번호, 닉네임, 전화번호, 프로필 이미지 URL 포함 |

## DTO

| 이름 | 설명 |
|------|------|
| `LoginUserDto` (`src/users/dto/login-user.dto.ts`) | 로그인 요청 시 email, password를 받음 |
| `CreateUserDto` (`src/users/dto/create-user.dto.ts`) | 비어있는 DTO (현재 미사용) |
| `UpdateUserDto` (`src/users/dto/update-user.dto.ts`) | CreateUserDto의 Partial 확장 (프로필 수정용) |

## 컨트롤러 엔드포인트

| HTTP | 경로 | 설명 |
|------|------|------|
| `POST` | `/users/login` | 이메일/비밀번호로 로그인. JWT 토큰과 사용자 정보 반환. **rate limit: IP당 60초 5회** |
| `POST` | `/users/signup` | 이메일/비밀번호/(닉네임)/**code**로 회원가입. 닉네임 미입력 시 이메일 아이디 자동 설정. **rate limit: IP당 1시간 5회**. #171: 서버가 이메일 OTP 인증을 확인한다(아래 "가입 OTP 검증") |
| `POST` | `/users/forgot-password/reset` | email·code·newPassword. verify-otp를 통과한 OTP(생성 30분 이내)만 1회 소비. 실패는 모두 같은 401 |
| `GET` | `/users/:id` | 유저 프로필 조회. 본인 또는 관리자만 접근 가능 |
| `POST` | `/users/:id/change-password` | 비밀번호 변경. 현재 비밀번호 검증 후 새 비밀번호로 업데이트 |
| `PATCH` | `/users/:id` | 프로필 수정 (닉네임, 프로필 이미지 URL, 전화번호). 본인만 수정 가능 |
| `DELETE` | `/users/me` | 회원 탈퇴. FCM 토큰 직접 정리 + users 행 삭제(FK CASCADE로 게임/시리즈/멤버십 자동 정리). 체험을 시작한 계정은 체험 기록을 12개월 보관(#209) |

## 가입 OTP 검증 (#171)

- 검사 순서(고정, 이메일 열거 방지): 입력 검증 400 → **OTP 소비** 실패 시 `400 {code:"EMAIL_NOT_VERIFIED"}` → 가입 여부 `409 {code:"EMAIL_ALREADY_REGISTERED"}` → 생성
- OTP 소비(`EmailService.consumeVerifiedOtp`)와 users INSERT는 한 트랜잭션. INSERT 실패 시 OTP 복구. 409(가입된 이메일)면 OTP는 소비된 채 커밋
- 소비 조건: `is_verified=1` + 생성 30분 이내(`OTP_CONSUME_WINDOW_MS`) + (code가 오면) code 일치
- 환경변수 `SIGNUP_OTP_MODE`
  - `compat`(기본·미설정·오타): code가 없으면(구버전 앱 1.0.5+40 이하) 이 이메일의 verified 기록으로 대신 확인. code가 오면 엄격 검증(틀리면 폴백 없이 400)
  - `strict`: code 없는 요청은 400
- 관측 로그: 성공 시 `signup ok signup_otp_path=code|legacy_verified` (이메일 원문 없음). strict 전환 판단 근거
- verify-otp 오답 5회면 해당 인증 기록 폐기(`OTP_MAX_FAILED_ATTEMPTS`, 횟수는 DB `email_auth.code` 끝 `*` 표시로 기록 → 재시작·다중 인스턴스에서도 유지)
- rate limit: signup IP 1시간 5회, verify-otp IP 60초 5회 (`signup-rate-limit.spec.ts`가 HTTP 429와 X-Forwarded-For별 집계를 확인)

### 운영: compat → strict 전환 (대표 결정)
1. 서버 배포 직후는 `SIGNUP_OTP_MODE` 미설정(=compat). OTP를 거치지 않은 가입은 이때부터 막힌다.
2. 앱 업데이트(가입 요청에 `code` 포함, #170·#171 묶음) 출시.
3. Railway 로그에서 `signup_otp_path=legacy_verified`와 `signup_otp_path=code` 건수를 주 단위로 센다.
4. 전환 기준(PRD 제안, 수치는 추정): 앱 출시 후 4주 경과 **그리고** 최근 2주 `legacy_verified`가 0건이거나 전체 가입의 5% 이하.
5. 대표 결정 후 Railway 환경변수 `SIGNUP_OTP_MODE=strict` 설정 → 재시작(재배포 불필요). 문제 시 `compat`로 되돌리고 재시작.
- compat 기간 남는 위험: code 없는 구버전 요청은 "인증 완료 ~ 가입" 사이에 공격자가 같은 이메일로 먼저 가입할 수 있다(짧은 창). strict 전환으로 사라진다.

## 탈퇴 계정 클럽 체험 기록 (#209, #208 통합)

탈퇴 후 같은 이메일로 다시 가입해 계정 클럽 체험 30일(#207)을 새로 받는 것을 막는다.

- **테이블** `deleted_account_trials`: `email_hash`(CHAR(64) PK, HMAC-SHA256 hex), `trial_started_at`, `trial_expires_at`, `deleted_at`(인덱스). 이메일 원문·user id·닉네임은 없다.
- **탈퇴**(`deleteMe`): 키가 있고, 체험을 시작했고, 플랫폼 관리자가 아니면 users 삭제 전에 같은 트랜잭션에서 upsert(`INSERT … ON DUPLICATE KEY UPDATE`). 실패하면 탈퇴 전체 롤백.
- **가입**(`signup`): 해시가 일치하고 `deleted_at`이 보관 기간(365일) 안이면 체험 시작·만료 시각을 새 계정에 복사. 기록 행은 지우지 않는다(가입 롤백 대비). 잠금 없음.
- **해시 입력 정규화**(`canonicalEmailForTrial`): 공백·소문자 → `+태그` 제거(모든 도메인) → gmail.com·googlemail.com은 점 제거·gmail.com으로 통일. users.email 저장값은 바꾸지 않는다.
- **파기**: `DeletedAccountTrialCleanupService` 매일 04:40, `deleted_at < now − 365일` 삭제. 키가 없어도 돈다.
- **키**: `DELETED_ACCOUNT_HASH_KEY`(32바이트 이상 무작위 권장, JWT_SECRET과 별도). 없으면 보관·대조를 건너뛰고 시작 시 경고 1회. **키를 바꾸면 기존 기록은 매칭되지 않는다(사실상 초기화).** 키는 별도로 백업한다.
- **켜는 순서**: 마이그레이션 포함 배포(키 없음 = 꺼짐) → 개정 방침 게시 → 키 설정.
- **테이블 없음 가드**: 서버 시작 시 `deleted_account_trials` 테이블을 확인한다. 없으면 키가 있어도 보관·대조를 끄고(탈퇴·가입은 정상), 키가 설정돼 있으면 error 1줄을 남긴다. 파기 크론은 테이블이 없는 동안 쿼리 없이 건너뛰고, 돌 때마다 다시 확인해 테이블이 생기면 자동으로 켠다.
- **한계**: 다른 이메일로 가입하는 우회는 막지 않는다.
- 로그에는 `deleted_account_trial stored`, `signup trial_restored=true`, `purged=N`만 남긴다(이메일·해시 없음).

## 서비스 책임

- **회원가입**: 입력 검증 → 비밀번호 해싱 → [트랜잭션: OTP 소비 → 중복 이메일 검증 → DB 저장] → JWT 발급
- **로그인**: 이메일 조회 → bcrypt.compare로 비밀번호 검증 → JWT 발급
- **소셜 로그인 동기화**: ID와 이메일로 사용자 조회 후 없으면 생성
- **프로필 조회**: 사용자 ID로 DB 조회
- **프로필 수정**: 요청된 필드(nickname, profile_image_url, phone)만 부분 업데이트
- **비밀번호 변경**: 현재 비밀번호 검증 → 새 비밀번호 해싱 → DB 업데이트
- **JWT 토큰 발급**: 유저 정보로부터 JwtPayload(sub, email) 생성 후 서명 및 반환

## 환경변수

서비스에서 사용하는 환경변수:

- `JWT_SECRET`: JWT 토큰 서명 및 검증에 사용 (AuthModule을 통해 JwtService에 주입)
- `DELETED_ACCOUNT_HASH_KEY`: 탈퇴 계정 클럽 체험 기록의 이메일 HMAC 키(#209). 없으면 기능이 꺼진다(아래 절).

관리자 권한 검증:

- `ADMIN_USER_IDS`: 프로필 조회 시 관리자 판정. `src/common/admin.ts`의 `isPlatformAdmin(uid)` 함수 사용

## 보안

- 비밀번호는 bcrypt로 해싱되어 저장됨 (평문 저장 안 함)
- 프로필 조회/수정 시 `@CurrentUser()` 데코레이터로 JWT 인증 검증
- 본인이 아닌 사용자의 프로필 수정 시도 시 ForbiddenException 발생
- 관리자는 모든 프로필 조회 가능
- password 필드는 select: false로 설정되어 기본 조회에 포함 안 됨
- 무인증 라우트는 `@nestjs/throttler` rate limit 적용. 초과 시 `429 Too Many Requests`:
  - `/users/login`, `/users/forgot-password/reset`: IP당 60초 5회 (무차별 대입 방지)
  - `/users/signup`: IP당 1시간 5회 (가짜 계정 대량 생성 방지)

## 모듈 구조

```
src/users/
├── users.module.ts          # TypeOrmModule(User), AuthModule 등록
├── users.controller.ts      # 6개 엔드포인트 정의
├── users.service.ts         # 회원 로직 구현
├── entities/
│   └── user.entity.ts       # User 엔티티 정의
└── dto/
    ├── create-user.dto.ts
    ├── login-user.dto.ts
    └── update-user.dto.ts
```

## 의존성

- `@nestjs/jwt`: JWT 생성/검증
- `bcrypt`: 비밀번호 해싱
- `typeorm`: ORM (User 엔티티)
- `AuthModule`: JWT 전략 및 @CurrentUser 데코레이터
