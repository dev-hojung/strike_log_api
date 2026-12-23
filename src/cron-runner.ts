/**
 * Railway Cron 러너 진입점 (#564).
 *
 * Railway Cron 서비스가 10분마다(`*\/10 * * * *`, UTC) `node dist/cron-runner.js`를 실행한다.
 * 이번 회차에 돌 작업을 job-schedule.ts의 planDispatch로 고르고(실행 기록 scheduled_job_runs가 있으면
 * 늦거나 건너뛴 회차도 보충), 순서대로 1번씩 실행한 뒤 지연 경고를 확인하고 DB 연결을 닫고 종료한다.
 * API 서버에는 접속하지 않으므로 API는 사용자가 없을 때 잠들 수 있다.
 *
 * 종료 코드: 0 = 전부 성공, 1 = 하나라도 실패(Railway 실행 기록에 실패로 남음), 2 = 잘못된 인자.
 * Railway는 이전 실행이 끝나지 않으면 다음 실행을 건너뛰므로(공식 문서), 9분 30초가 지나면 강제 종료한다.
 * 사용법: README 「예약 작업(스케줄러)」 또는 `node dist/cron-runner.js --help`.
 */
import * as dotenv from 'dotenv';

// main.ts와 같은 이유(FCM outbound IPv6 ETIMEDOUT)로 IPv4 우선.
import * as dns from 'node:dns';
import * as net from 'node:net';
dns.setDefaultResultOrder('ipv4first');
const netWithFamily = net as typeof net & { setDefaultAutoSelectFamily?: (v: boolean) => void };
if (typeof netWithFamily.setDefaultAutoSelectFamily === 'function') {
  netWithFamily.setDefaultAutoSelectFamily(false);
}

import { NestFactory } from '@nestjs/core';
import {
  CRON_RUNNER_USAGE,
  DEFAULT_JOB_TIMEOUT_MS,
  DEFAULT_TOTAL_BUDGET_MS,
  exitCodeOf,
  formatList,
  formatPlan,
  formatStaleAlert,
  parseCronRunnerArgs,
  RunJobItem,
  runJobs,
} from './scheduled-jobs/cron-runner-cli';
import {
  findStaleJobs,
  isLedgerOffNoticeSlot,
  LEDGER_OFF_NOTICE,
  planDispatch,
  slotOf,
} from './scheduled-jobs/job-schedule';
import { markCronRunnerProcess } from './scheduled-jobs/runtime-role';

const HARD_EXIT_MS = 9.5 * 60_000;
const CLOSE_TIMEOUT_MS = 15_000;

async function main(): Promise<number> {
  const cmd = parseCronRunnerArgs(process.argv.slice(2));
  switch (cmd.kind) {
    case 'help':
      console.log(CRON_RUNNER_USAGE);
      return 0;
    case 'list':
      console.log(formatList());
      return 0;
    case 'plan':
      console.log(formatPlan(cmd.at));
      return 0;
    case 'error':
      console.error(`[cron-runner] ${cmd.message}\n${CRON_RUNNER_USAGE}`);
      return 2;
    default:
      break;
  }

  // .env는 DB가 필요한 실행(run·job)에서만 읽는다 (--plan·--list·--help는 읽지 않음).
  // Railway에는 .env가 없고 서비스 변수로 채워진다.
  dotenv.config({ quiet: true });

  // 러너가 멈춰 다음 회차가 계속 건너뛰어지지 않게 하는 안전장치. unref라 정상 종료를 막지 않는다.
  setTimeout(() => {
    console.error(`[cron-runner] hard exit after ${HARD_EXIT_MS}ms`);
    process.exit(1);
  }, HARD_EXIT_MS).unref();

  const startedAt = new Date();
  const slot = slotOf(startedAt);

  markCronRunnerProcess();
  // 모듈은 여기서 불러온다: ConfigModule.forRoot()가 import 시점에 .env를 읽기 때문 (--plan 등은 안 읽게).
  const { CronRunnerModule } = await import('./cron-runner.module.js');
  const { ScheduledJobExecutor } =
    await import('./scheduled-jobs/scheduled-job-executor.service.js');
  const { DiscordNotifierService } = await import('./common/discord-notifier.service.js');
  const { JobRunLedger } = await import('./scheduled-jobs/job-run-ledger.service.js');
  const app = await NestFactory.createApplicationContext(CronRunnerModule, {
    logger: ['error', 'warn', 'log'],
  });
  const executor = app.get(ScheduledJobExecutor);
  const discord = app.get(DiscordNotifierService);
  const ledger = app.get(JobRunLedger);

  // 실행 기록이 없으면(null) 보조 모드: 정시 회차 + 매시·매일 작업은 바로 다음 회차에 1번 더 (planDispatch).
  const records = await ledger.load();
  let items: RunJobItem[];
  let label: string;
  if (cmd.kind === 'job') {
    items = [{ id: cmd.id, dueSlot: slot, reason: 'manual' }];
    label = 'manual';
  } else {
    items = planDispatch(slot, records);
    label = `slot=${slot.toISOString()}`;
  }
  console.log(
    `[cron-runner] ${label} start=${startedAt.toISOString()} ledger=${records ? 'on' : 'off'} ` +
      `jobs=${items.length} ${items.map((i) => (i.reason === 'on-time' ? i.id : `${i.id}(${i.reason})`)).join(',')}`,
  );

  const results = await runJobs(items, label, {
    jobTimeoutMs: DEFAULT_JOB_TIMEOUT_MS,
    totalBudgetMs: DEFAULT_TOTAL_BUDGET_MS,
    execute: (id) => executor.execute(id),
    ledger,
    onRunnerFailure: (id, message) =>
      discord.notifyError({
        source: 'cron',
        title: `Cron runner: ${id}`,
        message,
      }),
  });

  // 실행 기록이 없으면(보조 모드) 하루 1번 알린다. 보충이 1회차까지만 되고 지연 경고가 꺼져 있기 때문 (#564 QA 3차).
  if (!records && cmd.kind !== 'job' && isLedgerOffNoticeSlot(slot)) {
    await discord.notifyError({
      source: 'cron',
      title: 'Cron runner: 실행 기록 없음 (보조 모드)',
      message: LEDGER_OFF_NOTICE,
    });
  }

  // 지연 경고 (PRD F7): 마지막 성공이 기준보다 오래된 작업. 같은 작업은 6시간에 1번.
  if (ledger.isAvailable()) {
    const after = await ledger.load();
    const stale = after ? findStaleJobs(Date.now(), after) : [];
    if (stale.length > 0) {
      console.error(`[cron-runner] stale jobs=${stale.map((s) => s.id).join(',')}`);
      await discord.notifyError({
        source: 'cron',
        title: 'Cron runner: 예약 작업 지연',
        message: formatStaleAlert(stale),
      });
      await ledger.markAlerted(
        stale.map((s) => s.id),
        Date.now(),
      );
    }
  }

  // 서비스들이 `void notifyError(...)`로 보낸 알림까지 보낸 뒤 닫는다.
  await discord.flush();
  await Promise.race([
    app.close(),
    new Promise((resolve) => setTimeout(resolve, CLOSE_TIMEOUT_MS).unref()),
  ]);
  return exitCodeOf(results);
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error('[cron-runner] fatal', err);
    process.exit(1);
  });
