#!/usr/bin/env node
/* eslint-disable */
/**
 * DB 연결 풀 유휴 측정 (#564 QA 3차 낮음 항목).
 *
 * 실제 MySQL·.env·운영 DB 없이, mysql2가 제공하는 MySQL 프로토콜 서버(createServer)를 가짜 DB로 띄우고
 * API와 같은 TypeORM 옵션(dist/database/typeorm-options.js의 buildTypeOrmOptions)으로 실제 mysql2 풀을 만든다.
 * 그다음 "요청 1번 → N분 동안 아무 요청 없음 → 요청 1번"을 재현하고 다음을 기록한다.
 *   - 유휴 구간에 클라이언트가 DB로 보낸 명령 수(쿼리·ping 등, 서버에서 셈)
 *   - 유휴 구간 동안 열려 있는 DB 연결 수(서버에서 셈)
 *   - 프로세스의 활성 Timeout 수(process.getActiveResourcesInfo, 측정용 타이머 1개 제외)
 *   - 유휴 뒤 첫 쿼리 성공 여부 (서버가 유휴 연결을 끊은 경우 포함)
 *
 * 사용: npm run build && node scripts/db-pool-idle-probe.js --mode <default|idle-timeout|server-close> [--minutes 10]
 *   default      : DB_POOL_IDLE_TIMEOUT_MS 미설정 (#564 이전과 같은 풀)
 *   idle-timeout : DB_POOL_IDLE_TIMEOUT_MS=60000 (잠자기 전환 시 권장값)
 *   server-close : default + 유휴 2분 시점에 서버가 연결을 모두 끊음 (MySQL wait_timeout·얼려진 프로세스 재개 흉내)
 * 결과는 마지막 줄에 JSON 1줄로 출력한다. 테스트 DB·운영 DB에 접속하지 않는다.
 */
const path = require('path');
const mysql = require('mysql2');
const { DataSource } = require('typeorm');
const { buildTypeOrmOptions } = require(path.join(__dirname, '..', 'dist', 'database', 'typeorm-options.js'));

const args = process.argv.slice(2);
const argOf = (k, d) => {
  const i = args.indexOf(k);
  return i >= 0 && args[i + 1] ? args[i + 1] : d;
};
const MODE = argOf('--mode', 'default');
const IDLE_MS = Number(argOf('--minutes', '10')) * 60_000;
const SAMPLE_MS = 15_000;

// ── 가짜 MySQL 서버 ─────────────────────────────────────────
const serverConns = new Set();
let commandsTotal = 0;
const commandLog = [];
let connectionsOpened = 0;
let nextConnId = 1;

const col = (name) => ({
  catalog: 'def', schema: '', table: '', orgTable: '', name, orgName: name,
  characterSet: 33, columnLength: 255, columnType: 253, flags: 0, decimals: 0,
});

function answer(conn, sql) {
  const s = String(sql).trim();
  // writeTextResult는 행 배열 앞에 빈 칸이 생겨(mysql2 3.17.4) 직접 쓴다.
  const one = (name, value) => {
    conn.writeColumns([col(name)]);
    conn.writeTextRow([value]);
    conn.writeEof();
  };
  if (/^select\s+version\(\)/i.test(s)) {
    one('version()', '8.0.40');
  } else if (/^select/i.test(s)) {
    one('ok', '1');
  } else {
    conn.writeOk();
  }
}

const server = mysql.createServer();
server.on('connection', (conn) => {
  connectionsOpened++;
  serverConns.add(conn);
  conn.serverHandshake({
    protocolVersion: 10,
    serverVersion: '8.0.40-probe',
    connectionId: nextConnId++,
    statusFlags: 2,
    characterSet: 8,
    capabilityFlags: 0xdf7ff, // mysql2 테스트 서버와 같은 값 (DEPRECATE_EOF·플러그인 인증 없음)
  });
  const record = (kind, detail) => {
    commandsTotal++;
    commandLog.push({ t: Date.now(), kind, detail: String(detail ?? '').slice(0, 60) });
  };
  conn.on('query', (sql) => {
    record('query', sql);
    answer(conn, sql);
  });
  conn.on('ping', () => record('ping'));
  conn.on('init_db', (db) => record('init_db', db));
  conn.on('quit', () => record('quit'));
  const drop = () => serverConns.delete(conn);
  conn.on('end', drop);
  conn.on('error', drop);
  conn.stream.on('close', drop);
});

// ── 측정 ───────────────────────────────────────────────────
const timeoutsNow = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server._server.address().port;

  const env = {
    NODE_ENV: 'production',
    MYSQLHOST: '127.0.0.1',
    MYSQLPORT: port,
    MYSQLUSER: 'probe',
    MYSQLPASSWORD: '',
    MYSQLDATABASE: 'probe',
    ...(MODE === 'idle-timeout' ? { DB_POOL_IDLE_TIMEOUT_MS: '60000' } : {}),
  };
  const config = { get: (k, d) => (env[k] !== undefined ? env[k] : d) };
  const distDir = path.join(__dirname, '..', 'dist');
  const options = buildTypeOrmOptions(config, distDir, { migrationsRun: false });
  const ds = new DataSource({ ...options, entities: [], migrations: [] });
  await ds.initialize();

  // "요청 1번": 동시에 쿼리 3개 (풀에 연결 여러 개가 생기게)
  await Promise.all([ds.query('SELECT 1'), ds.query('SELECT 1'), ds.query('SELECT 1')]);
  const activeAfterRequest = serverConns.size;
  await sleep(200);

  const idleStart = Date.now();
  const baseCommands = commandsTotal;
  const samples = [];
  let closedByServer = false;
  while (Date.now() - idleStart < IDLE_MS) {
    await sleep(SAMPLE_MS);
    const elapsed = Date.now() - idleStart;
    if (MODE === 'server-close' && !closedByServer && elapsed >= 120_000) {
      for (const c of [...serverConns]) c.stream.destroy();
      closedByServer = true;
    }
    samples.push({
      s: Math.round(elapsed / 1000),
      cmds: commandsTotal - baseCommands,
      openConns: serverConns.size,
      // sleep() 자신의 Timeout 1개는 이미 끝났다. 지금 남은 Timeout = 앱(풀) 몫
      timeouts: timeoutsNow(),
    });
  }
  const idleCommands = commandsTotal - baseCommands;
  const idleCmdDetail = commandLog.filter((c) => c.t >= idleStart);
  const last = samples[samples.length - 1];
  const tail = samples.filter((s) => s.s >= 75); // idleTimeout 60초 + 확인 주기 여유

  // 유휴 뒤 첫 요청
  let firstQueryOk = false;
  let firstQueryError = null;
  const opensBefore = connectionsOpened;
  const t0 = Date.now();
  try {
    await ds.query('SELECT 1');
    firstQueryOk = true;
  } catch (e) {
    firstQueryError = e.message;
  }
  const firstQueryMs = Date.now() - t0;
  const newConnectionForFirstQuery = connectionsOpened > opensBefore;

  await ds.destroy();
  server._server.close();

  const summary = {
    mode: MODE,
    idleMinutes: IDLE_MS / 60_000,
    poolExtra: options.extra ?? null,
    openConnsAfterRequest: activeAfterRequest,
    idleCommands,
    idleCommandKinds: [...new Set(idleCmdDetail.map((c) => c.kind))],
    openConnsAtEnd: last.openConns,
    maxTimeoutsAfter75s: Math.max(...tail.map((s) => s.timeouts)),
    timeoutsAtEnd: last.timeouts,
    firstQueryOk,
    firstQueryError,
    firstQueryMs,
    newConnectionForFirstQuery,
    samples: samples.filter((_, i) => i % 4 === 3).map((s) => `${s.s}s:cmd=${s.cmds},conn=${s.openConns},timeout=${s.timeouts}`),
  };
  console.log(JSON.stringify(summary));
  process.exit(0);
}

main().catch((e) => {
  console.error('[probe] failed:', e);
  process.exit(2);
});
