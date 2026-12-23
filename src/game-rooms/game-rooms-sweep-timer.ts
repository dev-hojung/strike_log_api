import { Logger } from '@nestjs/common';
import { GameRoomsService } from './game-rooms.service';

/**
 * 게임방 정리 타이머 (#564). 이전에는 `@Cron('*\/30 * * * * *')` 두 개가 연결 여부와 상관없이
 * 30초마다 DB를 조회해서 API 서버가 Railway Serverless로 잠들 수 없었다.
 *
 * 동작:
 * - 인증에 성공한 소켓이 0개 → 1개가 되면 30초 간격 interval을 시작한다.
 * - 소켓이 0개가 되면 interval을 멈추고, 마지막 정리를 1번만 예약한다
 *   (DISCONNECT_GRACE_MS + 5초 뒤. 방금 끊긴 참가자의 grace period가 지난 뒤 정리되게).
 *   마지막 정리가 끝나면 타이머는 0개다.
 * - 실행이 겹치지 않는다(이전 정리가 아직 돌고 있으면 이번 틱은 건너뜀).
 * - stop()(모듈 종료) 뒤에는 다시 켜지지 않는다.
 *
 * 연결된 소켓이 없을 때 남는 끊긴 참가자·오래된 방(서버 재시작·잠들기 뒤)은
 * Cron 러너의 game-rooms-sweep이 10분마다 정리한다.
 */
export class GameRoomsSweepTimer {
  static readonly INTERVAL_MS = 30_000;
  static readonly FINAL_DELAY_MS = GameRoomsService.DISCONNECT_GRACE_MS + 5_000;
  /** 마지막 정리 시각에 이전 정리가 아직 돌고 있으면 이만큼 뒤에 다시 시도 */
  static readonly FINAL_RETRY_MS = 1_000;

  private readonly logger = new Logger(GameRoomsSweepTimer.name);
  private readonly clients = new Set<string>();
  private interval: NodeJS.Timeout | undefined;
  private finalTimeout: NodeJS.Timeout | undefined;
  private running = false;
  private stopped = false;

  constructor(private readonly sweep: () => Promise<void>) {}

  /** 인증에 성공한 소켓 연결 */
  onAuthenticated(clientId: string): void {
    if (this.stopped) return;
    this.clients.add(clientId);
    if (this.interval) return;
    this.clearFinal();
    this.interval = setInterval(() => void this.tick(), GameRoomsSweepTimer.INTERVAL_MS);
    this.logger.log(`sweep timer started (clients=${this.clients.size})`);
  }

  /** 소켓 연결 종료. 인증되지 않았던 소켓이면 아무것도 하지 않는다. */
  onDisconnected(clientId: string): void {
    if (!this.clients.delete(clientId)) return;
    if (this.clients.size > 0 || this.stopped) return;
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = undefined;
    }
    this.scheduleFinal(GameRoomsSweepTimer.FINAL_DELAY_MS);
    this.logger.log('sweep timer stopped (clients=0), final sweep scheduled');
  }

  /** 모듈 종료 시 타이머 전부 정리 */
  stop(): void {
    this.stopped = true;
    this.clients.clear();
    if (this.interval) clearInterval(this.interval);
    this.interval = undefined;
    this.clearFinal();
  }

  get connectedCount(): number {
    return this.clients.size;
  }

  /** 지금 걸려 있는 타이머 수 (0이면 이 클래스 때문에 깨어 있지 않음) */
  get activeTimerCount(): number {
    return (this.interval ? 1 : 0) + (this.finalTimeout ? 1 : 0);
  }

  private scheduleFinal(delayMs: number): void {
    this.clearFinal();
    this.finalTimeout = setTimeout(() => {
      this.finalTimeout = undefined;
      if (this.stopped || this.interval) return;
      if (this.running) {
        this.scheduleFinal(GameRoomsSweepTimer.FINAL_RETRY_MS);
        return;
      }
      void this.tick();
    }, delayMs);
  }

  private clearFinal(): void {
    if (this.finalTimeout) clearTimeout(this.finalTimeout);
    this.finalTimeout = undefined;
  }

  private async tick(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      await this.sweep();
    } catch (e) {
      this.logger.error(`sweep failed: ${(e as Error).message}`);
    } finally {
      this.running = false;
    }
  }
}
