import { FindOperator } from 'typeorm';
import { GameRoomsService } from './game-rooms.service';
import { GameRoomsGateway } from './game-rooms.gateway';
import { GameRoom } from './entities/game-room.entity';
import { GameRoomParticipant } from './entities/game-room-participant.entity';

/**
 * QA #564 3차(중간): Cron 러너의 game-rooms-sweep과 API의 30초 정리 타이머가 겹칠 때
 * 남은 참가자 화면(roomStateUpdated)이 DB 상태와 어긋나지 않는지 확인한다.
 *
 * 메모리 가짜 DB (game-rooms.service.spec.ts의 가짜 저장소를 확장):
 * - where의 IsNull()·LessThan() 연산자를 해석한다.
 * - manager.transaction은 전역 잠금으로 한 번에 하나씩 실행한다. 운영의 방 행 pessimistic_write 잠금
 *   (joinRoom·leaveRoom·leaveRoomIfAbandoned가 모두 방 행을 먼저 잠근다)을 흉내 낸 것이다.
 * - 모든 연산은 Promise로 돌아와서, 동시에 실행한 흐름이 트랜잭션 밖에서는 서로 끼어들 수 있다.
 */
type Row = Record<string, unknown>;
type EntityClass = typeof GameRoom | typeof GameRoomParticipant;
type FindOpts = { where?: Row; lock?: unknown };

function createFakeDb() {
  const tables = new Map<EntityClass, Row[]>([
    [GameRoom, []],
    [GameRoomParticipant, []],
  ]);
  let clock = 0;
  const lockLog: Array<{ entity: string; lock: unknown }> = [];

  const keyOf = (entity: EntityClass, row: Row): string =>
    entity === GameRoom ? String(row.id) : `${String(row.room_id)}:${String(row.user_id)}`;
  const toMs = (v: unknown) => (v instanceof Date ? v.getTime() : Number(v));
  const matches = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (v instanceof FindOperator) {
        if (v.type === 'isNull') return row[k] === null || row[k] === undefined;
        if (v.type === 'lessThan') return row[k] != null && toMs(row[k]) < toMs(v.value);
        throw new Error(`unsupported operator ${v.type}`);
      }
      return row[k] === v;
    });
  const table = (entity: EntityClass): Row[] => tables.get(entity)!;

  const em = {
    create: (_entity: EntityClass, data: Row): Row => ({ ...data }),
    findOne: (entity: EntityClass, opts: FindOpts): Promise<Row | null> => {
      if (opts.lock) lockLog.push({ entity: entity.name, lock: opts.lock });
      const found = table(entity).find((r) => matches(r, opts.where));
      return Promise.resolve(found ? { ...found } : null);
    },
    find: (entity: EntityClass, opts: FindOpts = {}): Promise<Row[]> =>
      Promise.resolve(
        table(entity)
          .filter((r) => matches(r, opts.where))
          .map((r) => ({ ...r })),
      ),
    count: (entity: EntityClass, opts: FindOpts = {}): Promise<number> =>
      Promise.resolve(table(entity).filter((r) => matches(r, opts.where)).length),
    save: (entityOrRow: EntityClass | Row, maybeRow?: Row): Promise<Row> => {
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

  // 전역 잠금: 트랜잭션을 하나씩 실행 (방 행 잠금 흉내)
  let lockChain: Promise<unknown> = Promise.resolve();
  const manager = {
    ...em,
    transaction: <T>(cb: (txEm: typeof em) => Promise<T>): Promise<T> => {
      const run = lockChain.then(() => cb(em));
      lockChain = run.catch(() => undefined);
      return run;
    },
  };

  const repoFor = (entity: EntityClass) => ({
    create: (data: Row) => em.create(entity, data),
    findOne: (opts: FindOpts) => em.findOne(entity, opts),
    find: (opts?: FindOpts) => em.find(entity, opts),
    count: (opts?: FindOpts) => em.count(entity, opts),
    save: (row: Row) => em.save(entity, row),
    delete: (criteria: Row) => em.delete(entity, criteria),
    update: (criteria: Row, patch: Row) => {
      for (const r of table(entity)) if (matches(r, criteria)) Object.assign(r, patch);
      return Promise.resolve({ affected: 1 });
    },
    manager,
  });

  const setDisconnected = (roomId: string, userId: string, at: Date | null) => {
    const r = table(GameRoomParticipant).find((p) => p.room_id === roomId && p.user_id === userId);
    if (!r) throw new Error('no participant');
    r.disconnected_at = at;
  };
  const participantIds = (roomId: string) =>
    table(GameRoomParticipant)
      .filter((p) => p.room_id === roomId)
      .map((p) => String(p.user_id))
      .sort();
  const roomExists = (roomId: string) => table(GameRoom).some((r) => r.id === roomId);

  return {
    roomRepository: repoFor(GameRoom),
    participantRepository: repoFor(GameRoomParticipant),
    setDisconnected,
    participantIds,
    roomExists,
    lockLog,
  };
}

type FakeSocket = {
  id: string;
  data: { user: { id: string } };
  emit: jest.Mock<void, [string, unknown]>;
  disconnected: boolean;
  disconnect: jest.Mock;
};

describe('게임방 정리: Cron 러너 × API 타이머 경합 (#564 QA 3차)', () => {
  const MIN = 60_000;
  let db: ReturnType<typeof createFakeDb>;
  let svc: GameRoomsService;
  let gateway: GameRoomsGateway;

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    db = createFakeDb();
    svc = new GameRoomsService(
      { count: jest.fn().mockResolvedValue(1) } as never,
      db.roomRepository as never,
      db.participantRepository as never,
      {} as never,
      { notifyError: jest.fn() } as never,
    );
    // 방 단위 정리(오래된·빈 방 삭제, QueryBuilder 사용)는 이 경합과 무관해 비운다
    jest.spyOn(svc, 'cleanupStaleEntries').mockResolvedValue(undefined);
    gateway = new GameRoomsGateway(
      svc,
      {} as never,
      { notifyError: jest.fn() } as never,
      {} as never,
      { hasActiveClubAccess: jest.fn().mockResolvedValue(true) } as never,
    );
  });

  afterEach(() => {
    gateway.onModuleDestroy();
    jest.restoreAllMocks();
  });

  const socketOf = (userId: string): FakeSocket => ({
    id: `s-${userId}`,
    data: { user: { id: userId } },
    emit: jest.fn<void, [string, unknown]>(),
    disconnected: false,
    disconnect: jest.fn(),
  });
  /** 소켓으로 방에 들어온다(재접속 포함). 게이트웨이가 roomClients에 등록하고 broadcast한다 */
  const join = (s: FakeSocket, roomId: string) =>
    gateway.handleJoinRoom({ roomId, nickname: s.data.user.id }, s as never);
  /** 이 소켓이 마지막으로 받은 roomStateUpdated의 참가자 목록 */
  const lastSeen = (s: FakeSocket): string[] | null => {
    const calls = s.emit.mock.calls.filter((c) => c[0] === 'roomStateUpdated');
    if (calls.length === 0) return null;
    const state = calls[calls.length - 1][1] as { participants: Record<string, unknown> };
    return Object.keys(state.participants).sort();
  };

  /** 방 R: 호스트 A, 참가자 B·C */
  const setupRoom = async () => {
    const roomId = await svc.createRoom('A', 'A');
    await svc.joinRoom(roomId, 'B', 'B');
    await svc.joinRoom(roomId, 'C', 'C');
    return roomId;
  };

  it('연결된 참가자가 있는 방: 러너는 건너뛰고, API 타이머가 leave + broadcast한다', async () => {
    const roomId = await setupRoom();
    const a = socketOf('A');
    await join(a, roomId); // A는 연결 중
    db.setDisconnected(roomId, 'B', new Date(Date.now() - 5 * MIN)); // B는 5분 전에 끊김
    db.setDisconnected(roomId, 'C', new Date(Date.now() - 5 * MIN));

    await expect(svc.sweepStale({ rethrow: true })).resolves.toBe(0);
    expect(db.participantIds(roomId)).toEqual(['A', 'B', 'C']); // 러너는 건드리지 않음

    await gateway.cleanupStalePeers(); // API 30초 타이머 1틱
    expect(db.participantIds(roomId)).toEqual(['A']);
    expect(lastSeen(a)).toEqual(['A']); // A 화면이 DB와 같다
  });

  it('모두 끊긴 방: 러너가 정리하고 빈 방은 삭제된다 (받을 소켓이 없어 broadcast 불필요)', async () => {
    const roomId = await setupRoom();
    for (const u of ['A', 'B', 'C']) db.setDisconnected(roomId, u, new Date(Date.now() - 5 * MIN));
    await expect(svc.sweepStale({ rethrow: true })).resolves.toBe(3);
    expect(db.roomExists(roomId)).toBe(false);
  });

  it('2분이 안 된 끊김은 러너가 건드리지 않는다 (API가 깨어 있으면 API가 먼저 처리)', async () => {
    const roomId = await setupRoom();
    for (const u of ['A', 'B', 'C']) db.setDisconnected(roomId, u, new Date(Date.now() - 90_000));
    await expect(svc.sweepStale()).resolves.toBe(0);
    expect(db.participantIds(roomId)).toEqual(['A', 'B', 'C']);
  });

  it('러너가 조회한 뒤 재접속이 먼저 끝나면, 러너는 잠금 안에서 다시 확인하고 건너뛴다', async () => {
    const roomId = await setupRoom();
    db.setDisconnected(roomId, 'A', new Date(Date.now() - 40_000)); // 방금 끊김(러너 대상 아님)
    db.setDisconnected(roomId, 'B', new Date(Date.now() - 5 * MIN));
    db.setDisconnected(roomId, 'C', new Date(Date.now() - 5 * MIN));
    const stale = await svc.getStalePeers(
      new Date(Date.now() - GameRoomsService.RUNNER_STALE_PEER_MS),
    );
    expect(stale.map((p) => p.user_id).sort()).toEqual(['B', 'C']); // 조회 시점에는 연결 0명

    const a = socketOf('A');
    await join(a, roomId); // 조회와 leave 사이에 A 재접속
    const cutoff = new Date(Date.now() - GameRoomsService.RUNNER_STALE_PEER_MS);
    for (const p of stale) {
      await expect(svc.leaveRoomIfAbandoned(p.room_id, p.user_id, cutoff)).resolves.toBe(false);
    }
    expect(lastSeen(a)).toEqual(['A', 'B', 'C']);
    // 이후 API 타이머가 정리하고 A에게 알린다
    await gateway.cleanupStalePeers();
    expect(lastSeen(a)).toEqual(['A']);
  });

  it('러너 leave가 먼저 끝나면, 재접속한 사용자는 정리된 상태를 받는다', async () => {
    const roomId = await setupRoom();
    db.setDisconnected(roomId, 'A', new Date(Date.now() - 40_000));
    db.setDisconnected(roomId, 'B', new Date(Date.now() - 5 * MIN));
    db.setDisconnected(roomId, 'C', new Date(Date.now() - 5 * MIN));
    await expect(svc.sweepStale()).resolves.toBe(2); // A는 40초라 남음
    const a = socketOf('A');
    await join(a, roomId);
    expect(lastSeen(a)).toEqual(['A']);
  });

  it('재접속과 러너를 동시에 실행해도(순서 여러 가지) 남은 참가자 화면이 DB와 같다', async () => {
    // 끼어드는 지점을 바꾸려고 러너 시작을 0~5 마이크로태스크씩 늦춘다
    for (let delay = 0; delay <= 5; delay++) {
      db = createFakeDb();
      svc = new GameRoomsService(
        { count: jest.fn().mockResolvedValue(1) } as never,
        db.roomRepository as never,
        db.participantRepository as never,
        {} as never,
        { notifyError: jest.fn() } as never,
      );
      jest.spyOn(svc, 'cleanupStaleEntries').mockResolvedValue(undefined);
      gateway.onModuleDestroy();
      gateway = new GameRoomsGateway(
        svc,
        {} as never,
        { notifyError: jest.fn() } as never,
        {} as never,
        { hasActiveClubAccess: jest.fn().mockResolvedValue(true) } as never,
      );
      const roomId = await setupRoom();
      db.setDisconnected(roomId, 'A', new Date(Date.now() - 40_000));
      db.setDisconnected(roomId, 'B', new Date(Date.now() - 5 * MIN));
      db.setDisconnected(roomId, 'C', new Date(Date.now() - 5 * MIN));
      const a = socketOf('A');
      const runner = (async () => {
        for (let i = 0; i < delay; i++) await Promise.resolve();
        return svc.sweepStale({ rethrow: true });
      })();
      await Promise.all([join(a, roomId), runner]);
      // 러너가 처리하지 못한 건 API 타이머가 처리 (A가 연결돼 있으므로 타이머가 돈다)
      await gateway.cleanupStalePeers();
      expect(db.participantIds(roomId)).toEqual(['A']);
      expect(lastSeen(a)).toEqual(db.participantIds(roomId));
    }
  });

  it('러너 퇴장은 방 행을 pessimistic_write로 먼저 잠근다 (joinRoom과 같은 잠금)', async () => {
    const roomId = await setupRoom();
    for (const u of ['A', 'B', 'C']) db.setDisconnected(roomId, u, new Date(Date.now() - 5 * MIN));
    db.lockLog.length = 0;
    await svc.leaveRoomIfAbandoned(roomId, 'B', new Date(Date.now() - 2 * MIN));
    expect(db.lockLog[0]).toEqual({ entity: 'GameRoom', lock: { mode: 'pessimistic_write' } });
  });
});
