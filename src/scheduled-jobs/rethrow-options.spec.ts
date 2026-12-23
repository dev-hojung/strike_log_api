import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuthSessionService } from '../auth/auth-session.service';
import { EmailService } from '../email/email.service';
import { GameRoomsService } from '../game-rooms/game-rooms.service';
import { SystemNoticesService } from '../system-notices/system-notices.service';

/**
 * #564 QA 중간: 원래 오류를 삼키던 예약 작업 함수가 `{ rethrow: true }`일 때만 오류를 다시 던지는지.
 * 옵션 없이 부르면 #564 이전과 같다(로그·기존 Discord 알림만, 예외 없음).
 * rethrow일 때 Discord 알림은 ScheduledJobExecutor가 1번 보내므로 함수 안에서는 보내지 않는다.
 */
describe('예약 작업 함수 rethrow 옵션 (#564 QA)', () => {
  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterAll(() => jest.restoreAllMocks());

  const dbDown = () => Promise.reject(new Error('db down'));

  it('EmailService.purgeOldAuthRecords', async () => {
    const svc = new EmailService(
      { get: () => 'k' } as unknown as ConfigService,
      { delete: jest.fn(dbDown) } as never,
    );
    await expect(svc.purgeOldAuthRecords()).resolves.toBe(0);
    await expect(svc.purgeOldAuthRecords({ rethrow: true })).rejects.toThrow('db down');
  });

  it('AuthSessionService.cleanupExpired', async () => {
    const qb = {
      delete: () => qb,
      from: () => qb,
      where: () => qb,
      orWhere: () => qb,
      execute: jest.fn(dbDown),
    };
    const self = {
      now: () => new Date('2026-12-24T00:00:00Z'),
      sessions: { createQueryBuilder: () => qb },
      logger: new Logger('t'),
    };
    const call = (opts?: { rethrow?: boolean }) =>
      AuthSessionService.prototype.cleanupExpired.call(self, opts);
    await expect(call()).resolves.toBeUndefined();
    await expect(call({ rethrow: true })).rejects.toThrow('db down');
  });

  it('SystemNoticesService.runDailyBroadcasts: rethrow면 함수 안 Discord 알림은 보내지 않는다', async () => {
    const qb = { where: () => qb, andWhere: () => qb, getMany: jest.fn(dbDown) };
    const discord = { notifyError: jest.fn().mockResolvedValue(undefined) };
    const svc = new SystemNoticesService(
      { createQueryBuilder: () => qb } as never,
      {} as never,
      discord as never,
    );
    await expect(svc.runDailyBroadcasts()).resolves.toBeUndefined();
    expect(discord.notifyError).toHaveBeenCalledTimes(1);
    await expect(svc.runDailyBroadcasts({ rethrow: true })).rejects.toThrow('db down');
    expect(discord.notifyError).toHaveBeenCalledTimes(1);
  });

  describe('GameRoomsService', () => {
    const make = (roomRepo: object) => {
      const discord = { notifyError: jest.fn().mockResolvedValue(undefined) };
      const svc = new GameRoomsService(
        {} as never,
        roomRepo as never, // 2번째 인자가 roomRepository
        {} as never,
        {} as never,
        discord as never,
      );
      return { svc, discord };
    };

    it('cleanupStaleEntries: 게이트웨이 타이머(옵션 없음)는 삼키고, rethrow면 던진다', async () => {
      const { svc, discord } = make({ delete: jest.fn(dbDown) });
      await expect(svc.cleanupStaleEntries()).resolves.toBeUndefined();
      expect(discord.notifyError).toHaveBeenCalledTimes(1);
      await expect(svc.cleanupStaleEntries({ rethrow: true })).rejects.toThrow('db down');
      expect(discord.notifyError).toHaveBeenCalledTimes(1);
    });

    it('sweepStale rethrow: leave 실패가 있으면 나머지·방 정리를 끝낸 뒤 던진다', async () => {
      const { svc } = make({});
      jest.spyOn(svc, 'getStalePeers').mockResolvedValue([
        { room_id: 'r1', user_id: 'a' },
        { room_id: 'r2', user_id: 'b' },
      ] as never);
      const leave = jest
        .spyOn(svc, 'leaveRoomIfAbandoned')
        .mockRejectedValueOnce(new Error('deadlock'))
        .mockResolvedValue(true);
      const cleanup = jest.spyOn(svc, 'cleanupStaleEntries').mockResolvedValue(undefined);
      await expect(svc.sweepStale({ rethrow: true })).rejects.toThrow(
        '[sweepStale] leaveRoom failed 1건: deadlock',
      );
      expect(leave).toHaveBeenCalledTimes(2);
      expect(cleanup).toHaveBeenCalledWith({ rethrow: true });
    });
  });
});
