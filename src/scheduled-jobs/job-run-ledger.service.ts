import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { JobRunHealth, JobRunState, ScheduledJobId, isScheduledJobId } from './job-schedule';

/** scheduled_job_runs 1행 (시각은 모두 epoch ms, BIGINT — 서버 TZ와 무관하게 비교하려고) */
export interface JobRunRecord extends JobRunState, JobRunHealth {
  id: ScheduledJobId;
  lastStartedAtMs: number | null;
  lastError: string | null;
}

export const JOB_RUNS_TABLE = 'scheduled_job_runs';
const ER_NO_SUCH_TABLE = 1146;
const MAX_ERROR_LEN = 500;

/**
 * 예약 작업 실행 기록 (#564 QA 반영, PRD F7). Cron 러너만 쓴다.
 *
 * - load(): 기록 전체를 읽는다. 테이블이 없거나 읽기에 실패하면 null을 돌려주고 이번 실행은
 *   "기록 없음" 보조 모드(정시 회차 + 매시·매일 작업은 다음 회차에 1번 더, 지연 경고 없음)로 동작한다.
 *   테이블은 마이그레이션 `CreateScheduledJobRuns`(docs/scheduler-job-ledger.md 초안)가 만든다.
 * - recordStart / recordResult / markAlerted: 쓰기 실패는 경고 로그만 남기고 삼킨다.
 *   작업 자체의 성공·실패를 기록 실패 때문에 바꾸지 않는다. 성공 기록이 빠지면 다음 회차에
 *   보충 실행될 수 있는데, 모든 작업은 여러 번 돌아도 안전하다(README 작업 표).
 */
@Injectable()
export class JobRunLedger {
  private readonly logger = new Logger(JobRunLedger.name);
  private available = false;

  constructor(private readonly dataSource: DataSource) {}

  /** 마지막 load()가 성공했는지 */
  isAvailable(): boolean {
    return this.available;
  }

  async load(): Promise<Map<ScheduledJobId, JobRunRecord> | null> {
    try {
      const rows: Array<Record<string, unknown>> = await this.dataSource.query(
        `SELECT job_id, last_due_slot_ms, attempts_for_due_slot, last_success_slot_ms,
                last_started_at_ms, last_success_at_ms, last_error, last_alerted_at_ms, created_at_ms
           FROM \`${JOB_RUNS_TABLE}\``,
      );
      const map = new Map<ScheduledJobId, JobRunRecord>();
      for (const r of rows) {
        const id = String(r.job_id);
        if (!isScheduledJobId(id)) continue; // 없어진 작업의 옛 행은 무시
        map.set(id, {
          id,
          lastDueSlotMs: num(r.last_due_slot_ms),
          attemptsForDueSlot: num(r.attempts_for_due_slot) ?? 0,
          lastSuccessSlotMs: num(r.last_success_slot_ms),
          lastStartedAtMs: num(r.last_started_at_ms),
          lastSuccessAtMs: num(r.last_success_at_ms),
          lastError: typeof r.last_error === 'string' ? r.last_error : null,
          lastAlertedAtMs: num(r.last_alerted_at_ms),
          createdAtMs: num(r.created_at_ms) ?? 0,
        });
      }
      this.available = true;
      return map;
    } catch (err) {
      this.available = false;
      const e = err as { errno?: number; message?: string };
      if (e?.errno === ER_NO_SUCH_TABLE) {
        this.logger.warn(
          `[ledger] ${JOB_RUNS_TABLE} 테이블이 없어 보조 모드로 동작합니다 (정시 회차 + 매시·매일 작업은 다음 회차에 1번 더, 지연 경고 없음)`,
        );
      } else {
        this.logger.warn(`[ledger] 실행 기록을 읽지 못해 보조 모드로 동작합니다: ${e?.message}`);
      }
      return null;
    }
  }

  /**
   * 실행 시작. 같은 정시 회차를 다시 시도하면 attempts_for_due_slot을 1 올리고, 새 회차면 1로 되돌린다.
   * ON DUPLICATE KEY UPDATE는 왼쪽부터 차례로 적용되므로 attempts를 last_due_slot_ms보다 먼저 계산한다.
   */
  async recordStart(id: ScheduledJobId, dueSlotMs: number, nowMs: number): Promise<void> {
    if (!this.available) return;
    await this.write(
      'recordStart',
      `INSERT INTO \`${JOB_RUNS_TABLE}\`
         (job_id, last_due_slot_ms, attempts_for_due_slot, last_started_at_ms, created_at_ms)
       VALUES (?, ?, 1, ?, ?)
       ON DUPLICATE KEY UPDATE
         attempts_for_due_slot = IF(last_due_slot_ms <=> VALUES(last_due_slot_ms),
                                    attempts_for_due_slot + 1, 1),
         last_due_slot_ms = VALUES(last_due_slot_ms),
         last_started_at_ms = VALUES(last_started_at_ms)`,
      [id, dueSlotMs, nowMs, nowMs],
    );
  }

  /** 실행 결과. 성공이면 마지막 성공 회차를 dueSlot 이상으로 올린다(되돌리지 않음). */
  async recordResult(
    id: ScheduledJobId,
    dueSlotMs: number,
    ok: boolean,
    error: string | undefined,
    nowMs: number,
  ): Promise<void> {
    if (!this.available) return;
    if (ok) {
      await this.write(
        'recordResult',
        `UPDATE \`${JOB_RUNS_TABLE}\`
            SET last_success_slot_ms = GREATEST(COALESCE(last_success_slot_ms, 0), ?),
                last_success_at_ms = ?,
                last_error = NULL
          WHERE job_id = ?`,
        [dueSlotMs, nowMs, id],
      );
    } else {
      await this.write(
        'recordResult',
        `UPDATE \`${JOB_RUNS_TABLE}\` SET last_error = ? WHERE job_id = ?`,
        [(error ?? 'failed').slice(0, MAX_ERROR_LEN), id],
      );
    }
  }

  async markAlerted(ids: readonly ScheduledJobId[], nowMs: number): Promise<void> {
    if (!this.available || ids.length === 0) return;
    await this.write(
      'markAlerted',
      `UPDATE \`${JOB_RUNS_TABLE}\` SET last_alerted_at_ms = ? WHERE job_id IN (${ids
        .map(() => '?')
        .join(', ')})`,
      [nowMs, ...ids],
    );
  }

  private async write(op: string, sql: string, params: unknown[]): Promise<void> {
    try {
      await this.dataSource.query(sql, params);
    } catch (err) {
      this.logger.warn(`[ledger] ${op} 실패(작업 결과는 그대로): ${(err as Error)?.message}`);
    }
  }
}

/** mysql2는 BIGINT를 문자열로 줄 수 있다(TypeORM 기본 bigNumberStrings) */
function num(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
