/**
 * 현재 프로세스가 Railway Cron 러너(cron-runner.ts)인지 표시한다 (#564).
 *
 * 러너는 10분마다 새로 떠서 작업만 하고 끝난다. API 부팅용 1회성 작업(예: GroupsService의
 * 체험판 필드 backfill)은 러너에서 매번 돌 필요가 없으므로 이 표시를 보고 건너뛴다.
 * cron-runner.ts가 Nest 컨텍스트를 만들기 전에 markCronRunnerProcess()를 부른다.
 */
let cronRunnerProcess = false;

export function markCronRunnerProcess(): void {
  cronRunnerProcess = true;
}

export function isCronRunnerProcess(): boolean {
  return cronRunnerProcess;
}

/** 테스트 전용 */
export function resetCronRunnerProcessForTest(): void {
  cronRunnerProcess = false;
}
