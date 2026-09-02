import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { GamesService } from './games.service';
import { Game } from './entities/game.entity';
import { Frame } from './entities/frame.entity';
import { GameSeries } from './entities/game-series.entity';

/**
 * getSkillStats(볼링 특화 지표) 계산 검증.
 * 리포지토리만 목킹하고 집계 로직 자체를 확인한다.
 */
describe('GamesService.getSkillStats', () => {
  let service: GamesService;
  const findMock = jest.fn();

  /** frame_number 순서대로 [1구, 2구, 3구?] 배열을 프레임 엔티티로 변환 */
  const toFrames = (rolls: (number | null)[][]) =>
    rolls.map((r, i) => ({
      frame_number: i + 1,
      first_roll: r[0] ?? null,
      second_roll: r[1] ?? null,
      third_roll: r[2] ?? null,
    }));

  const game = (rolls: (number | null)[][], total = 0) => ({
    play_date: new Date().toISOString().slice(0, 10),
    total_score: total,
    frames: toFrames(rolls),
  });

  beforeEach(async () => {
    findMock.mockReset();
    const noopRepo = { find: jest.fn(), findOne: jest.fn() };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        GamesService,
        { provide: getRepositoryToken(Game), useValue: { find: findMock } },
        { provide: getRepositoryToken(Frame), useValue: noopRepo },
        { provide: getRepositoryToken(GameSeries), useValue: noopRepo },
      ],
    })
      // GamesService가 주입받는 나머지 협력자는 이 테스트에서 쓰이지 않는다.
      .useMocker(() => ({}))
      .compile();

    service = module.get<GamesService>(GamesService);
  });

  it('기록이 없으면 비율은 null, 카운트는 0', async () => {
    findMock.mockResolvedValue([]);
    const r = await service.getSkillStats('u1');
    expect(r.gameCount).toBe(0);
    expect(r.spareConversionRate).toBeNull();
    expect(r.firstBallAverage).toBeNull();
    expect(r.doubles).toBe(0);
  });

  it('스페어 전환율 = 성공 / 시도(1구 미스트라이크)', async () => {
    // 1~10프레임: 스페어 2회 성공, 오픈 2회, 나머지는 스트라이크
    findMock.mockResolvedValue([
      game([
        [10], // 스트라이크 → 시도 아님
        [7, 3], // 스페어 성공
        [5, 2], // 오픈
        [6, 4], // 스페어 성공
        [4, 3], // 오픈
        [10],
        [10],
        [10],
        [10],
        [10, 10, 10],
      ]),
    ]);
    const r = await service.getSkillStats('u1');
    expect(r.spareChances).toBe(4);
    expect(r.spareConverted).toBe(2);
    expect(r.spareConversionRate).toBe(50);
  });

  it('어려운 스페어는 1구 5핀 이하 상황만 센다', async () => {
    findMock.mockResolvedValue([
      game([
        [3, 7], // 어려움 + 성공
        [4, 2], // 어려움 + 실패
        [8, 2], // 쉬움(성공) — 어려움 카운트 아님
        [9, 0], // 쉬움(실패)
        [10],
        [10],
        [10],
        [10],
        [10],
        [10, 10, 10],
      ]),
    ]);
    const r = await service.getSkillStats('u1');
    expect(r.hardSpareChances).toBe(2);
    expect(r.hardSpareConverted).toBe(1);
    expect(r.hardSpareConversionRate).toBe(50);
    // 전체 스페어 시도는 4회 중 2회 성공
    expect(r.spareConversionRate).toBe(50);
  });

  it('1구 평균은 스트라이크를 포함한 첫 투구 평균', async () => {
    findMock.mockResolvedValue([
      game([
        [10],
        [8, 1],
        [6, 2],
        [10],
        [10],
        [10],
        [10],
        [10],
        [10],
        [10, 10, 10],
      ]),
    ]);
    const r = await service.getSkillStats('u1');
    // 첫 투구: 10,8,6,10,10,10,10,10,10,10 → 94/10 = 9.4
    expect(r.firstBallAverage).toBe(9.4);
  });

  it('연속 스트라이크 n개는 더블 n-1, 터키 n-2', async () => {
    // 1~4프레임 연속 스트라이크(4연속), 이후 오픈으로 끊기
    findMock.mockResolvedValue([
      game([
        [10],
        [10],
        [10],
        [10],
        [3, 4],
        [3, 4],
        [3, 4],
        [3, 4],
        [3, 4],
        [3, 4],
      ]),
    ]);
    const r = await service.getSkillStats('u1');
    expect(r.doubles).toBe(3); // 4연속 → 더블 3
    expect(r.turkeys).toBe(2); // 4연속 → 터키 2
  });

  it('10프레임 보너스 투구도 연속 스트라이크에 포함', async () => {
    findMock.mockResolvedValue([
      game([
        [3, 4],
        [3, 4],
        [3, 4],
        [3, 4],
        [3, 4],
        [3, 4],
        [3, 4],
        [3, 4],
        [3, 4],
        [10, 10, 10], // 10프레임 3연속 스트라이크
      ]),
    ]);
    const r = await service.getSkillStats('u1');
    expect(r.doubles).toBe(2);
    expect(r.turkeys).toBe(1);
  });

  it('퍼펙트 게임은 12연속 스트라이크로 집계된다', async () => {
    findMock.mockResolvedValue([
      game(
        [
          [10],
          [10],
          [10],
          [10],
          [10],
          [10],
          [10],
          [10],
          [10],
          [10, 10, 10],
        ],
        300,
      ),
    ]);
    const r = await service.getSkillStats('u1');
    expect(r.doubles).toBe(11); // 12연속 → 더블 11
    expect(r.turkeys).toBe(10); // 12연속 → 터키 10
    expect(r.spareChances).toBe(0);
    expect(r.spareConversionRate).toBeNull();
    expect(r.firstBallAverage).toBe(10);
  });
});
