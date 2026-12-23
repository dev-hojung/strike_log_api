import { Logger } from '@nestjs/common';
import { JobRunLedger } from './job-run-ledger.service';

/**
 * #564 QA 반영: 실행 기록(scheduled_job_runs). DB 없이 DataSource.query를 흉내 낸다.
 * 실제 MySQL에서의 SQL 동작 확인은 테이블 마이그레이션이 들어간 뒤 대표 작업(docs/scheduler-job-ledger.md).
 */
describe('JobRunLedger (#564)', () => {
  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterAll(() => jest.restoreAllMocks());

  const make = (query: jest.Mock) => new JobRunLedger({ query } as never);

  it('load: BIGINT 문자열을 숫자로 바꾸고, 모르는 작업 id 행은 버린다', async () => {
    const query = jest.fn().mockResolvedValue([
      {
        job_id: 'trial-reminder',
        last_due_slot_ms: '1766566800000',
        attempts_for_due_slot: 2,
        last_success_slot_ms: null,
        last_started_at_ms: '1766566810000',
        last_success_at_ms: null,
        last_error: 'boom',
        last_alerted_at_ms: null,
        created_at_ms: '1766000000000',
      },
      { job_id: 'removed-job', created_at_ms: '1' },
    ]);
    const ledger = make(query);
    const map = await ledger.load();
    expect(ledger.isAvailable()).toBe(true);
    expect([...map!.keys()]).toEqual(['trial-reminder']);
    expect(map!.get('trial-reminder')).toEqual({
      id: 'trial-reminder',
      lastDueSlotMs: 1766566800000,
      attemptsForDueSlot: 2,
      lastSuccessSlotMs: null,
      lastStartedAtMs: 1766566810000,
      lastSuccessAtMs: null,
      lastError: 'boom',
      lastAlertedAtMs: null,
      createdAtMs: 1766000000000,
    });
  });

  it('테이블이 없으면(ER_NO_SUCH_TABLE) null을 돌려주고 쓰기도 하지 않는다', async () => {
    const query = jest
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error("Table 'x.scheduled_job_runs' doesn't exist"), { errno: 1146 }),
      );
    const ledger = make(query);
    await expect(ledger.load()).resolves.toBeNull();
    expect(ledger.isAvailable()).toBe(false);
    await ledger.recordStart('club-event-reminder', 1, 2);
    await ledger.recordResult('club-event-reminder', 1, true, undefined, 3);
    await ledger.markAlerted(['club-event-reminder'], 4);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('그 밖의 읽기 오류도 null (작업은 기록 없이 정시 회차만 실행)', async () => {
    const ledger = make(jest.fn().mockRejectedValue(new Error('ECONNREFUSED')));
    await expect(ledger.load()).resolves.toBeNull();
    expect(ledger.isAvailable()).toBe(false);
  });

  describe('쓰기', () => {
    const ready = async () => {
      const query = jest.fn<Promise<unknown>, [string, unknown[]?]>().mockResolvedValue([]);
      const ledger = make(query);
      await ledger.load();
      query.mockClear();
      /** n번째 호출의 SQL·파라미터 */
      const call = (n = 0): [string, unknown[]] => {
        const [sql, params] = query.mock.calls[n];
        return [sql, params ?? []];
      };
      return { query, ledger, call };
    };

    it('recordStart: upsert, attempts는 last_due_slot_ms 갱신보다 먼저 계산', async () => {
      const { ledger, call } = await ready();
      await ledger.recordStart('trial-reminder', 100, 200);
      const [sql, params] = call();
      expect(sql).toMatch(/INSERT INTO `scheduled_job_runs`/);
      expect(sql).toMatch(/ON DUPLICATE KEY UPDATE/);
      expect(sql.indexOf('attempts_for_due_slot = IF(')).toBeLessThan(
        sql.indexOf('last_due_slot_ms = VALUES('),
      );
      expect(params).toEqual(['trial-reminder', 100, 200, 200]);
    });

    it('recordResult 성공: 마지막 성공 회차는 GREATEST로 올리기만 한다', async () => {
      const { ledger, call } = await ready();
      await ledger.recordResult('trial-reminder', 100, true, undefined, 300);
      const [sql, params] = call();
      expect(sql).toMatch(
        /last_success_slot_ms = GREATEST\(COALESCE\(last_success_slot_ms, 0\), \?\)/,
      );
      expect(sql).toMatch(/last_error = NULL/);
      expect(params).toEqual([100, 300, 'trial-reminder']);
    });

    it('recordResult 실패: 오류 문구는 500자로 자르고 성공 회차는 건드리지 않는다', async () => {
      const { ledger, call } = await ready();
      await ledger.recordResult('trial-reminder', 100, false, 'x'.repeat(600), 300);
      const [sql, params] = call();
      expect(sql).not.toMatch(/last_success/);
      expect(params).toEqual(['x'.repeat(500), 'trial-reminder']);
    });

    it('markAlerted: 여러 작업을 한 번에', async () => {
      const { ledger, call } = await ready();
      await ledger.markAlerted(['trial-reminder', 'game-rooms-sweep'], 9);
      const [sql, params] = call();
      expect(sql).toMatch(/WHERE job_id IN \(\?, \?\)/);
      expect(params).toEqual([9, 'trial-reminder', 'game-rooms-sweep']);
    });

    it('쓰기 실패는 삼킨다 (작업 결과를 바꾸지 않음)', async () => {
      const { ledger, query } = await ready();
      query.mockRejectedValue(new Error('lock wait timeout'));
      await expect(ledger.recordStart('trial-reminder', 1, 2)).resolves.toBeUndefined();
      await expect(
        ledger.recordResult('trial-reminder', 1, true, undefined, 2),
      ).resolves.toBeUndefined();
    });
  });
});
