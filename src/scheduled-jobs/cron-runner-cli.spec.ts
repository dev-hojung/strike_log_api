import {
  exitCodeOf,
  formatList,
  formatStaleAlert,
  parseCronRunnerArgs,
  RunJobItem,
  runJobs,
} from './cron-runner-cli';
import { ScheduledJobId } from './job-schedule';

/** #564 T5 (F3): CLI 해석·실패 격리·제한 시간·종료 코드 */
describe('cron-runner CLI (#564)', () => {
  const now = new Date('2026-12-24T00:00:00Z');

  describe('parseCronRunnerArgs', () => {
    it('인자 없음 → 지금 회차 실행', () => {
      expect(parseCronRunnerArgs([], now)).toEqual({ kind: 'run' });
    });
    it('--job <id> / --job=<id>', () => {
      expect(parseCronRunnerArgs(['--job', 'club-event-reminder'], now)).toEqual({
        kind: 'job',
        id: 'club-event-reminder',
      });
      expect(parseCronRunnerArgs(['--job=trial-reminder'], now)).toEqual({
        kind: 'job',
        id: 'trial-reminder',
      });
    });
    it('--job 잘못된 id·누락은 error', () => {
      expect(parseCronRunnerArgs(['--job', 'nope'], now).kind).toBe('error');
      expect(parseCronRunnerArgs(['--job'], now).kind).toBe('error');
    });
    it('--plan [--at ISO]', () => {
      expect(parseCronRunnerArgs(['--plan'], now)).toEqual({ kind: 'plan', at: now });
      expect(parseCronRunnerArgs(['--plan', '--at', '2026-12-24T04:34:00Z'], now)).toEqual({
        kind: 'plan',
        at: new Date('2026-12-24T04:34:00Z'),
      });
      expect(parseCronRunnerArgs(['--plan', '--at', 'garbage'], now).kind).toBe('error');
    });
    it('--list, --help, 알 수 없는 인자', () => {
      expect(parseCronRunnerArgs(['--list'], now)).toEqual({ kind: 'list' });
      expect(parseCronRunnerArgs(['--help'], now)).toEqual({ kind: 'help' });
      expect(parseCronRunnerArgs(['--run-everything'], now).kind).toBe('error');
    });
    it('--list 출력에 8개 작업이 모두 있다', () => {
      const out = formatList();
      for (const id of ['club-event-reminder', 'game-rooms-sweep', 'system-notice-daily']) {
        expect(out).toContain(`- ${id}:`);
      }
    });
  });

  describe('runJobs', () => {
    const slot = new Date('2026-12-24T00:00:00Z');
    const toItems = (list: ScheduledJobId[]): RunJobItem[] =>
      list.map((id) => ({ id, dueSlot: slot, reason: 'on-time' }));
    const ids = toItems(['club-event-reminder', 'creation-request-reminder', 'email-auth-purge']);

    it('하나가 실패해도 나머지를 실행하고 종료 코드는 1', async () => {
      const execute = jest.fn((id: ScheduledJobId) =>
        Promise.resolve(
          id === 'club-event-reminder' ? { ok: false, error: 'db down' } : { ok: true },
        ),
      );
      const lines: string[] = [];
      const results = await runJobs(ids, 'slot=x', {
        jobTimeoutMs: 1000,
        totalBudgetMs: 60_000,
        execute,
        log: (l) => lines.push(l),
      });
      expect(execute).toHaveBeenCalledTimes(3);
      expect(results.map((r) => r.ok)).toEqual([false, true, true]);
      expect(exitCodeOf(results)).toBe(1);
      expect(lines[0]).toMatch(
        /^\[cron-runner\] slot=x job=club-event-reminder reason=on-time due=2026-12-24T00:00:00.000Z fail ms=\d+ error="db down"$/,
      );
      expect(lines[3]).toMatch(/done jobs=3 ok=2 fail=1/);
    });

    it('실행기가 예외를 던져도 실패로 기록하고 계속한다', async () => {
      const execute = jest
        .fn()
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValue({ ok: true });
      const results = await runJobs(ids, 'l', {
        jobTimeoutMs: 1000,
        totalBudgetMs: 60_000,
        execute,
        log: () => {},
      });
      expect(results.map((r) => r.ok)).toEqual([false, true, true]);
    });

    it('전부 성공하면 종료 코드 0', async () => {
      const results = await runJobs(ids, 'l', {
        jobTimeoutMs: 1000,
        totalBudgetMs: 60_000,
        execute: () => Promise.resolve({ ok: true }),
        log: () => {},
      });
      expect(exitCodeOf(results)).toBe(0);
    });

    it('제한 시간을 넘긴 작업은 실패로 기록·알림하고, 남은 작업은 겹쳐 돌리지 않는다 (QA #564 낮음)', async () => {
      jest.useFakeTimers();
      try {
        const onRunnerFailure = jest.fn().mockResolvedValue(undefined);
        const execute = jest.fn((id: ScheduledJobId) =>
          id === 'club-event-reminder'
            ? new Promise<{ ok: boolean }>(() => {})
            : Promise.resolve({ ok: true }),
        );
        const p = runJobs(ids, 'l', {
          jobTimeoutMs: 4000,
          totalBudgetMs: 60_000,
          execute,
          onRunnerFailure,
          log: () => {},
        });
        await jest.advanceTimersByTimeAsync(4000);
        const results = await p;
        expect(results[0]).toMatchObject({ ok: false, error: 'timeout after 4000ms' });
        // 멈춘 작업이 백그라운드에 남아 있으므로 다음 작업은 시작하지 않는다
        expect(execute).toHaveBeenCalledTimes(1);
        expect(results.slice(1)).toEqual([
          expect.objectContaining({
            id: 'creation-request-reminder',
            ok: false,
            error: 'skipped: previous job club-event-reminder timed out',
          }),
          expect.objectContaining({ id: 'email-auth-purge', ok: false }),
        ]);
        expect(exitCodeOf(results)).toBe(1);
        expect(onRunnerFailure).toHaveBeenCalledWith('club-event-reminder', 'timeout after 4000ms');
      } finally {
        jest.useRealTimers();
      }
    });

    it('실행 기록 훅: 시작·결과를 dueSlot과 함께 기록하고, 건너뛴 작업은 기록하지 않는다', async () => {
      const ledger = {
        recordStart: jest
          .fn<Promise<void>, [ScheduledJobId, number, number]>()
          .mockResolvedValue(undefined),
        recordResult: jest
          .fn<Promise<void>, [ScheduledJobId, number, boolean, string | undefined, number]>()
          .mockResolvedValue(undefined),
      };
      const catchUp: RunJobItem = {
        id: 'trial-reminder',
        dueSlot: new Date('2026-12-24T09:00:00Z'),
        reason: 'catch-up',
      };
      let t = 0;
      const results = await runJobs([...toItems(['club-event-reminder']), catchUp], 'l', {
        jobTimeoutMs: 1000,
        totalBudgetMs: 60_000,
        execute: (id) =>
          Promise.resolve(id === 'trial-reminder' ? { ok: false, error: 'boom' } : { ok: true }),
        ledger,
        log: () => {},
        now: () => ++t,
      });
      expect(results.map((r) => r.ok)).toEqual([true, false]);
      expect(ledger.recordStart.mock.calls.map((c) => [c[0], c[1]])).toEqual([
        ['club-event-reminder', slot.getTime()],
        ['trial-reminder', Date.parse('2026-12-24T09:00:00Z')],
      ]);
      expect(ledger.recordResult.mock.calls.map((c) => c.slice(0, 4))).toEqual([
        ['club-event-reminder', slot.getTime(), true, undefined],
        ['trial-reminder', Date.parse('2026-12-24T09:00:00Z'), false, 'boom'],
      ]);
    });

    it('formatStaleAlert: 작업별 마지막 성공과 기준을 적는다', () => {
      const out = formatStaleAlert([
        {
          id: 'trial-reminder',
          lastSuccessAtMs: Date.parse('2026-12-23T09:00:00Z'),
          ageMs: 27 * 3_600_000,
          staleAfterMs: 26 * 3_600_000,
        },
        {
          id: 'club-event-reminder',
          lastSuccessAtMs: null,
          ageMs: 3_600_000,
          staleAfterMs: 2_100_000,
        },
      ]);
      expect(out).toBe(
        '- trial-reminder: 마지막 성공 2026-12-23T09:00:00.000Z (27.0h 전, 기준 26.0h)\n' +
          '- club-event-reminder: 마지막 성공 없음 (1.0h 전, 기준 0.6h)',
      );
    });

    it('전체 예산을 넘기면 남은 작업은 실행하지 않고 실패로 기록한다', async () => {
      let t = 0;
      const execute = jest.fn(() => {
        t += 6000;
        return Promise.resolve({ ok: true });
      });
      const results = await runJobs(ids, 'l', {
        jobTimeoutMs: 10_000,
        totalBudgetMs: 10_000,
        execute,
        log: () => {},
        now: () => t,
      });
      expect(execute).toHaveBeenCalledTimes(2);
      expect(results[2]).toMatchObject({ id: 'email-auth-purge', ok: false });
      expect(exitCodeOf(results)).toBe(1);
    });
  });
});
