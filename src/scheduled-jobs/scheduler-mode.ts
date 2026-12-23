/**
 * SCHEDULER_MODE 판정 (#564).
 *
 * - in_process (기본값): API가 예약 작업을 #564 이전과 같은 cron 표현식으로 직접 돌린다.
 * - external: API는 예약 작업을 등록하지 않는다. Railway Cron 서비스(cron-runner.ts)가 돌린다.
 *
 * 값이 없거나 잘못되면 in_process로 동작한다(fail-safe). 코드가 먼저 운영에 반영돼도
 * Cron 서비스가 생기기 전까지 알림이 끊기지 않게 하려는 것이다.
 */
export type SchedulerMode = 'in_process' | 'external';

export interface SchedulerModeResult {
  mode: SchedulerMode;
  /** 잘못된 값이 들어왔을 때 남길 경고. 정상이면 null */
  warning: string | null;
}

export function resolveSchedulerMode(
  raw: string | undefined = process.env.SCHEDULER_MODE,
): SchedulerModeResult {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === '' || v === 'in_process') return { mode: 'in_process', warning: null };
  if (v === 'external') return { mode: 'external', warning: null };
  return {
    mode: 'in_process',
    warning: `[scheduler] SCHEDULER_MODE=${raw} 은(는) 알 수 없는 값 → in_process로 동작 (허용: in_process | external)`,
  };
}
