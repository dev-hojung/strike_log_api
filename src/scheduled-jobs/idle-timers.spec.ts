import { Test } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { ScheduleModule, SchedulerRegistry } from '@nestjs/schedule';
import { DiscordNotifierService } from '../common/discord-notifier.service';
import { GameRoomsGateway } from '../game-rooms/game-rooms.gateway';
import { GameRoomsService } from '../game-rooms/game-rooms.service';
import { GroupsService } from '../groups/groups.service';
import { UsersService } from '../users/users.service';
import { buildCronRunnerTypeOrmOptions } from '../cron-runner.module';
import { ScheduledJobExecutor } from './scheduled-job-executor.service';
import { SchedulerBootstrap } from './scheduler-bootstrap.service';

/**
 * #564 확인 기준 "사용자 요청이 없을 때 타이머 0개"를 Nest 컨테이너 단위로 확인한다.
 * API에서 타이머를 만들던 두 곳(예약 작업 등록·게임방 정리)을 실제 ScheduleModule과 함께 띄우고,
 * 띄우기 전후 process.getActiveResourcesInfo()의 Timeout 수가 같은지 본다.
 * (DB 연결 풀의 유휴 동작은 docs/scheduler-idle-check.md에 근거를 남긴다.)
 */
describe('유휴 상태 타이머 0개 (#564)', () => {
  const timeouts = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  const savedMode = process.env.SCHEDULER_MODE;
  afterEach(() => {
    if (savedMode === undefined) delete process.env.SCHEDULER_MODE;
    else process.env.SCHEDULER_MODE = savedMode;
  });

  const boot = async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ScheduleModule.forRoot()],
      providers: [
        SchedulerBootstrap,
        GameRoomsGateway,
        { provide: ScheduledJobExecutor, useValue: { execute: jest.fn() } },
        {
          provide: GameRoomsService,
          useValue: {
            getStalePeers: jest.fn().mockResolvedValue([]),
            cleanupStaleEntries: jest.fn(),
          },
        },
        { provide: JwtService, useValue: { verifyAsync: jest.fn() } },
        { provide: DiscordNotifierService, useValue: { notifyError: jest.fn() } },
        { provide: UsersService, useValue: {} },
        { provide: GroupsService, useValue: {} },
      ],
    }).compile();
    const app = moduleRef.createNestApplication({ logger: false });
    await app.init();
    return app;
  };

  it('SCHEDULER_MODE=external + 소켓 연결 없음 → 등록된 cron 0개, 새 Timeout 0개', async () => {
    process.env.SCHEDULER_MODE = 'external';
    const before = timeouts();
    const app = await boot();
    try {
      expect(app.get(SchedulerRegistry).getCronJobs().size).toBe(0);
      expect(app.get(SchedulerRegistry).getIntervals()).toEqual([]);
      expect(app.get(SchedulerRegistry).getTimeouts()).toEqual([]);
      expect(app.get(GameRoomsGateway).sweepTimer.activeTimerCount).toBe(0);
      expect(timeouts()).toBe(before);
    } finally {
      await app.close();
    }
  });

  it('비교: in_process(기본)이면 cron 7개가 타이머를 잡는다 → 잠들 수 없음', async () => {
    delete process.env.SCHEDULER_MODE;
    const before = timeouts();
    const app = await boot();
    try {
      expect(app.get(SchedulerRegistry).getCronJobs().size).toBe(7);
      expect(timeouts()).toBeGreaterThan(before);
    } finally {
      await app.close();
    }
    expect(timeouts()).toBe(before); // 종료 시 전부 정리
  });

  it('러너 TypeORM 옵션: 마이그레이션을 실행하지 않는다', () => {
    const cs = { get: (_k: string, d?: unknown) => d } as never;
    expect(buildCronRunnerTypeOrmOptions(cs)).toMatchObject({ migrationsRun: false, poolSize: 3 });
  });
});
