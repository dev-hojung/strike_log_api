import { ConflictException, ForbiddenException } from '@nestjs/common';
import { GroupsService } from './groups.service';
import {
  CreationRejectReason,
  CreationRequestStatus,
} from './entities/group-creation-request.entity';
import { NotificationType } from '../notifications/entities/notification.entity';

/**
 * #123: 클럽 생성 신청 접수 시 관리자 알림 격리 + Discord 알림.
 * 레포지토리·알림 서비스는 목으로 대체한다.
 */
describe('GroupsService — 클럽 생성 신청 알림 (#123)', () => {
  let creationRepo: { findOne: jest.Mock; create: jest.Mock; save: jest.Mock };
  let groupRepo: { findOne: jest.Mock };
  let notifications: { createBulk: jest.Mock; create: jest.Mock };
  let discord: { notifyClubCreationRequest: jest.Mock };
  let service: GroupsService;

  beforeEach(() => {
    process.env.ADMIN_USER_IDS = 'admin-uuid';
    creationRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((v: object) => v),
      save: jest.fn(async (v: object) => ({
        id: 42,
        created_at: new Date('2026-11-30T00:00:00Z'),
        ...v,
      })),
    };
    groupRepo = { findOne: jest.fn().mockResolvedValue(null) };
    notifications = {
      createBulk: jest.fn().mockResolvedValue(undefined),
      create: jest.fn().mockResolvedValue(undefined),
    };
    discord = { notifyClubCreationRequest: jest.fn().mockResolvedValue(undefined) };

    service = new GroupsService(
      groupRepo as never,
      {} as never, // groupMemberRepository
      {} as never, // joinRequestRepository
      creationRepo as never,
      {} as never, // announcementRepository
      {} as never, // gameRepository
      notifications as never,
      {} as never, // badgesService
      {} as never, // usersService
      discord as never,
    );
  });

  const params = {
    requester_id: 'user-uuid',
    name: '스트라이크 클럽',
    description: '소개',
    activity_region: '서울 강남구',
  };

  it('AC-1·2: 신청이 저장되면 관리자 알림함 + Discord 알림을 모두 보낸다', async () => {
    const saved = await service.createCreationRequest(params);
    expect(saved).toMatchObject({ id: 42, status: CreationRequestStatus.PENDING });
    expect(notifications.createBulk).toHaveBeenCalledWith(
      ['admin-uuid'],
      expect.objectContaining({ targetId: '42' }),
    );
    expect(discord.notifyClubCreationRequest).toHaveBeenCalledWith({
      id: 42,
      name: '스트라이크 클럽',
      description: '소개',
      activityRegion: '서울 강남구',
      createdAt: new Date('2026-11-30T00:00:00Z'),
    });
  });

  it('AC-5: 관리자 알림 저장(createBulk)이 실패해도 신청은 성공한다', async () => {
    notifications.createBulk.mockRejectedValueOnce(new Error('db down'));
    await expect(service.createCreationRequest(params)).resolves.toMatchObject({ id: 42 });
    expect(creationRepo.save).toHaveBeenCalledTimes(1);
    expect(discord.notifyClubCreationRequest).toHaveBeenCalledTimes(1);
  });

  it('AC-4: Discord 전송이 reject 돼도 신청은 성공한다', async () => {
    discord.notifyClubCreationRequest.mockRejectedValueOnce(new Error('webhook 404'));
    await expect(service.createCreationRequest(params)).resolves.toMatchObject({ id: 42 });
    await new Promise((r) => setImmediate(r)); // unhandled rejection 없는지 확인
  });

  it('AC-17: PENDING 중 재신청은 409, Discord 추가 발송 없음', async () => {
    creationRepo.findOne.mockResolvedValueOnce({ id: 1, status: CreationRequestStatus.PENDING });
    await expect(service.createCreationRequest(params)).rejects.toBeInstanceOf(ConflictException);
    expect(discord.notifyClubCreationRequest).not.toHaveBeenCalled();
    expect(notifications.createBulk).not.toHaveBeenCalled();
  });

  it('AC-11: 비관리자는 승인·반려·목록 API에서 403', async () => {
    await expect(service.approveCreationRequest(1, 'user-uuid')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(
      service.rejectCreationRequest(1, 'user-uuid', CreationRejectReason.OTHER),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.listCreationRequestsForAdmin('user-uuid')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  describe('AC-16: 승인·반려 시 신청자 알림 회귀', () => {
    const pendingRequest = () => ({
      id: 7,
      requester_id: 'user-uuid',
      name: '스트라이크 클럽',
      description: '소개',
      activity_region: '서울 강남구',
      cover_image_url: null,
      status: CreationRequestStatus.PENDING,
    });

    it('AC-16: 관리자가 승인하면 신청자에게 CLUB_CREATION_APPROVED 알림 1회', async () => {
      creationRepo.findOne.mockResolvedValueOnce(pendingRequest());
      // 승인 경로의 그룹 생성은 범위 밖이므로 목으로 대체한다.
      const createGroup = jest
        .spyOn(service, 'createGroup')
        .mockResolvedValue({ id: 99 } as never);

      const result = await service.approveCreationRequest(7, 'admin-uuid');

      expect(createGroup).toHaveBeenCalledWith(
        'user-uuid',
        expect.objectContaining({ name: '스트라이크 클럽' }),
      );
      expect(result.request.status).toBe(CreationRequestStatus.APPROVED);
      expect(notifications.create).toHaveBeenCalledTimes(1);
      expect(notifications.create).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-uuid',
          type: NotificationType.CLUB_CREATION_APPROVED,
          targetId: '99',
          actorId: 'admin-uuid',
        }),
      );
    });

    it('AC-16: 관리자가 반려하면 신청자에게 CLUB_CREATION_REJECTED 알림 1회', async () => {
      creationRepo.findOne.mockResolvedValueOnce(pendingRequest());

      const result = await service.rejectCreationRequest(
        7,
        'admin-uuid',
        CreationRejectReason.OTHER,
      );

      expect(result.status).toBe(CreationRequestStatus.REJECTED);
      expect(notifications.create).toHaveBeenCalledTimes(1);
      expect(notifications.create).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-uuid',
          type: NotificationType.CLUB_CREATION_REJECTED,
          targetId: '7',
          actorId: 'admin-uuid',
        }),
      );
    });
  });
});
