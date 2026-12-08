# Auth Module

## 개요

JWT 기반 인증 시스템. 토큰 검증, 사용자 추출, 공개 라우트 표시를 담당합니다.

## 주요 구성요소

- `src/auth/auth.module.ts` — Passport/JWT 모듈 설정, 환경변수 기반 초기화
- `src/auth/jwt.strategy.ts` — JWT 토큰 검증 전략, 페이로드를 `AuthenticatedUser`로 변환
- `src/auth/jwt-auth.guard.ts` — 전역 인증 가드, `@Public()` 데코레이터 확인
- `src/auth/current-user.decorator.ts` — 컨트롤러에서 인증 사용자 추출
- `src/auth/public.decorator.ts` — 라우트를 인증 불필요로 표시

## 사용 패턴

### @CurrentUser() — 인증 사용자 정보 추출

```typescript
@Get('me')
getMe(@CurrentUser() user: AuthenticatedUser) {
  return user; // { id: string, email: string }
}
```

특정 필드만 추출:
```typescript
@Post('create-group')
createGroup(@CurrentUser('id') userId: string) {
  return this.groupsService.createGroup(userId);
}
```

### @Public() — 인증 없이 접근 가능

```typescript
@Public()
@Get('health')
health() {
  return { status: 'ok' };
}
```

### JwtAuthGuard — 전역 적용

`src/app.module.ts`에서 이미 전역 등록됨:
```typescript
{ provide: APP_GUARD, useClass: JwtAuthGuard }
```
기본값: 모든 라우트는 JWT 토큰 필요. `@Public()`만 통과.

## 환경변수

| 변수 | 필수 | 기본값 | 설명 |
|------|------|--------|------|
| JWT_SECRET | O | - | 토큰 서명/검증 시크릿 (레거시·v2 공용) |
| JWT_EXPIRES_IN | X | 7d | **레거시(옛 앱)** 액세스 토큰 유효기간. 옛 앱은 갱신 수단이 없으므로 줄이지 않는다. |
| JWT_ACCESS_EXPIRES_IN_V2 | X | 1h | v2 액세스 토큰 유효기간 ("60s", "15m", "1h" 또는 초) |
| REFRESH_IDLE_DAYS | X | 60 | refresh 유휴 만료(회전할 때마다 연장) |
| REFRESH_ABSOLUTE_DAYS | X | 365 | 로그인 시점부터 절대 만료 |
| REFRESH_REUSE_INTERVAL_SEC | X | 60 | 직전 refresh 토큰 재전송 허용 창 (응답 유실 대비) |
| AUTH_MAX_SESSIONS_PER_USER | X | 10 | 사용자당 활성 세션 상한 (초과 시 가장 오래 안 쓴 세션 폐기) |

## refresh 토큰 세션 (#124)

- 새 앱은 모든 요청에 `X-Auth-Version: 2`(선택 `X-Client-Platform: android|ios`)를 보낸다.
  - 로그인·가입 응답: `{access_token(ver:2, sid, 1h), access_token_expires_in, refresh_token, user}`
  - 헤더가 없으면(옛 앱) 지금과 같은 `{access_token(7d), user}`. **서버를 먼저 배포해도 옛 앱 영향 없음.**
- 401 본문에 `code`: `token_expired`(만료) / `token_invalid`(위조·누락). 소켓 `error` 이벤트도 같은 code(+`token_missing`).
- `POST /auth/refresh {refresh_token}` (공개, 20회/분/IP) → 새 쌍. 실패는 모두 401 `refresh_invalid`.
  - 직전 토큰을 60초 안에 다시 보내면 재발급(재시도 창), 60초 뒤면 재사용 공격으로 보고 세션 폐기.
  - 회전은 `current_token_hash` 조건부 UPDATE로 원자 처리 → 동시 요청에도 이중 회전 없음.
- `POST /auth/upgrade` (레거시 Bearer + `X-Auth-Version: 2`, 10회/분/IP) → 같은 레거시 토큰 1회만 세션 교환. 2회째 409, v2 토큰·헤더 없음 400, 만료 401.
- `POST /auth/logout {refresh_token}` (공개, 멱등, 항상 200) → 해당 기기 세션 폐기.
- 비밀번호 변경: 현재 sid를 뺀 세션 폐기 / OTP 재설정: 전부 폐기 / 탈퇴: 행 삭제.
- 현재 비밀번호 불일치는 400 `invalid_current_password` (401이면 앱이 강제 로그아웃하던 버그 수정).
- DB: `auth_sessions` (마이그레이션 `1807000000000-CreateAuthSessions`). refresh 원문은 저장·로그하지 않고 SHA-256 해시만 저장.
- 매일 04:30 cron이 폐기·만료 후 30일 지난 행을 삭제.

### 알려진 한계
- access 토큰은 stateless라 세션을 폐기해도 최대 1시간(레거시는 최대 7일) 유효하다.
- 2세대 이전 refresh 토큰은 재사용 감지 없이 401만 돌려준다.
- 재시도 창에서 재발급하면 먼저 받은 새 토큰은 무효가 된다(앱은 single-flight라 영향 없음).

### 배포 체크리스트 (대표 작업)
1. 운영 DB 백업
2. 서버 배포 → `migrationsRun: true`로 `auth_sessions` 자동 생성. 운영 로그(`logging=['error','warn']`)에는 마이그레이션 성공 메시지가 찍히지 않으므로 아래 SQL(조회만)로 확인한다. 마지막 이름이 `CreateAuthSessions1807000000000`이면 적용된 것이다. 부팅 로그 `[migrations] last=…` 1줄로도 1차 확인할 수 있다. 전체 절차는 루트 [README.md](../../README.md)의 "운영 적용 확인"을 따른다.
   ```sql
   SELECT COUNT(*) AS cnt, MAX(timestamp) AS last_ts FROM typeorm_migrations;
   SELECT name FROM typeorm_migrations ORDER BY timestamp DESC LIMIT 3;
   ```
3. 옛 앱(1.0.4+39)으로 로그인·일반 API·소켓·FCM 스모크 확인(AC-C1)
4. 며칠 관찰 후 새 앱 출시
5. 롤백: 이전 서버로 되돌린 뒤 필요하면 `npm run migration:revert`(DROP TABLE). 새 앱 사용자는 1회 재로그인, 옛 앱 영향 없음.

## 인증 흐름

1. 클라이언트가 `Authorization: Bearer <token>` 헤더 전송
2. `JwtAuthGuard`가 `@Public()` 확인 → 없으면 JWT 검증
3. `JwtStrategy`가 시크릿으로 토큰 검증 및 페이로드 파싱
4. Passport가 `req.user`에 `AuthenticatedUser` 주입
5. `@CurrentUser()`로 컨트롤러에서 추출
