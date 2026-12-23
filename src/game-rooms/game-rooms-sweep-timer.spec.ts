import { GameRoomsSweepTimer } from './game-rooms-sweep-timer';

/** #564 T4 (F5): 소켓 연결이 있을 때만 30초 정리, 0개가 되면 마지막 정리 1번 후 타이머 0개 */
describe('GameRoomsSweepTimer (#564)', () => {
  let sweep: jest.Mock;
  let timer: GameRoomsSweepTimer;

  beforeEach(() => {
    jest.useFakeTimers();
    sweep = jest.fn().mockResolvedValue(undefined);
    timer = new GameRoomsSweepTimer(sweep);
  });
  afterEach(() => {
    timer.stop();
    jest.useRealTimers();
  });

  it('연결이 없으면 타이머 0개, 정리도 돌지 않는다', async () => {
    expect(timer.activeTimerCount).toBe(0);
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    expect(sweep).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('연결 1개 → 30초마다 정리', async () => {
    timer.onAuthenticated('a');
    expect(timer.activeTimerCount).toBe(1);
    await jest.advanceTimersByTimeAsync(29_999);
    expect(sweep).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(sweep).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(sweep).toHaveBeenCalledTimes(3);
  });

  it('여러 연결이어도 interval은 1개', () => {
    timer.onAuthenticated('a');
    timer.onAuthenticated('b');
    timer.onAuthenticated('a'); // 같은 id 중복
    expect(timer.connectedCount).toBe(2);
    expect(jest.getTimerCount()).toBe(1);
  });

  it('마지막 연결이 끊기면 interval 정지 → 35초 뒤 마지막 정리 1번 → 타이머 0개', async () => {
    timer.onAuthenticated('a');
    timer.onAuthenticated('b');
    timer.onDisconnected('a');
    expect(timer.activeTimerCount).toBe(1); // b가 남아 interval 유지
    timer.onDisconnected('b');
    expect(timer.activeTimerCount).toBe(1); // 마지막 정리 timeout만
    await jest.advanceTimersByTimeAsync(GameRoomsSweepTimer.FINAL_DELAY_MS - 1);
    expect(sweep).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(timer.activeTimerCount).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    expect(sweep).toHaveBeenCalledTimes(1);
  });

  it('마지막 정리 대기 중 다시 연결되면 마지막 정리를 취소하고 interval 재시작', async () => {
    timer.onAuthenticated('a');
    timer.onDisconnected('a');
    timer.onAuthenticated('c');
    expect(jest.getTimerCount()).toBe(1);
    await jest.advanceTimersByTimeAsync(30_000);
    expect(sweep).toHaveBeenCalledTimes(1);
  });

  it('인증되지 않은 소켓의 disconnect는 무시한다', () => {
    timer.onDisconnected('never-authed');
    expect(jest.getTimerCount()).toBe(0);
  });

  it('정리가 30초를 넘겨도 겹쳐 실행하지 않는다', async () => {
    let release!: () => void;
    sweep.mockImplementation(() => new Promise<void>((r) => (release = r)));
    timer.onAuthenticated('a');
    await jest.advanceTimersByTimeAsync(90_000);
    expect(sweep).toHaveBeenCalledTimes(1);
    release();
    await jest.advanceTimersByTimeAsync(30_000);
    expect(sweep).toHaveBeenCalledTimes(2);
  });

  it('정리 실패는 삼키고 다음 틱에 다시 돈다', async () => {
    sweep.mockRejectedValueOnce(new Error('db'));
    timer.onAuthenticated('a');
    await jest.advanceTimersByTimeAsync(60_000);
    expect(sweep).toHaveBeenCalledTimes(2);
  });

  it('stop() 뒤에는 타이머 0개, 다시 켜지지 않는다', () => {
    timer.onAuthenticated('a');
    timer.stop();
    expect(jest.getTimerCount()).toBe(0);
    timer.onAuthenticated('b');
    expect(jest.getTimerCount()).toBe(0);
  });
});
