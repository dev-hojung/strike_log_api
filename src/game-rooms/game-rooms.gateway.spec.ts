import { Test, TestingModule } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { GameRoomsGateway } from './game-rooms.gateway';
import { GameRoomsService } from './game-rooms.service';
import { GameRoomMode } from './entities/game-room.entity';
import { DiscordNotifierService } from '../common/discord-notifier.service';
import { UsersService } from '../users/users.service';
import { GroupsService } from '../groups/groups.service';
import { Server, Socket } from 'socket.io';

/**
 * GameRoomsGateway 테스트
 *
 * 인증된 socket의 user 정보는 `client.data.user`에 저장된다.
 * 테스트에서는 handshake/JWT 검증을 우회하고 client.data.user를 직접 주입한다.
 *
 * 운영 코드 기준(game-rooms.gateway.ts):
 *  - 생성자 의존성 5개 (:54-61) → 전부 mock. DiscordNotifierService는 실제 fetch가 나가지 않도록 useValue mock.
 *  - 모든 핸들러가 async이고 service 호출을 await 한다 (:111,199,262,307,335) → 테스트도 await.
 *  - 클럽 방 생성은 클럽 구독 검사를 거친다 (:217-229) → hasActiveClubAccess 기본값 true.
 *  - 연결 끊김은 즉시 leaveRoom이 아니라 markDisconnected(grace period) (:117-126).
 */
describe('GameRoomsGateway', () => {
  let gateway: GameRoomsGateway;
  let service: {
    createRoom: jest.Mock;
    joinRoom: jest.Mock;
    updateScore: jest.Mock;
    getRoomState: jest.Mock;
    leaveRoom: jest.Mock;
    markDisconnected: jest.Mock;
    getStalePeers: jest.Mock;
    cleanupStaleEntries: jest.Mock;
  };
  let groupsService: { hasActiveClubAccess: jest.Mock };
  let discord: { notifyError: jest.Mock };
  let jwt: { verifyAsync: jest.Mock };

  /** client.id + 인증 user가 부착된 Socket 목 생성 */
  const createMockClient = (id: string, userId: string): Socket =>
    ({
      id,
      emit: jest.fn(),
      disconnect: jest.fn(),
      data: { user: { id: userId, email: `${userId}@test` } },
    }) as unknown as Socket;

  // 관리자 면제(isPlatformAdmin, common/admin.ts)가 구독 검사를 건너뛰지 않도록 테스트 동안 비우고 되돌린다.
  let originalAdminUserIds: string | undefined;

  afterEach(() => {
    // 정리 타이머(#564)가 테스트 사이에 남지 않게
    gateway?.onModuleDestroy();
    if (originalAdminUserIds === undefined) {
      delete process.env.ADMIN_USER_IDS;
    } else {
      process.env.ADMIN_USER_IDS = originalAdminUserIds;
    }
  });

  beforeEach(async () => {
    originalAdminUserIds = process.env.ADMIN_USER_IDS;
    delete process.env.ADMIN_USER_IDS;

    service = {
      createRoom: jest.fn(),
      joinRoom: jest.fn().mockResolvedValue(undefined),
      updateScore: jest.fn().mockResolvedValue(undefined),
      getRoomState: jest.fn().mockResolvedValue(undefined),
      leaveRoom: jest.fn().mockResolvedValue(undefined),
      markDisconnected: jest.fn().mockResolvedValue(undefined),
      getStalePeers: jest.fn().mockResolvedValue([]),
      cleanupStaleEntries: jest.fn().mockResolvedValue(undefined),
    };
    groupsService = {
      hasActiveClubAccess: jest.fn().mockResolvedValue(true),
    };
    discord = { notifyError: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        GameRoomsGateway,
        { provide: GameRoomsService, useValue: service },
        {
          provide: JwtService,
          useValue: (jwt = { verifyAsync: jest.fn() }),
        },
        { provide: DiscordNotifierService, useValue: discord },
        { provide: UsersService, useValue: {} },
        { provide: GroupsService, useValue: groupsService },
      ],
    }).compile();

    gateway = module.get<GameRoomsGateway>(GameRoomsGateway);
    gateway.server = {
      to: jest.fn().mockReturnThis(),
      emit: jest.fn(),
    } as unknown as Server;
  });

  it('should be defined', () => {
    expect(gateway).toBeDefined();
  });

  // ─── createRoom ──────────────────────────────────────────────
  describe('handleCreateRoom', () => {
    it('방 생성 성공 시 roomCreated 이벤트를 클라이언트에 emit한다', async () => {
      service.createRoom.mockResolvedValue('room-abc');
      service.getRoomState.mockResolvedValue({
        roomId: 'room-abc',
        participants: { 'user-1': { nickname: '호스트', score: 0 } },
      });

      const client = createMockClient('socket-1', 'user-1');
      await gateway.handleCreateRoom({ nickname: '호스트' }, client);

      // createRoom은 세 번째 인자 opts를 받는다 (game-rooms.gateway.ts:232-242). mode 기본값은 CLUB (:217).
      expect(service.createRoom).toHaveBeenCalledWith(
        'user-1',
        '호스트',
        expect.objectContaining({ mode: GameRoomMode.CLUB, teamMode: false }),
      );
      expect(groupsService.hasActiveClubAccess).toHaveBeenCalledWith('user-1');
      expect(client.emit).toHaveBeenCalledWith(
        'roomCreated',
        expect.objectContaining({ roomId: 'room-abc' }),
      );
    });

    it('방 생성 실패 시 error 이벤트를 클라이언트에 emit한다', async () => {
      // 구독 검사는 통과(mock true)한 상태에서 service.createRoom이 실패하는 경우
      service.createRoom.mockRejectedValue(new Error('클럽 유저 아님'));

      const client = createMockClient('socket-1', 'user-1');
      await gateway.handleCreateRoom({}, client);

      expect(client.emit).toHaveBeenCalledWith('error', {
        message: '클럽 유저 아님',
      });
    });
  });

  // ─── joinRoom ────────────────────────────────────────────────
  describe('handleJoinRoom', () => {
    it('참가 성공 시 방 전체에 roomStateUpdated를 emit한다', async () => {
      const roomState = {
        roomId: 'room-abc',
        participants: {
          'host-1': { nickname: '호스트', score: 0 },
          'guest-1': { nickname: '게스트', score: 0 },
        },
      };
      service.getRoomState.mockResolvedValue(roomState);

      // 호스트가 먼저 방에 들어와 있는 상황 시뮬레이션
      const host = createMockClient('socket-host', 'host-1');
      service.createRoom.mockResolvedValue('room-abc');
      await gateway.handleCreateRoom({ nickname: '호스트' }, host);

      // 게스트 참가
      const guest = createMockClient('socket-guest', 'guest-1');
      await gateway.handleJoinRoom({ roomId: 'room-abc', nickname: '게스트' }, guest);

      expect(service.joinRoom).toHaveBeenCalledWith('room-abc', 'guest-1', '게스트');
      // 방 안의 모든 클라이언트(호스트+게스트)에게 emit
      expect(host.emit).toHaveBeenCalledWith('roomStateUpdated', roomState);
      expect(guest.emit).toHaveBeenCalledWith('roomStateUpdated', roomState);
    });
  });

  // ─── updateScore ─────────────────────────────────────────────
  describe('handleUpdateScore', () => {
    it('점수 업데이트 후 방 전체에 roomStateUpdated를 emit한다', async () => {
      const roomState = {
        roomId: 'room-abc',
        participants: { 'user-1': { nickname: '유저', score: 150 } },
      };
      service.createRoom.mockResolvedValue('room-abc');
      service.getRoomState.mockResolvedValue(roomState);

      const client = createMockClient('socket-1', 'user-1');
      await gateway.handleCreateRoom({ nickname: '유저' }, client);

      // emit 히스토리 초기화 (createRoom 때 roomCreated가 이미 불림)
      (client.emit as jest.Mock).mockClear();

      await gateway.handleUpdateScore({ roomId: 'room-abc', score: 150, strikes: 3 }, client);

      expect(service.updateScore).toHaveBeenCalledWith('room-abc', 'user-1', 150, {
        strikes: 3,
        spares: undefined,
        opens: undefined,
      });
      expect(client.emit).toHaveBeenCalledWith('roomStateUpdated', roomState);
    });
  });

  // ─── leaveRoom ───────────────────────────────────────────────
  describe('handleLeaveRoom', () => {
    it('방 나가기 처리 후 남은 참가자에게 roomStateUpdated를 emit한다', async () => {
      service.createRoom.mockResolvedValue('room-abc');

      const host = createMockClient('socket-host', 'host-1');
      await gateway.handleCreateRoom({ nickname: '호스트' }, host);

      const guest = createMockClient('socket-guest', 'guest-1');
      service.getRoomState.mockResolvedValue({
        roomId: 'room-abc',
        participants: { 'host-1': { nickname: '호스트', score: 0 } },
      });

      await gateway.handleJoinRoom({ roomId: 'room-abc', nickname: '게스트' }, guest);

      // 게스트 퇴장
      (host.emit as jest.Mock).mockClear();
      (guest.emit as jest.Mock).mockClear();
      await gateway.handleLeaveRoom({ roomId: 'room-abc' }, guest);

      expect(service.leaveRoom).toHaveBeenCalledWith('room-abc', 'guest-1');
      // 호스트에게만 업데이트 전파 (게스트는 roomClients에서 제거됨)
      expect(host.emit).toHaveBeenCalledWith('roomStateUpdated', expect.any(Object));
      expect(guest.emit).not.toHaveBeenCalledWith('roomStateUpdated', expect.anything());
    });
  });

  // ─── disconnect ──────────────────────────────────────────────
  describe('handleDisconnect', () => {
    it('연결 끊김 시 참가자 목록에서도 제거하고 남은 멤버에게 상태를 전파한다', async () => {
      service.createRoom.mockResolvedValue('room-abc');

      const host = createMockClient('socket-host', 'host-1');
      await gateway.handleCreateRoom({ nickname: '호스트' }, host);

      const guest = createMockClient('socket-guest', 'guest-1');
      const joinedState = {
        roomId: 'room-abc',
        participants: {
          'host-1': { nickname: '호스트', score: 0 },
          'guest-1': { nickname: '게스트', score: 0 },
        },
      };
      // handleJoinRoom은 getRoomState를 두 번 부른다: 참가 전 모드 확인(:270) + 참가 후 전파(:298)
      service.getRoomState
        .mockResolvedValueOnce(joinedState) // joinRoom: 대상 방 확인
        .mockResolvedValueOnce(joinedState) // joinRoom: 참가 후 상태
        .mockResolvedValue({
          roomId: 'room-abc',
          participants: { 'host-1': { nickname: '호스트', score: 0 } },
        }); // disconnect 후 사용

      await gateway.handleJoinRoom({ roomId: 'room-abc', nickname: '게스트' }, guest);

      // 게스트가 소켓 연결 끊김 (앱 강제 종료 등)
      (host.emit as jest.Mock).mockClear();
      await gateway.handleDisconnect(guest);

      // 운영 코드는 즉시 leaveRoom하지 않고 grace period로 표시한다 (game-rooms.gateway.ts:117-126).
      // 실제 participants 제거는 정리 타이머(cleanupStalePeers, #564)가 담당한다.
      expect(service.markDisconnected).toHaveBeenCalledWith('room-abc', 'guest-1');
      expect(service.leaveRoom).not.toHaveBeenCalled();
      // 남은 호스트에게 상태 업데이트 전파
      expect(host.emit).toHaveBeenCalledWith(
        'roomStateUpdated',
        expect.objectContaining({
          participants: { 'host-1': expect.any(Object) as object },
        }),
      );
    });

    it('방에 참가하지 않은 클라이언트가 disconnect해도 에러가 발생하지 않는다', async () => {
      const client = createMockClient('unregistered', 'ghost');
      await expect(gateway.handleDisconnect(client)).resolves.toBeUndefined();
      expect(service.markDisconnected).not.toHaveBeenCalled();
    });
  });
  // ─── 정리 타이머 (#564) ──────────────────────────────────────
  describe('정리 타이머 (#564: 연결이 있을 때만)', () => {
    const handshakeClient = (id: string, token?: string, disconnected = false): Socket =>
      ({
        id,
        emit: jest.fn(),
        disconnect: jest.fn(),
        disconnected,
        data: {},
        handshake: { auth: token ? { token } : {}, headers: {} },
      }) as unknown as Socket;

    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('연결이 없으면 타이머 0개', () => {
      expect(gateway.sweepTimer.activeTimerCount).toBe(0);
    });

    it('인증 성공 연결 → 30초마다 끊긴 참가자 정리 + 오래된 방 정리, 끊으면 35초 뒤 마지막 1번 후 0개', async () => {
      jwt.verifyAsync.mockResolvedValue({ sub: 'u1', email: 'u1@test', ver: 2, sid: 's' });
      const c = handshakeClient('s1', 'tok');
      await gateway.handleConnection(c);
      expect(gateway.sweepTimer.activeTimerCount).toBe(1);

      await jest.advanceTimersByTimeAsync(30_000);
      expect(service.getStalePeers).toHaveBeenCalledTimes(1);
      expect(service.cleanupStaleEntries).toHaveBeenCalledTimes(1);

      await gateway.handleDisconnect(c);
      await jest.advanceTimersByTimeAsync(35_000);
      expect(service.getStalePeers).toHaveBeenCalledTimes(2);
      expect(gateway.sweepTimer.activeTimerCount).toBe(0);
    });

    it('토큰 없음·검증 실패 연결은 타이머를 켜지 않는다', async () => {
      await gateway.handleConnection(handshakeClient('s2'));
      jwt.verifyAsync.mockRejectedValue(new Error('invalid signature'));
      await gateway.handleConnection(handshakeClient('s3', 'bad'));
      expect(gateway.sweepTimer.activeTimerCount).toBe(0);
    });

    it('검증 중에 이미 끊긴 소켓은 세지 않는다', async () => {
      jwt.verifyAsync.mockResolvedValue({ sub: 'u1', email: 'u1@test' });
      await gateway.handleConnection(handshakeClient('s4', 'tok', true));
      expect(gateway.sweepTimer.connectedCount).toBe(0);
      expect(gateway.sweepTimer.activeTimerCount).toBe(0);
    });

    it('정리 시 끊긴 참가자를 leave하고 남은 참가자에게 broadcast한다', async () => {
      service.createRoom.mockResolvedValue('room-abc');
      const host = createMockClient('socket-host', 'host-1');
      await gateway.handleCreateRoom({ nickname: '호스트' }, host);
      service.getStalePeers.mockResolvedValue([{ room_id: 'room-abc', user_id: 'guest-1' }]);
      service.getRoomState.mockResolvedValue({ roomId: 'room-abc', participants: {} });
      (host.emit as jest.Mock).mockClear();
      await gateway.cleanupStalePeers();
      expect(service.leaveRoom).toHaveBeenCalledWith('room-abc', 'guest-1');
      expect(host.emit).toHaveBeenCalledWith('roomStateUpdated', expect.any(Object));
    });
  });
});
