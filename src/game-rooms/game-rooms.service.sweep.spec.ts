import { GameRoomsService } from './game-rooms.service';

/** #564: 연결이 없을 때 Cron 러너가 부르는 보조 정리 (broadcast 없음) */
describe('GameRoomsService.sweepStale (#564)', () => {
  const make = () => {
    const svc = new GameRoomsService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { notifyError: jest.fn() } as never,
    );
    const getStalePeers = jest.spyOn(svc, 'getStalePeers');
    const leave = jest.spyOn(svc, 'leaveRoomIfAbandoned');
    const cleanupStaleEntries = jest.spyOn(svc, 'cleanupStaleEntries').mockResolvedValue(undefined);
    return { svc, getStalePeers, leave, cleanupStaleEntries };
  };

  it('끊긴 참가자 leave → 오래된·빈 방 정리, leave 수를 돌려준다', async () => {
    const { svc, getStalePeers, leave, cleanupStaleEntries } = make();
    getStalePeers.mockResolvedValue([
      { room_id: 'r1', user_id: 'a' },
      { room_id: 'r2', user_id: 'b' },
    ] as never);
    leave.mockResolvedValue(true);
    await expect(svc.sweepStale()).resolves.toBe(2);
    expect(leave).toHaveBeenNthCalledWith(1, 'r1', 'a', expect.any(Date));
    expect(leave).toHaveBeenNthCalledWith(2, 'r2', 'b', expect.any(Date));
    expect(cleanupStaleEntries).toHaveBeenCalledTimes(1);
  });

  it('러너 기준은 grace(30초)가 아니라 2분이다 — getStalePeers·leave에 같은 cutoff를 넘긴다', async () => {
    const { svc, getStalePeers, leave } = make();
    getStalePeers.mockResolvedValue([{ room_id: 'r1', user_id: 'a' }] as never);
    leave.mockResolvedValue(true);
    const now = new Date('2026-12-24T00:10:00Z');
    await svc.sweepStale({ now });
    const cutoff = new Date('2026-12-24T00:08:00Z');
    expect(GameRoomsService.RUNNER_STALE_PEER_MS).toBe(2 * 60_000);
    expect(getStalePeers).toHaveBeenCalledWith(cutoff);
    expect(leave).toHaveBeenCalledWith('r1', 'a', cutoff);
  });

  it('연결된 참가자가 있어 건너뛴 건(false)은 leave 수에 넣지 않는다', async () => {
    const { svc, getStalePeers, leave } = make();
    getStalePeers.mockResolvedValue([
      { room_id: 'r1', user_id: 'a' },
      { room_id: 'r2', user_id: 'b' },
    ] as never);
    leave.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await expect(svc.sweepStale()).resolves.toBe(1);
  });

  it('한 명 leave 실패는 건너뛰고 나머지·방 정리는 계속한다', async () => {
    const { svc, getStalePeers, leave, cleanupStaleEntries } = make();
    getStalePeers.mockResolvedValue([
      { room_id: 'r1', user_id: 'a' },
      { room_id: 'r2', user_id: 'b' },
    ] as never);
    leave.mockRejectedValueOnce(new Error('deadlock')).mockResolvedValue(true);
    await expect(svc.sweepStale()).resolves.toBe(1);
    expect(cleanupStaleEntries).toHaveBeenCalledTimes(1);
  });

  it('끊긴 참가자 조회 실패는 예외로 전파한다 (러너가 실패로 기록·알림)', async () => {
    const { svc, getStalePeers, cleanupStaleEntries } = make();
    getStalePeers.mockRejectedValue(new Error('db down'));
    await expect(svc.sweepStale()).rejects.toThrow('db down');
    expect(cleanupStaleEntries).not.toHaveBeenCalled();
  });
});
