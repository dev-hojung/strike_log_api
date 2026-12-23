/**
 * Cron 러너 CLI 해석과 실행 순서 (#564). Nest·DB 의존이 없어 단위 테스트로 검증한다.
 * 진입점은 src/cron-runner.ts.
 */
import {
  DispatchDecision,
  getJobSpec,
  isScheduledJobId,
  jobsDueAt,
  localTimeOf,
  planDispatch,
  StaleJob,
  RUNNER_INTERVAL_MINUTES,
  SCHEDULED_JOB_IDS,
  SCHEDULED_JOB_SPECS,
  ScheduledJobId,
  slotOf,
} from './job-schedule';

export type CronRunnerCommand =
  | { kind: 'run' }
  | { kind: 'job'; id: ScheduledJobId }
  | { kind: 'plan'; at: Date }
  | { kind: 'list' }
  | { kind: 'help' }
  | { kind: 'error'; message: string };

export const CRON_RUNNER_USAGE = [
  'Usage: node dist/cron-runner.js [options]',
  '  (옵션 없음)          지금 회차(시작 시각+1분을 10분 단위로 내림)의 작업 + 실행 기록상 놓친 회차를 실행하고 종료',
  '  --job <id>           시각과 관계없이 그 작업 1개만 지금 실행 (수동 실행)',
  '  --plan [--at <ISO>]  DB에 접속하지 않고 그 시각 회차의 정시 작업 목록만 출력 (보충 실행은 실행 기록에 따라 추가됨)',
  '  --list               작업 id와 실행 조건 출력',
  '  --help               이 도움말',
  `작업 id: ${SCHEDULED_JOB_IDS.join(', ')}`,
].join('\n');

/** argv는 process.argv.slice(2) */
export function parseCronRunnerArgs(
  argv: readonly string[],
  now: Date = new Date(),
): CronRunnerCommand {
  // --key=value 형태를 --key value로 펼친다
  const args = argv.flatMap((a) => {
    const m = /^(--[a-z]+)=(.*)$/.exec(a);
    return m ? [m[1], m[2]] : [a];
  });
  if (args.length === 0) return { kind: 'run' };
  const [first, ...rest] = args;
  switch (first) {
    case '--help':
    case '-h':
      return { kind: 'help' };
    case '--list':
      return rest.length
        ? { kind: 'error', message: `--list 뒤 알 수 없는 인자: ${rest.join(' ')}` }
        : { kind: 'list' };
    case '--job': {
      const id = rest[0];
      if (!id) return { kind: 'error', message: '--job 뒤에 작업 id가 필요합니다' };
      if (!isScheduledJobId(id)) return { kind: 'error', message: `알 수 없는 작업 id: ${id}` };
      if (rest.length > 1)
        return { kind: 'error', message: `--job 뒤 알 수 없는 인자: ${rest.slice(1).join(' ')}` };
      return { kind: 'job', id };
    }
    case '--plan': {
      if (rest.length === 0) return { kind: 'plan', at: now };
      if (rest[0] !== '--at' || !rest[1] || rest.length > 2) {
        return { kind: 'error', message: '--plan 은 [--at <ISO 시각>]만 받습니다' };
      }
      const at = new Date(rest[1]);
      if (Number.isNaN(at.getTime())) return { kind: 'error', message: `잘못된 시각: ${rest[1]}` };
      return { kind: 'plan', at };
    }
    default:
      return { kind: 'error', message: `알 수 없는 인자: ${first}` };
  }
}

/** timeZone 생략 = 프로세스 로컬(TZ). 러너가 실제로 쓰는 기준이다. */
export function formatPlan(at: Date, timeZone?: string): string {
  const slot = slotOf(at);
  const ids = jobsDueAt(slot, timeZone).map((s) => s.id);
  const repeats = planDispatch(slot, null, timeZone)
    .filter((d) => d.reason === 'repeat')
    .map((d) => d.id);
  const local = localTimeOf(slot, timeZone);
  const pad = (n: number) => String(n).padStart(2, '0');
  return [
    `[cron-runner] plan at=${at.toISOString()} slot=${slot.toISOString()} ` +
      `(local ${pad(local.hours)}:${pad(local.minutes)}, TZ=${timeZone ?? process.env.TZ ?? 'unset'})`,
    `[cron-runner] jobs=${ids.length} ${ids.join(',')}`,
    `[cron-runner] (정시 회차 기준. 실제 실행은 실행 기록으로 놓친 회차를 보충할 수 있음)`,
    ...(repeats.length > 0
      ? [`[cron-runner] 실행 기록이 없으면(ledger=off) 1번 더: ${repeats.join(',')}`]
      : []),
  ].join('\n');
}

export function formatList(): string {
  const lines = [
    `[cron-runner] 러너 주기 ${RUNNER_INTERVAL_MINUTES}분 (Railway Cron */10 * * * *, UTC)`,
  ];
  for (const s of SCHEDULED_JOB_SPECS) {
    const inProc = s.inProcessCron
      ? `${s.inProcessCron}${s.timeZone ? ` (${s.timeZone})` : ''}`
      : '소켓 연결 중 30초 타이머';
    const mins = (ms: number) => {
      const h = Math.floor(ms / 3_600_000);
      const m = Math.round((ms % 3_600_000) / 60_000);
      return [h ? `${h}시간` : '', m ? `${m}분` : ''].filter(Boolean).join(' ');
    };
    const catchUp = s.catchUpMs > 0 ? `, 보충 ${mins(s.catchUpMs)}` : '';
    lines.push(
      `- ${s.id}: 러너=${s.runnerRule}${catchUp}, 지연 경고 ${mins(s.staleAfterMs)} / in_process=${inProc} — ${s.description}`,
    );
  }
  return lines.join('\n');
}

export interface JobRunOutcome {
  id: ScheduledJobId;
  ok: boolean;
  ms: number;
  error?: string;
}

/** 실행 기록 훅 (JobRunLedger). 없으면 기록하지 않는다. 구현은 예외를 던지지 않는다고 가정 */
export interface RunLedgerHooks {
  recordStart(id: ScheduledJobId, dueSlotMs: number, nowMs: number): Promise<void>;
  recordResult(
    id: ScheduledJobId,
    dueSlotMs: number,
    ok: boolean,
    error: string | undefined,
    nowMs: number,
  ): Promise<void>;
}

export interface RunJobsOptions {
  /** 작업 1개 제한 시간 */
  jobTimeoutMs: number;
  /** 전체 실행 예산. 넘으면 남은 작업은 실행하지 않고 실패로 기록 */
  totalBudgetMs: number;
  /** 작업 1개 실행 (예외를 던지지 않는다고 가정하지만, 던져도 실패로 기록) */
  execute: (id: ScheduledJobId) => Promise<{ ok: boolean; error?: string }>;
  /** 제한 시간 초과·예산 초과 같은 러너 자체 실패 알림 */
  onRunnerFailure?: (id: ScheduledJobId, message: string) => Promise<void>;
  ledger?: RunLedgerHooks;
  log?: (line: string) => void;
  now?: () => number;
}

export const DEFAULT_JOB_TIMEOUT_MS = 4 * 60_000;
export const DEFAULT_TOTAL_BUDGET_MS = 9 * 60_000;

/** runJobs 입력. DispatchDecision 또는 dueSlot·reason만 가진 객체 */
export type RunJobItem = Pick<DispatchDecision, 'id' | 'dueSlot' | 'reason'>;

/**
 * 작업을 순서대로 1개씩 실행한다.
 * - 작업이 실패(ok:false·예외)해도 나머지는 계속 실행한다.
 * - 작업이 제한 시간을 넘기면 그 작업은 실패로 기록하고, **남은 작업은 실행하지 않는다**
 *   (멈춘 작업이 백그라운드에서 계속 도는 동안 다음 작업을 겹쳐 돌리지 않으려고).
 *   러너는 곧바로 종료(process.exit)하므로 멈춘 작업도 함께 끝난다. 남은 작업은 실행 기록이
 *   있으면 다음 회차에 보충된다.
 * - 전체 예산을 넘기면 남은 작업은 실행하지 않고 실패로 기록한다.
 */
export async function runJobs(
  items: readonly RunJobItem[],
  label: string,
  opts: RunJobsOptions,
): Promise<JobRunOutcome[]> {
  const log = opts.log ?? ((l: string) => console.log(l));
  const now = opts.now ?? Date.now;
  const begin = now();
  const results: JobRunOutcome[] = [];
  let stopReason: string | null = null;

  for (const item of items) {
    const { id } = item;
    getJobSpec(id); // 존재 확인
    if (!stopReason && now() - begin >= opts.totalBudgetMs) {
      stopReason = `total budget ${opts.totalBudgetMs}ms exceeded`;
    }
    if (stopReason) {
      const message = `skipped: ${stopReason}`;
      results.push({ id, ok: false, ms: 0, error: message });
      log(`[cron-runner] ${label} job=${id} fail ms=0 error="${message}"`);
      await opts.onRunnerFailure?.(id, message);
      continue;
    }
    const dueSlotMs = item.dueSlot.getTime();
    await opts.ledger?.recordStart(id, dueSlotMs, now());
    const started = now();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<{ ok: false; error: string; timedOut: true }>((resolve) => {
      timer = setTimeout(
        () => resolve({ ok: false, error: `timeout after ${opts.jobTimeoutMs}ms`, timedOut: true }),
        opts.jobTimeoutMs,
      );
    });
    let outcome: { ok: boolean; error?: string; timedOut?: boolean };
    try {
      outcome = await Promise.race([opts.execute(id), timeout]);
    } catch (err) {
      outcome = { ok: false, error: (err as Error)?.message ?? String(err) };
    } finally {
      if (timer) clearTimeout(timer);
    }
    const ms = now() - started;
    results.push({ id, ok: outcome.ok, ms, error: outcome.error });
    log(
      `[cron-runner] ${label} job=${id} reason=${item.reason} due=${item.dueSlot.toISOString()} ` +
        `${outcome.ok ? 'ok' : 'fail'} ms=${ms}` +
        (outcome.error ? ` error="${outcome.error}"` : ''),
    );
    await opts.ledger?.recordResult(id, dueSlotMs, outcome.ok, outcome.error, now());
    if (outcome.timedOut) {
      await opts.onRunnerFailure?.(id, outcome.error ?? 'timeout');
      stopReason = `previous job ${id} timed out`;
    }
  }

  const fail = results.filter((r) => !r.ok).length;
  log(
    `[cron-runner] ${label} done jobs=${results.length} ok=${results.length - fail} fail=${fail} ms=${now() - begin}`,
  );
  return results;
}

/** 지연 경고 1건의 Discord 본문 */
export function formatStaleAlert(stale: readonly StaleJob[]): string {
  const h = (ms: number) => `${(ms / 3_600_000).toFixed(1)}h`;
  return stale
    .map(
      (s) =>
        `- ${s.id}: 마지막 성공 ${
          s.lastSuccessAtMs ? new Date(s.lastSuccessAtMs).toISOString() : '없음'
        } (${h(s.ageMs)} 전, 기준 ${h(s.staleAfterMs)})`,
    )
    .join('\n');
}

/** 종료 코드: 실패가 하나라도 있으면 1 */
export function exitCodeOf(results: readonly JobRunOutcome[]): 0 | 1 {
  return results.some((r) => !r.ok) ? 1 : 0;
}
