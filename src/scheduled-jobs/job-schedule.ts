/**
 * 예약 작업 목록과 회차 판정 (#564).
 *
 * 모든 예약 작업의 "언제 도는가"를 이 파일 한 곳에서 정의한다. DB·Nest 의존이 없는 순수 모듈이라
 * API 내부 실행(SCHEDULER_MODE=in_process)과 Railway Cron 러너(cron-runner.ts)가 함께 쓴다.
 *
 * - inProcessCron: API 안에서 돌 때 쓰는 cron 표현식. #564 이전 각 서비스의 @Cron 값과 글자까지 같다.
 *   null이면 API 안에서는 cron으로 등록하지 않는다(게임방 정리는 소켓 연결이 있을 때만 도는 타이머가 맡는다).
 * - isDue(slot, local): 러너(10분마다 실행)가 이번 회차에 이 작업을 돌릴지 판정한다.
 *   "서버 TZ" 작업은 local(프로세스 로컬 시각 = TZ 환경변수, node-cron과 같은 기준)으로,
 *   UTC 작업은 slot.getUTC*로 판정한다. 러너와 API의 TZ 값이 같아야 #564 이전과 같은 시각에 돈다.
 *
 * 배열 순서가 러너의 실행 순서다. 시각이 중요한 정기전 알림을 맨 앞에 둔다.
 *
 * 지연·누락 보정 (#564 QA 반영):
 * - slotOf()는 내림(floor)이다. Railway Cron은 일찍 시작하지 않고 몇 분 늦게 시작할 수 있으므로,
 *   00:06에 시작한 실행은 00:00 회차다 (반올림하면 00:10이 되어 매시·매일 작업이 빠졌다).
 * - catchUpMs: 정해진 회차가 지난 뒤에도 이 시간 안이면 "아직 성공하지 않은 회차"를 보충 실행한다.
 *   보충 여부는 실행 기록(scheduled_job_runs, JobRunLedger)의 마지막 성공 회차로 판정한다
 *   (planDispatch). 실행 기록을 쓸 수 없으면 정시 회차만 실행한다.
 */

export type ScheduledJobId =
  | 'club-event-reminder'
  | 'creation-request-reminder'
  | 'email-auth-purge'
  | 'auth-session-cleanup'
  | 'deleted-account-trial-purge'
  | 'trial-reminder'
  | 'system-notice-daily'
  | 'game-rooms-sweep';

export interface ScheduledJobSpec {
  id: ScheduledJobId;
  /** 사람이 읽는 설명 (--list 출력용) */
  description: string;
  /** API 내부 실행 시 cron 표현식. null이면 API에서 cron으로 등록하지 않음 */
  inProcessCron: string | null;
  /** inProcessCron의 시간대. 없으면 프로세스 로컬(TZ) */
  timeZone?: 'UTC';
  /** 러너 실행 조건 설명 (--list 출력용) */
  runnerRule: string;
  /** 러너 회차(slot, 10분 단위 시각)에 이 작업을 돌릴지. local은 slot의 로컬 시·분 */
  isDue(slot: Date, local: LocalTime): boolean;
  /** 정시 회차가 지난 뒤 보충 실행을 허용하는 시간. 0이면 보충 없음(매 회차 작업) */
  catchUpMs: number;
  /** 마지막 성공이 이보다 오래되면 지연 경고 (Discord, 같은 작업 6시간에 1번) */
  staleAfterMs: number;
}

/** 회차의 로컬(서버 TZ) 시·분 */
export interface LocalTime {
  hours: number;
  minutes: number;
}

/** 러너 실행 주기. Railway Cron 서비스 스케줄 `*\/10 * * * *`와 같아야 한다. */
export const RUNNER_INTERVAL_MINUTES = 10;
const RUNNER_INTERVAL_MS = RUNNER_INTERVAL_MINUTES * 60_000;

const MIN = 60_000;
const HOUR = 60 * MIN;
/** 매 회차 작업: 보충 없음(다음 회차가 곧 온다), 35분 동안 성공이 없으면 경고 */
const EVERY_SLOT = { catchUpMs: 0, staleAfterMs: 35 * MIN } as const;
/** 매시 작업: 같은 시간 안(50분)에서 보충, 2시간 10분 동안 성공이 없으면 경고 */
const HOURLY = { catchUpMs: 50 * MIN, staleAfterMs: 2 * HOUR + 10 * MIN } as const;
/** 매일 작업: 6시간 안에서 보충, 26시간 동안 성공이 없으면 경고 */
const DAILY = { catchUpMs: 6 * HOUR, staleAfterMs: 26 * HOUR } as const;

const localAt = (h: number, m: number) => (_slot: Date, local: LocalTime) =>
  local.hours === h && local.minutes === m;

export const SCHEDULED_JOB_SPECS: readonly ScheduledJobSpec[] = [
  {
    id: 'club-event-reminder',
    description: '정기전 시작 60분 전 알림 (ClubEventReminderService.run)',
    inProcessCron: '0 */10 * * * *',
    runnerRule: '매 회차 (10분)',
    isDue: () => true,
    ...EVERY_SLOT,
  },
  {
    id: 'creation-request-reminder',
    description: '미처리 클럽 생성 신청 재알림 (CreationRequestReminderService.run)',
    // CronExpression.EVERY_HOUR
    inProcessCron: '0 0-23/1 * * *',
    runnerRule: '매시 00분',
    isDue: (_slot, local) => local.minutes === 0,
    ...HOURLY,
  },
  {
    id: 'email-auth-purge',
    description: '보관 기간 지난 이메일 인증 기록 삭제 (EmailService.purgeOldAuthRecords)',
    // CronExpression.EVERY_HOUR
    inProcessCron: '0 0-23/1 * * *',
    runnerRule: '매시 00분',
    isDue: (_slot, local) => local.minutes === 0,
    ...HOURLY,
  },
  {
    id: 'auth-session-cleanup',
    description: '폐기·만료 후 30일 지난 세션 삭제 (AuthSessionService.cleanupExpired)',
    inProcessCron: '0 30 4 * * *',
    runnerRule: '서버 TZ 04:30',
    isDue: localAt(4, 30),
    ...DAILY,
  },
  {
    id: 'deleted-account-trial-purge',
    description:
      '보관 기간 지난 탈퇴 계정 체험 기록 파기 (DeletedAccountTrialCleanupService.purgeExpired)',
    inProcessCron: '0 40 4 * * *',
    runnerRule: '서버 TZ 04:40',
    isDue: localAt(4, 40),
    ...DAILY,
  },
  {
    id: 'trial-reminder',
    description: '클럽 체험판 D-3·D-1·만료 알림 (TrialReminderService.run)',
    // CronExpression.EVERY_DAY_AT_9AM
    inProcessCron: '0 09 * * *',
    runnerRule: '서버 TZ 09:00',
    isDue: localAt(9, 0),
    ...DAILY,
  },
  {
    id: 'system-notice-daily',
    description: '반복 공지 푸시 (SystemNoticesService.runDailyBroadcasts)',
    inProcessCron: '0 0 * * *',
    timeZone: 'UTC',
    runnerRule: 'UTC 00:00 (KST 09:00)',
    isDue: (slot) => slot.getUTCHours() === 0 && slot.getUTCMinutes() === 0,
    ...DAILY,
  },
  {
    id: 'game-rooms-sweep',
    description:
      '끊긴 게임방 참가자 정리 + 오래된·빈 방 삭제 (GameRoomsService.sweepStale, broadcast 없음)',
    // API 안에서는 소켓 연결이 있을 때만 30초 타이머(GameRoomsSweepTimer)가 돈다.
    inProcessCron: null,
    runnerRule: '매 회차 (10분)',
    isDue: () => true,
    ...EVERY_SLOT,
  },
];

export const SCHEDULED_JOB_IDS: readonly ScheduledJobId[] = SCHEDULED_JOB_SPECS.map((s) => s.id);

export function isScheduledJobId(v: string): v is ScheduledJobId {
  return (SCHEDULED_JOB_IDS as readonly string[]).includes(v);
}

export function getJobSpec(id: ScheduledJobId): ScheduledJobSpec {
  const spec = SCHEDULED_JOB_SPECS.find((s) => s.id === id);
  if (!spec) throw new Error(`unknown scheduled job: ${id}`);
  return spec;
}

/**
 * 컨테이너 시계가 조금 빠를 때를 위한 여유. 정각보다 1분 안쪽으로 일찍 시작하면 그 정각 회차로 본다.
 */
export const SLOT_EARLY_TOLERANCE_MS = 60_000;

/**
 * 러너 회차 시각 = (실행 시각 + 1분)을 10분 단위로 내림.
 * Railway Cron은 정해진 시각보다 일찍 시작하지 않고, 몇 분 늦게 시작할 수 있다(공식 문서).
 * 그래서 늦게 시작한 실행은 원래 회차로 판정한다.
 * 예: 00:06 → 00:00, 04:36 → 04:30(04:40 작업을 일찍 돌리지 않음), 03:59:30 → 04:00, 03:58 → 03:50.
 * 9분 넘게 늦어 다음 회차로 넘어간 경우는 실행 기록으로 보충한다(planDispatch).
 */
export function slotOf(now: Date): Date {
  const t = now.getTime() + SLOT_EARLY_TOLERANCE_MS;
  return new Date(Math.floor(t / RUNNER_INTERVAL_MS) * RUNNER_INTERVAL_MS);
}

/**
 * slot의 로컬 시·분. timeZone을 생략하면 프로세스 로컬(TZ 환경변수)을 쓴다 — 운영 경로.
 * timeZone은 테스트·--plan 확인용이다 (jest는 process.env.TZ 변경이 Date에 반영되지 않는다).
 */
export function localTimeOf(slot: Date, timeZone?: string): LocalTime {
  if (!timeZone) return { hours: slot.getHours(), minutes: slot.getMinutes() };
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(slot);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return { hours: get('hour'), minutes: get('minute') };
}

/** 이 회차에 돌 작업 (배열 순서 유지). timeZone은 localTimeOf 참고 */
export function jobsDueAt(slot: Date, timeZone?: string): ScheduledJobSpec[] {
  const local = localTimeOf(slot, timeZone);
  return SCHEDULED_JOB_SPECS.filter((s) => s.isDue(slot, local));
}

/** API 내부 실행 모드에서 cron으로 등록할 작업 */
export function inProcessJobSpecs(): ScheduledJobSpec[] {
  return SCHEDULED_JOB_SPECS.filter((s) => s.inProcessCron !== null);
}

/** 실행 기록(scheduled_job_runs) 1행 중 디스패치에 필요한 값. 시각은 epoch ms */
export interface JobRunState {
  /** 마지막으로 성공한 회차 */
  lastSuccessSlotMs: number | null;
  /** 마지막으로 시도한 정시 회차(보충 실행이면 원래 회차) */
  lastDueSlotMs: number | null;
  /** lastDueSlotMs 회차를 몇 번 시도했는지 */
  attemptsForDueSlot: number;
}

/** 같은 정시 회차를 실패로 다시 시도하는 최대 횟수 (매시·매일 작업. 실패 알림이 10분마다 쌓이지 않게) */
export const MAX_ATTEMPTS_PER_DUE_SLOT = 3;

/**
 * - on-time: 정시 회차
 * - catch-up / retry: 실행 기록 기반 보충·재시도
 * - repeat: 실행 기록이 없을 때(ledger=off) 바로 앞 정시 회차를 한 번 더 실행 (#564 QA 3차)
 * - manual: --job 수동 실행
 */
export type DispatchReason = 'on-time' | 'catch-up' | 'retry' | 'repeat' | 'manual';

export interface DispatchDecision {
  id: ScheduledJobId;
  /** 이 실행이 맡는 정시 회차 */
  dueSlot: Date;
  reason: DispatchReason;
}

/**
 * slot 기준 catchUpMs 안에서 가장 최근의 정시 회차. 없으면 null.
 * 매 회차 작업(catchUpMs=0)은 항상 slot이다.
 */
export function latestDueSlot(spec: ScheduledJobSpec, slot: Date, timeZone?: string): Date | null {
  for (let back = 0; back <= spec.catchUpMs; back += RUNNER_INTERVAL_MS) {
    const s = new Date(slot.getTime() - back);
    if (spec.isDue(s, localTimeOf(s, timeZone))) return s;
  }
  return null;
}

/**
 * 이번 회차에 실행할 작업을 정한다 (배열 순서 유지).
 *
 * ledger가 null(실행 기록을 쓸 수 없음 — 테이블이 없거나 읽기 실패):
 * - 정시 회차인 작업을 실행한다.
 * - 매시·매일 작업(catchUpMs ≥ 10분)은 바로 앞 회차가 정시였으면 이번 회차에 한 번 더 실행한다(reason=repeat).
 *   앞 회차가 건너뛰어졌거나(SKIPPED) 9분 넘게 늦어 이번 회차로 넘어온 경우에도 빠지지 않게 하려는 것이다.
 *   기록이 없어 앞 회차의 성공 여부를 모르므로 항상 반복한다. 모든 작업은 다시 돌아도 결과가 같거나
 *   자체 중복 방지 플래그가 있어 두 번째 실행은 할 일이 없다(README 「예약 작업」 작업 표 "중복 방지" 열).
 *   연속 2회차 이상 빠지면 보충하지 못한다 → 실행 기록 테이블(마이그레이션)이 있어야 완전하다.
 * ledger가 있으면 작업마다 catchUpMs 안의 최근 정시 회차(dueSlot)를 구해
 * - 마지막 성공 회차 ≥ dueSlot이면 건너뛴다 (이미 성공. 같은 회차를 두 번 실행하지 않음)
 * - 같은 dueSlot을 MAX_ATTEMPTS_PER_DUE_SLOT번 실패했으면 건너뛴다 (다음 정시 회차까지 대기)
 * - 그 밖에는 실행한다. dueSlot이 이번 회차가 아니면 보충(catch-up) 또는 재시도(retry)다.
 * 기록 행이 없는 작업은 아직 한 번도 안 돈 것으로 보고 실행한다 (모든 작업은 여러 번 돌아도
 * 결과가 같거나 자체 중복 방지 플래그가 있다 — README 「예약 작업」 작업 표).
 */
export function planDispatch(
  slot: Date,
  ledger: ReadonlyMap<ScheduledJobId, JobRunState> | null,
  timeZone?: string,
): DispatchDecision[] {
  const out: DispatchDecision[] = [];
  const local = localTimeOf(slot, timeZone);
  for (const spec of SCHEDULED_JOB_SPECS) {
    if (!ledger) {
      if (spec.isDue(slot, local)) {
        out.push({ id: spec.id, dueSlot: slot, reason: 'on-time' });
      } else if (spec.catchUpMs >= RUNNER_INTERVAL_MS) {
        const prev = new Date(slot.getTime() - RUNNER_INTERVAL_MS);
        if (spec.isDue(prev, localTimeOf(prev, timeZone))) {
          out.push({ id: spec.id, dueSlot: prev, reason: 'repeat' });
        }
      }
      continue;
    }
    const due = latestDueSlot(spec, slot, timeZone);
    if (!due) continue;
    const dueMs = due.getTime();
    const st = ledger.get(spec.id);
    if (st?.lastSuccessSlotMs != null && st.lastSuccessSlotMs >= dueMs) continue;
    const triedBefore = st?.lastDueSlotMs === dueMs && st.attemptsForDueSlot > 0;
    if (triedBefore && st.attemptsForDueSlot >= MAX_ATTEMPTS_PER_DUE_SLOT) continue;
    const reason: DispatchReason = triedBefore
      ? 'retry'
      : dueMs === slot.getTime()
        ? 'on-time'
        : 'catch-up';
    out.push({ id: spec.id, dueSlot: due, reason });
  }
  return out;
}

/**
 * 실행 기록이 없을 때(ledger=off) Discord로 "기록 없음" 알림을 보낼 회차.
 * 기록이 없으니 쿨다운을 저장할 수 없어, 하루 1회차(UTC 00:00)에만 보낸다.
 */
export function isLedgerOffNoticeSlot(slot: Date): boolean {
  return slot.getUTCHours() === 0 && slot.getUTCMinutes() === 0;
}

export const LEDGER_OFF_NOTICE =
  '실행 기록 테이블(scheduled_job_runs)을 읽지 못해 보조 모드로 돌고 있습니다. ' +
  '매시·매일 작업은 정시 회차와 바로 다음 회차에 실행되어 1회차 누락까지만 보충되고, 지연 경고는 꺼져 있습니다. ' +
  '마이그레이션 CreateScheduledJobRuns 적용 여부를 확인하세요 (docs/scheduler-job-ledger.md). 하루 1번(UTC 00:00) 보냅니다.';

/** 실행 기록 중 지연 경고 판정에 필요한 값 (epoch ms) */
export interface JobRunHealth {
  lastSuccessAtMs: number | null;
  createdAtMs: number;
  lastAlertedAtMs: number | null;
}

/** 같은 작업 지연 경고는 이 간격에 1번만 */
export const STALE_ALERT_COOLDOWN_MS = 6 * 60 * 60_000;

export interface StaleJob {
  id: ScheduledJobId;
  /** 마지막 성공 시각(없으면 null) */
  lastSuccessAtMs: number | null;
  /** 마지막 성공(없으면 기록 생성) 뒤 지난 시간 */
  ageMs: number;
  staleAfterMs: number;
}

/**
 * 마지막 성공이 staleAfterMs보다 오래된 작업 (경고 쿨다운 안이면 제외).
 * 기록 행이 없는 작업은 판정하지 않는다 (처음 실행될 때 행이 생긴다).
 */
export function findStaleJobs(
  nowMs: number,
  health: ReadonlyMap<ScheduledJobId, JobRunHealth>,
): StaleJob[] {
  const out: StaleJob[] = [];
  for (const spec of SCHEDULED_JOB_SPECS) {
    const h = health.get(spec.id);
    if (!h) continue;
    const ref = h.lastSuccessAtMs ?? h.createdAtMs;
    const ageMs = nowMs - ref;
    if (ageMs <= spec.staleAfterMs) continue;
    if (h.lastAlertedAtMs != null && nowMs - h.lastAlertedAtMs < STALE_ALERT_COOLDOWN_MS) continue;
    out.push({
      id: spec.id,
      lastSuccessAtMs: h.lastSuccessAtMs,
      ageMs,
      staleAfterMs: spec.staleAfterMs,
    });
  }
  return out;
}
