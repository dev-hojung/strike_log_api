import { Test, TestingModule } from '@nestjs/testing';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';
import type { AuthenticatedUser } from '../auth/jwt.strategy';

describe('UsersController', () => {
  let controller: UsersController;
  let service: UsersService;

  const mockUsersService = {
    signup: jest.fn(),
    syncUser: jest.fn(),
    getProfile: jest.fn(),
    updateProfile: jest.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [UsersController],
      providers: [
        {
          provide: UsersService,
          useValue: mockUsersService,
        },
      ],
    }).compile();

    controller = module.get<UsersController>(UsersController);
    service = module.get<UsersService>(UsersService);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  describe('signup', () => {
    it('should call usersService.signup', async () => {
      const signupDto = {
        email: 'test@example.com',
        password: 'password123',
        nickname: 'tester',
      };
      const result = { id: 'uuid', ...signupDto };
      mockUsersService.signup.mockResolvedValue(result);

      expect(await controller.signup(signupDto)).toEqual(result);
      // 헤더 없음(옛 앱) → 레거시 발급
      expect(service.signup).toHaveBeenCalledWith(
        signupDto.email,
        signupDto.password,
        signupDto.nickname,
        { authV2: false, platform: null },
        undefined, // code 없음(구버전 앱)
      );
    });

    it('본문의 code를 서비스로 넘긴다 (#171)', async () => {
      mockUsersService.signup.mockResolvedValue({});
      await controller.signup({ email: 'a@b.c', password: 'password123', code: '123456' });
      expect(service.signup).toHaveBeenLastCalledWith(
        'a@b.c',
        'password123',
        undefined,
        { authV2: false, platform: null },
        '123456',
      );
    });

    it('X-Auth-Version: 2 이면 v2 발급 옵션을 넘긴다 (#124)', async () => {
      mockUsersService.signup.mockResolvedValue({});
      await controller.signup(
        { email: 'a@b.c', password: 'password123' },
        '2',
        'android',
      );
      expect(service.signup).toHaveBeenLastCalledWith(
        'a@b.c',
        'password123',
        undefined,
        { authV2: true, platform: 'android' },
        undefined,
      );
    });
  });

  describe('login (#124)', () => {
    it('헤더 없으면 레거시, 2면 v2', async () => {
      const login = jest.fn().mockResolvedValue({});
      (mockUsersService as Record<string, jest.Mock>).login = login;
      await controller.login({ email: 'a@b.c', password: 'x' } as never);
      expect(login).toHaveBeenLastCalledWith('a@b.c', 'x', { authV2: false, platform: null });
      await controller.login({ email: 'a@b.c', password: 'x' } as never, '2', 'IOS');
      expect(login).toHaveBeenLastCalledWith('a@b.c', 'x', { authV2: true, platform: 'ios' });
    });
  });

  describe('getProfile', () => {
    it('본인 프로필 조회는 service.getProfile을 호출한다', async () => {
      const userId = 'uuid';
      const authedUser: AuthenticatedUser = {
        id: userId,
        email: 'test@example.com',
      };
      const result = { id: userId, email: 'test@example.com' };
      mockUsersService.getProfile.mockResolvedValue(result);

      const res = await controller.getProfile(userId, authedUser);
      // 클럽 체험 필드가 응답에 추가됐다(체험 시작 전이면 not_started).
      expect(res).toEqual({
        ...result,
        is_platform_admin: false,
        club_trial_started_at: undefined,
        club_trial_expires_at: undefined,
        club_trial_status: 'not_started',
      });
      expect(service.getProfile).toHaveBeenCalledWith(userId);
    });
  });

  describe('updateProfile', () => {
    it('본인 프로필 수정은 service.updateProfile을 호출한다', async () => {
      const userId = 'uuid';
      const authedUser: AuthenticatedUser = {
        id: userId,
        email: 'test@example.com',
      };
      const updateDto = { nickname: 'newNickname' };
      const result = { id: userId, ...updateDto };
      mockUsersService.updateProfile.mockResolvedValue(result);

      expect(await controller.updateProfile(userId, updateDto, authedUser)).toEqual(result);
      expect(service.updateProfile).toHaveBeenCalledWith(userId, updateDto);
    });
  });
});
