# 유휴 상태 점검: API가 잠들 수 있는가 (#564)

Railway Serverless(App Sleeping)는 서비스에서 **나가는 트래픽**이 일정 시간 없을 때 서비스를 재운다.
이 문서는 사용자 요청이 없을 때 API 프로세스가 스스로 트래픽을 만들지 않는지를 코드와 테스트로 점검한 기록이다.

## 1. Railway 기준 (공식 문서, 2026-12-23 확인)

- 나가는 패킷이 없는 시간이 최소 5분이면 잠든다. 표본 추출 방식이라 실제로는 5~10분 걸린다 (가이드 문서는 10분이라고 적음).
- **DB 연결도 활동으로 본다.** 연결 풀은 유휴 연결을 0개까지 줄이고 빨리 닫게 하라고 권장한다 (node-postgres 예시: idle 10초).
- private network 트래픽은 Metrics 그래프에는 안 보이지만 잠자기를 막는다.
- 깨어날 때 첫 요청이 느리거나 502가 날 수 있다 → 클라이언트 재시도 권장.
- 출처: <https://docs.railway.com/deployments/serverless>, <https://docs.railway.com/guides/cut-idle-costs-serverless>

## 2. 프로세스 안 타이머·주기 작업 점검

| 출처 | #564 이전 | #564 이후 (`SCHEDULER_MODE=external`) | 근거 |
|---|---|---|---|
| `@Cron` 7개 (알림·정리) | 상시 등록, 10분~매일 DB 접속 | **0개**. Railway Cron 러너가 실행 | `src/scheduled-jobs/scheduler-bootstrap.service.ts`, 테스트 `idle-timers.spec.ts` |
| 게임방 `@Cron('*/30 * * * * *')` 2개 | 30초마다 DB 조회 3~4건 | 인증된 소켓이 있을 때만 30초 interval. 0개가 되면 35초 뒤 마지막 1번 후 **0개** | `src/game-rooms/game-rooms-sweep-timer.ts`, 테스트 `game-rooms-sweep-timer.spec.ts` |
| `setInterval` | 없음 | 없음 | `grep -rn setInterval src` (sweep timer만) |
| `setTimeout` | OTP 발송 제한 시간(요청 처리 중에만) | 같음 | `src/email/email.service.ts:152` |
| Throttler 저장소 | 요청마다 60초·1시간 `setTimeout` | 같음. **메모리 안에서만 동작하고 네트워크를 쓰지 않음** → 잠자기와 무관 | `node_modules/@nestjs/throttler/dist/throttler.service.js:26` |
| Socket.IO ping | 연결마다 25초 ping | 같음. 연결된 사용자가 있으면 깨어 있는 게 맞음 | engine.io 기본값 `pingInterval: 25000` |
| Discord 시작 알림 | `DISCORD_NOTIFY_STARTUP=on`일 때 부팅 1회 | 같음 (러너에는 설정하지 않음) | `src/common/discord-notifier.service.ts` |

테스트 `src/scheduled-jobs/idle-timers.spec.ts`는 실제 `ScheduleModule`과 `GameRoomsGateway`를 띄우고,
`process.getActiveResourcesInfo()`의 `Timeout` 수가 띄우기 전과 같음(external) / 늘어남(in_process)을 확인한다.

## 3. DB 연결 풀 (mysql2 3.17.4, TypeORM 0.3)

| 항목 | 값 | 근거 |
|---|---|---|
| TypeORM이 넘기는 풀 옵션 | `connectionLimit`(poolSize)만. 미설정이면 mysql2 기본 10 | `node_modules/typeorm/driver/mysql/MysqlDriver.js:1040` |
| `maxIdle` 기본값 | `connectionLimit`과 같음 → 유휴 연결 정리 타이머 **없음**, 연결은 열린 채 유지 | `node_modules/mysql2/lib/pool_config.js:18`, `lib/base/pool.js:45` |
| 유휴 연결의 앱 레벨 트래픽 | 없음 (ping·keepalive 쿼리를 보내지 않음) | mysql2 pool 코드에 주기 쿼리 없음 |
| TCP keepalive | `enableKeepAlive` 기본 true, `keepAliveInitialDelay` 미설정 → OS 기본값(Linux `tcp_keepalive_time` 7200초) 뒤 첫 probe | `lib/connection_config.js:125`, `lib/base/connection.js:54` |

결론:
- 기본 설정에서도 10분 안에 앱이 DB로 보내는 패킷은 없다 (TCP keepalive는 2시간 뒤부터, 추정: Railway 컨테이너 커널이 기본값일 때).
- 다만 Railway 문서가 "열린 DB 연결이 잠자기를 막는 흔한 원인"이라고 하므로, **잠자기를 켤 때 `DB_POOL_IDLE_TIMEOUT_MS=60000`을 API에 같이 설정하는 것을 권장한다.**
  - 설정하면 mysql2에 `maxIdle: 0, idleTimeout: 60000`이 들어가 마지막 쿼리 60초 뒤 유휴 연결을 모두 닫는다. 그 뒤로는 열린 DB 연결이 0개다.
  - 대신 mysql2가 1초 간격 `setTimeout`으로 유휴 연결을 확인한다 (`lib/base/pool.js:229-251`). 메모리 안에서만 도는 타이머라 나가는 트래픽은 없다.
  - 깨어난 뒤 첫 쿼리는 새 연결을 맺는다 (private network 기준 수 ms, 추정).
  - 미설정이면 #564 이전과 똑같이 동작한다 (`src/database/typeorm-options.ts`, 테스트 `typeorm-options.spec.ts`).
- 깨어난 뒤 끊긴 연결 문제: Railway가 컨테이너를 멈췄다 다시 띄우면 풀이 새로 만들어져 문제가 없다. 프로세스를 얼려 두는 방식이면 MySQL `wait_timeout`(기본 8시간) 뒤 서버가 연결을 닫는데,
  mysql2는 닫힌 연결을 풀에서 빼므로 다음 요청은 새 연결을 쓴다. `DB_POOL_IDLE_TIMEOUT_MS`를 설정하면 이 경우도 생기지 않는다. 어느 방식인지는 (추정)이라 운영 전환 후 첫 날 확인한다.

## 3-1. 연결 풀 10분 실측 (2026-12-24, #564 QA 3차)

실제 MySQL 계정이 없어(테스트 DB `strike_log_test`·로컬 root 모두 `ER_ACCESS_DENIED_ERROR 1045`) mysql2의 MySQL 프로토콜 서버(`mysql2.createServer`)를 가짜 DB로 띄웠다.
API와 **같은 TypeORM 옵션**(`dist/database/typeorm-options.js`의 `buildTypeOrmOptions`)으로 실제 mysql2 풀과 TCP 연결을 만든 뒤, 동시 쿼리 3개로 연결 3개를 연다.
그다음 10분 동안 요청 없이 두고, 마지막에 쿼리 1개를 보냈다. 클라이언트가 보낸 명령은 가짜 서버가 직접 센다. 서버 기동, `.env`, 운영 DB 접속은 없다.

```bash
npm run build
node scripts/db-pool-idle-probe.js --mode default --minutes 10       # DB_POOL_IDLE_TIMEOUT_MS 미설정
node scripts/db-pool-idle-probe.js --mode idle-timeout --minutes 10  # DB_POOL_IDLE_TIMEOUT_MS=60000
node scripts/db-pool-idle-probe.js --mode server-close --minutes 10  # 유휴 2분에 서버가 연결을 모두 끊음(wait_timeout 흉내)
```

| 모드 | 10분 동안 DB로 보낸 명령 | 열린 DB 연결 (10분 뒤) | 프로세스 Timeout (75초 뒤~) | 유휴 뒤 첫 쿼리 |
|---|---|---|---|---|
| default | **0건** | 3개 유지 | 0개 | 성공 12ms, 기존 연결 재사용 |
| idle-timeout (60초) | **0건** | **0개** (60초 샘플부터 0) | 1개 (mysql2 유휴 확인 타이머, 메모리 안에서만 동작) | 성공 19ms, 새 연결 |
| server-close | **0건** | 0개 (2분에 서버가 끊음) | 0개 | **성공** 19ms, 새 연결 (끊긴 연결을 풀에서 빼고 다시 맺음) |

출력 원문(JSON 1줄, 15초 샘플 중 1분 간격만 발췌):
```
{"mode":"default",...,"idleCommands":0,"openConnsAtEnd":3,"maxTimeoutsAfter75s":0,"firstQueryOk":true,"firstQueryMs":12,"newConnectionForFirstQuery":false,"samples":["60s:cmd=0,conn=3,timeout=0",...,"600s:cmd=0,conn=3,timeout=0"]}
{"mode":"idle-timeout","poolExtra":{"maxIdle":0,"idleTimeout":60000},...,"idleCommands":0,"openConnsAtEnd":0,"maxTimeoutsAfter75s":1,"firstQueryOk":true,"firstQueryMs":19,"newConnectionForFirstQuery":true,"samples":["60s:cmd=0,conn=0,timeout=1",...,"600s:cmd=0,conn=0,timeout=1"]}
{"mode":"server-close",...,"idleCommands":0,"openConnsAtEnd":0,"maxTimeoutsAfter75s":0,"firstQueryOk":true,"firstQueryMs":19,"newConnectionForFirstQuery":true,"samples":["60s:cmd=0,conn=3,timeout=0","120s:cmd=0,conn=3,timeout=0","180s:cmd=0,conn=0,timeout=0",...]}
```

결론:
- mysql2 풀은 유휴 상태에서 쿼리·ping을 보내지 않는다 (세 모드 모두 0건). 3장 코드 판독과 같다.
- `DB_POOL_IDLE_TIMEOUT_MS=60000`이면 60초 안에 DB 연결이 0개가 된다. 남는 1초 확인 타이머는 네트워크를 쓰지 않는다.
- 서버가 유휴 연결을 끊어도(MySQL `wait_timeout`, 얼려진 프로세스 재개) 첫 쿼리는 실패하지 않는다.
- 한계: TCP keepalive probe(OS 계층, 2시간 뒤)는 이 방법으로 보이지 않는다. 앱 전체(Nest 부팅 + 모든 모듈)의 10분 무요청 측정과 실제 MySQL `Questions` 확인은 서버 기동이 필요해 아래 4장 절차대로 대표가 한다.

## 4. 로컬 10분 측정 절차 (대표/QA용)

개발 단계에서는 서버 기동이 금지돼 있어(`.env`가 운영 DB를 가리킴) 실제 10분 측정은 하지 못했다. 아래는 **로컬 DB를 가리키는 환경에서** 확인하는 방법이다.

```bash
# 1) 로컬 DB를 가리키는 환경변수로 API 실행
#    주의: main.ts·ConfigModule은 이미 설정된 환경변수는 덮어쓰지 않지만, 비어 있는 변수는 .env에서 채운다.
#    운영 값(Discord webhook·Firebase 등)이 섞이지 않게 .env가 없는 작업 복사본에서 실행한다.
npm run build
SCHEDULER_MODE=external DB_POOL_IDLE_TIMEOUT_MS=60000 NODE_ENV=development \
  MYSQLHOST=127.0.0.1 MYSQLDATABASE=<로컬 DB> MYSQLUSER=<로컬 계정> MYSQLPASSWORD=<로컬 비번> \
  JWT_SECRET=local-only node dist/main
#    부팅 로그: "[scheduler] mode=external jobs=0"

# 2) 기준값
mysql -h127.0.0.1 -u<계정> -p -e "SHOW GLOBAL STATUS LIKE 'Questions'; SHOW PROCESSLIST;"

# 3) 요청·소켓 없이 10분 대기 후 다시 조회
#    기대: Questions 증가량 = 측정 쿼리 몫(2회)뿐, 앱 로그에 타이머·쿼리 로그 0건,
#          DB_POOL_IDLE_TIMEOUT_MS를 설정했다면 PROCESSLIST에 API 연결 0개(60초 뒤)

# 4) 첫 HTTP 요청이 DB 오류 없이 성공하는지
curl -s localhost:3001/health
```

## 5. 운영 전환 뒤 확인 (대표)

- Railway Metrics에서 API 서비스가 잠든 구간(메모리 0)이 생기는지 하루 동안 본다.
- 잠들지 않으면 의심할 것: 외부 가동 감시(UptimeRobot 등)의 주기 호출, 앱의 백그라운드 주기 호출(앱 코드는 #564에서 확인하지 않음),
  연결된 채 남은 Socket.IO 클라이언트, `DB_POOL_IDLE_TIMEOUT_MS` 미설정.
