import { Test, TestingModule } from '@nestjs/testing';
import { GameRoomsService, GameRoomState } from './game-rooms.service';
import { getRepositoryToken } from '@nestjs/typeorm';
import { GroupMember } from '../groups/entities/group-member.entity';
import { Game } from '../games/entities/game.entity';
import { GameRoom } from './entities/game-room.entity';
import { GameRoomParticipant } from './entities/game-room-participant.entity';
import { DiscordNotifierService } from '../common/discord-notifier.service';
import { UnauthorizedException } from '@nestjs/common';

/**
 * 메모리 가짜 저장소 (game_rooms / game_room_participants).
 *
 * 운영 코드는 메모리 Map 대신 DB에 저장한다 (game-rooms.service.ts:97-107, 영속화 주석 :80-82).
 * "만들고 → 참가하고 → 상태를 읽어 확인"하는 기존 시나리오를 그대로 검증하기 위해,
 * 서비스가 쓰는 Repository / EntityManager 메서드만 배열 위에 구현한다.
 *  - roomRepository: findOne / create / save / manager.transaction (:155-168, :192, :515, :556)
 *  - participantRepository: findOne / find / create / save (:170-177, :498-511, :517)
 *  - em(트랜잭션): findOne / find / count / create / save / delete (:193-230, :557-572)
 * DB 기본값(nullable 통계 = null, joined_at 자동)은 엔티티 정의(entities/*.entity.ts)를 따른다.
 * 저장소는 복사본을 보관·반환하므로 save를 거치지 않은 변경은 반영되지 않는다.
 */
type Row = Record<string, unknown>;
type EntityClass = typeof GameRoom | typeof GameRoomParticipant;
type FindOpts = { where?: Row };

function createFakeDb() {
  const tables = new Map<EntityClass, Row[]>([
    [GameRoom, []],
    [GameRoomParticipant, []],
  ]);
  let clock = 0;

  const keyOf = (entity: EntityClass, row: Row): string =>
    entity === GameRoom ? String(row.id) : `${String(row.room_id)}:${String(row.user_id)}`;
  const matches = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([k, v]) => row[k] === v);
  const table = (entity: EntityClass): Row[] => tables.get(entity)!;

  const em = {
    create: (entity: EntityClass, data: Row): Row => ({ ...data }),
    findOne: (entity: EntityClass, opts: FindOpts): Promise<Row | null> => {
      const found = table(entity).find((r) => matches(r, opts.where));
      return Promise.resolve(found ? { ...found } : null);
    },
    // order는 joined_at ASC만 쓰이며, 삽입 순서가 곧 joined_at 순서다.
    find: (entity: EntityClass, opts: FindOpts = {}): Promise<Row[]> =>
      Promise.resolve(
        table(entity)
          .filter((r) => matches(r, opts.where))
          .map((r) => ({ ...r })),
      ),
    count: (entity: EntityClass, opts: FindOpts = {}): Promise<number> =>
      Promise.resolve(table(entity).filter((r) => matches(r, opts.where)).length),
    save: (entityOrRow: EntityClass | Row, maybeRow?: Row): Promise<Row> => {
      // repository.save(row)는 엔티티를 함께 넘긴다. em.save(row)(트랜잭션 안)는 row 모양으로 구분한다.
      const row = (maybeRow ?? entityOrRow) as Row;
      const entity: EntityClass = maybeRow
        ? (entityOrRow as EntityClass)
        : 'user_id' in row && 'room_id' in row
          ? GameRoomParticipant
          : GameRoom;
      const rows = table(entity);
      const idx = rows.findIndex((r) => keyOf(entity, r) === keyOf(entity, row));
      if (idx >= 0) {
        rows[idx] = { ...rows[idx], ...row };
        return Promise.resolve({ ...rows[idx] });
      }
      const defaults: Row =
        entity === GameRoom
          ? { created_at: new Date(++clock), updated_at: new Date(clock) }
          : {
              handicap: 0,
              team_no: null,
              strikes: null,
              spares: null,
              opens: null,
              disconnected_at: null,
              joined_at: new Date(++clock),
            };
      const saved = { ...defaults, ...row };
      rows.push(saved);
      return Promise.resolve({ ...saved });
    },
    delete: (entity: EntityClass, criteria: Row): Promise<void> => {
      tables.set(
        entity,
        table(entity).filter((r) => !matches(r, criteria)),
      );
      return Promise.resolve();
    },
  };

  const manager = {
    ...em,
    transaction: <T>(cb: (txEm: typeof em) => Promise<T>): Promise<T> => cb(em),
  };

  const repoFor = (entity: EntityClass) => ({
    create: (data: Row) => em.create(entity, data),
    findOne: (opts: FindOpts) => em.findOne(entity, opts),
    find: (opts?: FindOpts) => em.find(entity, opts),
    count: (opts?: FindOpts) => em.count(entity, opts),
    save: (row: Row) => em.save(entity, row),
    delete: (criteria: Row) => em.delete(entity, criteria),
    manager,
  });

  return { roomRepository: repoFor(GameRoom), participantRepository: repoFor(GameRoomParticipant) };
}

describe('GameRoomsService', () => {
  let service: GameRoomsService;
  let groupMemberRepository: { count: jest.Mock };

  /** getRoomState는 Promise<GameRoomState | undefined>를 반환한다 (game-rooms.service.ts:514). */
  const getState = async (roomId: string): Promise<GameRoomState> => {
    const state = await service.getRoomState(roomId);
    expect(state).toBeDefined();
    return state!;
  };

  beforeEach(async () => {
    // Repository Mock
    groupMemberRepository = {
      count: jest.fn(),
    };
    const fakeDb = createFakeDb();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        GameRoomsService,
        {
          provide: getRepositoryToken(GroupMember),
          useValue: groupMemberRepository,
        },
        // 운영 코드의 @InjectRepository(Entity)와 같은 토큰 (game-rooms.service.ts:100-105)
        { provide: getRepositoryToken(GameRoom), useValue: fakeDb.roomRepository },
        {
          provide: getRepositoryToken(GameRoomParticipant),
          useValue: fakeDb.participantRepository,
        },
        { provide: getRepositoryToken(Game), useValue: {} },
        // 실제 Discord webhook(fetch)이 나가지 않도록 mock
        { provide: DiscordNotifierService, useValue: { notifyError: jest.fn() } },
      ],
    }).compile();

    service = module.get<GameRoomsService>(GameRoomsService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('isClubUser', () => {
    it('클럽에 가입된 유저라면 true를 반환한다', async () => {
      groupMemberRepository.count.mockResolvedValue(1);
      const result = await service.isClubUser('user-id');
      expect(result).toBe(true);
    });

    it('클럽에 가입되지 않은 유저라면 false를 반환한다', async () => {
      groupMemberRepository.count.mockResolvedValue(0);
      const result = await service.isClubUser('user-id');
      expect(result).toBe(false);
    });
  });

  describe('createRoom', () => {
    it('클럽 유저는 방을 성공적으로 생성한다', async () => {
      jest.spyOn(service, 'isClubUser').mockResolvedValue(true);
      const roomId = await service.createRoom('user-id', '호스트');
      expect(roomId).toBeDefined();

      const roomState = await getState(roomId);
      expect(roomState).toBeDefined();
      expect(roomState.hostId).toBe('user-id');
      expect(roomState.participants['user-id'].nickname).toBe('호스트');
      expect(roomState.participants['user-id'].score).toBe(0);
    });

    it('개인 유저는 방 생성 시도 시 UnauthorizedException을 던진다', async () => {
      jest.spyOn(service, 'isClubUser').mockResolvedValue(false);
      await expect(service.createRoom('user-id', '닉')).rejects.toThrow(UnauthorizedException);
    });
  });

  describe('joinRoom & updateScore', () => {
    it('방에 성공적으로 참가하고 점수를 업데이트한다', async () => {
      jest.spyOn(service, 'isClubUser').mockResolvedValue(true);
      const roomId = await service.createRoom('host-id', '호스트');

      await service.joinRoom(roomId, 'guest-id', '게스트');
      let state = await getState(roomId);
      expect(state.participants['guest-id']).toBeDefined();
      expect(state.participants['guest-id'].nickname).toBe('게스트');
      expect(state.participants['guest-id'].score).toBe(0);

      await service.updateScore(roomId, 'guest-id', 150);
      state = await getState(roomId);
      expect(state.participants['guest-id'].score).toBe(150);
    });

    it('updateScore의 stats 인자로 strikes/spares/opens가 저장된다', async () => {
      jest.spyOn(service, 'isClubUser').mockResolvedValue(true);
      const roomId = await service.createRoom('host-id', '호스트');
      await service.joinRoom(roomId, 'guest-id', '게스트');

      await service.updateScore(roomId, 'guest-id', 180, {
        strikes: 4,
        spares: 2,
        opens: 1,
      });

      const state = await getState(roomId);
      expect(state.participants['guest-id'].score).toBe(180);
      expect(state.participants['guest-id'].strikes).toBe(4);
      expect(state.participants['guest-id'].spares).toBe(2);
      expect(state.participants['guest-id'].opens).toBe(1);
    });

    it('stats 인자를 생략하면 기존 점수만 업데이트되고 통계는 undefined로 유지된다', async () => {
      jest.spyOn(service, 'isClubUser').mockResolvedValue(true);
      const roomId = await service.createRoom('host-id', '호스트');
      await service.joinRoom(roomId, 'guest-id', '게스트');

      await service.updateScore(roomId, 'guest-id', 100);

      // DB의 null 통계는 getRoomState에서 undefined로 바뀐다 (game-rooms.service.ts:529-531).
      const state = await getState(roomId);
      expect(state.participants['guest-id'].score).toBe(100);
      expect(state.participants['guest-id'].strikes).toBeUndefined();
      expect(state.participants['guest-id'].spares).toBeUndefined();
      expect(state.participants['guest-id'].opens).toBeUndefined();
    });
  });

  describe('leaveRoom', () => {
    it('마지막 한 명이 나가면 방이 삭제된다', async () => {
      jest.spyOn(service, 'isClubUser').mockResolvedValue(true);
      const roomId = await service.createRoom('host-id', '호스트');
      await service.leaveRoom(roomId, 'host-id');
      expect(await service.getRoomState(roomId)).toBeUndefined();
    });

    it('다른 참가자가 남아있으면 방은 유지된다', async () => {
      jest.spyOn(service, 'isClubUser').mockResolvedValue(true);
      const roomId = await service.createRoom('host-id', '호스트');
      await service.joinRoom(roomId, 'guest-id', '게스트');
      await service.leaveRoom(roomId, 'host-id');

      const state = await getState(roomId);
      expect(state).toBeDefined();
      expect(state.participants['host-id']).toBeUndefined();
      expect(state.participants['guest-id']).toBeDefined();
      // 호스트가 나가면 가장 먼저 들어온 참가자에게 승계된다 (game-rooms.service.ts:569-572)
      expect(state.hostId).toBe('guest-id');
    });
  });
});
