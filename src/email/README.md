# Email 모듈

## 개요

이메일 인증번호(OTP) 발송 및 검증을 담당하는 NestJS 모듈입니다.

- **용도**: 회원가입, 비밀번호 재설정 시 이메일 OTP 인증 처리
- **특징**: 
  - Resend API를 통한 이메일 발송
  - 6자리 난수 OTP 코드 생성
  - 5분 유효기간 설정 및 검증
  - 모든 엔드포인트는 인증 없이 접근 가능 (`@Public()`)
  - **남용 방지**: IP 기반 rate limit(`@nestjs/throttler`) + 이메일별 재발송 쿨다운(60초). 초과 시 `429 Too Many Requests`

---

## 엔티티

### `EmailAuth` (`src/email/entities/email-auth.entity.ts`)

| 필드 | 타입 | 설명 |
|------|------|------|
| `id` | number | 기본 키 |
| `email` | string | 인증 대상 이메일 주소 |
| `code` | string | 6자리 인증 코드 |
| `is_verified` | boolean | 인증 완료 여부 (기본값: false) |
| `created_at` | Date | 생성 시각 (유효기간 계산 기준) |

---

## 컨트롤러 엔드포인트

### `POST /email/send-otp`

**설명**: 이메일로 OTP 인증번호 발송

**요청 바디**:
```json
{
  "email": "user@example.com",
  "purpose": "signup"
}
```
`purpose`는 `signup`(기본) 또는 `reset`.

**응답** (성공 201):
```json
{
  "success": true,
  "message": "인증번호가 발송되었습니다."
}
```

**응답** (Resend 응답이 8초를 넘음, 201, #247):
```json
{
  "success": true,
  "delivery": "delayed",
  "message": "메일 발송이 지연되고 있어요. 잠시 후 메일함을 확인해 주세요."
}
```
행은 남겨 두므로 메일이 늦게 오면 그 코드로 인증할 수 있다. 늦은 호출이 결국 실패하면(운영) 그 행을 지우고 Discord에 `late_failure`로 알린다.

**예외**:
- `400 Bad Request`: 이메일 필드 누락 시 "이메일이 필요합니다."
- `429 Too Many Requests`: IP당 60초 3회 / 1시간 10회 초과, 또는 같은 이메일로 60초 내 재요청 시
- `503 Service Unavailable` (#247, 운영 취급 환경만): Resend가 오류를 돌려주거나 예외가 남. signup·reset 응답이 같다(계정 존재 노출 없음).
  ```json
  {
    "statusCode": 503,
    "error": "Service Unavailable",
    "code": "OTP_DELIVERY_FAILED",
    "message": "인증 메일을 보내지 못했어요. 잠시 후 다시 시도해 주세요."
  }
  ```
  방금 저장한 행만 지우므로 이메일 쿨다운이 풀려 바로 다시 요청할 수 있고, 직전에 받은 코드는 계속 쓸 수 있다.
  `development`·`test`에서는 지금처럼 성공으로 응답하고 OTP를 콘솔에 출력한다.
- `500`: DB 저장 오류 (예전에는 성공으로 삼켰다)

---

### `POST /email/verify-otp`

**설명**: 발송된 OTP 인증번호 검증

**요청 바디**:
```json
{
  "email": "user@example.com",
  "code": "123456"
}
```

**응답** (성공 200):
```json
{
  "success": true,
  "message": "인증이 완료되었습니다."
}
```

**예외**:
- `400 Bad Request`: 
  - 이메일 또는 코드 필드 누락 시
  - 인증번호 불일치 또는 만료 시
- `429 Too Many Requests`: IP당 60초 5회 초과 (코드 무차별 대입 방지)

---

## 서비스 책임

`EmailService` (`src/email/email.service.ts`)

### `sendOtp(email, purpose): Promise<SendOtpResult>` (#247)

`SendOtpResult = { delivery: 'sent' | 'delayed' | 'dev_fallback' }`

0. 이메일별 재발송 쿨다운 검사: 같은 주소로 최근 발송 후 60초 미경과 시 `429` throw (`OTP_RESEND_COOLDOWN_MS`)
1. 6자리 난수 OTP 코드 생성
2. 새 인증번호를 DB 저장 (DB 예외는 감싸지 않고 그대로 던진다 → 500)
3. `development`·`test`면 콘솔에 OTP 출력
4. Resend 발송 (`OTP_SEND_TIMEOUT_MS` = 8초 제한, 앱 Dio 10초보다 짧게)
5. 결과별 처리
   - 성공 → 같은 이메일의 **다른** 미인증 행 삭제(`id: Not(newId)`) → `sent`
   - 8초 초과 → 행 유지 → `delayed` (늦은 결과는 후처리: 성공이면 이전 행 정리, 운영 실패면 새 행 삭제 + 알림)
   - 오류·예외 + dev-like → 경고 로그, 행 유지 → `dev_fallback`
   - 오류·예외 + 운영 취급 → **새 행만** id로 삭제 → 로그(`[Email] OTP 발송 실패 purpose= to=<마스킹> kind= resend=<이름>/<상태>`) → Discord(`OTP_FAILURE_NOTIFY_DEDUP_MS` 10분 묶음) → `OtpDeliveryFailedException`(503)
- 로그·Discord에는 OTP, 이메일 원문, Resend/예외 메시지 원문을 넣지 않는다(오류 이름·상태 코드만).
- `OtpDeliveryFailedException.alreadyNotified = true` → `AllExceptionsFilter`가 일반 5xx Discord 알림을 생략한다(중복 방지).

### `verifyOtp(email: string, code: string): Promise<boolean>`

1. 해당 이메일의 미인증 최신 레코드 조회
2. 생성 시각 기준 5분 유효기간 체크
3. 만료 시 DB에서 삭제
4. 코드 일치 여부 확인
5. 성공 시 `is_verified` 플래그를 `true`로 업데이트
6. 오답이면 코드별 오답 횟수 +1, 5회(`OTP_MAX_FAILED_ATTEMPTS`)가 되면 기록 삭제 (#171). 응답은 다른 실패와 같음.
   횟수는 DB 행에 둔다: 미인증 행의 `code` 끝에 오답마다 `*`를 붙인다(`UPDATE ... SET code = CONCAT(code, '*')`, 조건부 한 문장).
   `*` 5개가 되면 `DELETE ... WHERE id=? AND is_verified=0 AND code LIKE '%*****'`. 정답은 `code NOT LIKE '%*****'` 조건부 UPDATE로
   `is_verified=1`·`code=원래 6자리`로 바꾸므로 verified 행에는 표시가 남지 않는다. 서버 재시작·다중 인스턴스에서도 횟수가 유지된다.
   전용 컬럼 `failed_attempts`(+ `email` 인덱스) 마이그레이션은 대표 확인 대기(#171 보고서 초안). 승인되면 컬럼으로 옮긴다.
7. 검증 결과 반환

### `consumeVerifiedOtp(email, code | null, { windowMs?, manager? }): Promise<boolean>` (#171)

- 가입·비밀번호 재설정 공통 1회 소비. 단일 DELETE(`email`, `is_verified=1`, `created_at >= now-30분`, code가 있으면 `code`)
- `affected > 0`이면 true. 동시 요청 중 한 건만 성공
- `manager`를 넘기면 호출자 트랜잭션 안에서 실행(가입: users INSERT와 원자적)
- code가 null이면 해당 이메일의 verified 기록 전체를 소비(가입 compat 모드 전용)
- 기존 `consumeOtp`(is_verified 미확인, 5분)는 삭제됨

### `purgeOldAuthRecords(): Promise<number>` (예약 작업 `email-auth-purge`, 매시간 — #564)

- `created_at`이 `EMAIL_AUTH_RETENTION_MS`(1시간)보다 오래된 `email_auth` 행을 인증 여부와 관계없이 삭제
- 개인정보처리방침의 "인증 기록은 생성 후 24시간 이내 삭제" 고지의 근거. 보관 기간을 늘리면 방침도 갱신할 것

### 회원 탈퇴 연동

- `UsersService.deleteMe()`가 탈퇴 트랜잭션 안에서 해당 사용자 이메일의 `email_auth` 행을 모두 삭제한다 (`email_auth`에는 `user_id`가 없음)

---

## 외부 의존성

### Resend API

- **라이브러리**: `resend` NPM 패키지
- **사용처**: `src/email/email.service.ts` L5
- **메서드**: `resend.emails.send()`
- **발신자**: `onboarding@resend.dev` (고정)
- **주의**: 프로덕션에서는 Resend 도메인 인증 필요

### TypeORM

- **저장소**: `EmailAuth` 엔티티에 대한 Repository 주입
- **테이블**: `email_auth`
- **작업**: create, save, delete, findOne

---

## 환경변수

| 변수 | 설명 | 필수 | 기본값 |
|------|------|------|--------|
| `RESEND_API_KEY` | Resend API 인증 키 | 권장 | 선언되지 않으면 경고 출력, 더미 값 사용 |

**주의**:
- 미설정 시 콘솔에 경고 메시지 출력
- 테스트 환경에서는 콘솔에 출력된 OTP로 검증 가능
