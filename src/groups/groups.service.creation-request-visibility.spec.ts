import { ForbiddenException } from '@nestjs/common';
import { getMetadataArgsStorage } from 'typeorm';
import { GroupsService } from './groups.service';
import {
  CreationRequestStatus,
  GroupCreationRequest,
} from './entities/group-creation-request.entity';
import { User } from '../users/entities/user.entity';

/**
 * #168: 클럽 생성 신청 "대기" 항목 노출 범위 (권한 경계 회귀).
 * - AC10: 비관리자는 관리자 목록 조회 403, DB 조회 자체를 하지 않는다
 * - AC11: /creation-requests/me 는 토큰 사용자(requester_id) 신청만 조회
 * - AC12: requester 관계에 password 컬럼이 실리지 않는다 (select:false)
 * 레포지토리는 목으로 대체한다 (서버·DB 기동 없음).
 */
describe('GroupsService — 클럽 생성 신청 노출 범위 (#168)', () => {
  let creationRepo: { find: jest.Mock };
  let service: GroupsService;

  beforeEach(() => {
    process.env.ADMIN_USER_IDS = 'admin-uuid, admin-2';
    creationRepo = { find: jest.fn().mockResolvedValue([]) };
    service = new GroupsService(
      {} as never, // groupRepository
      {} as never, // groupMemberRepository
      {} as never, // joinRequestRepository
      creationRepo as never,
      {} as never, // announcementRepository
      {} as never, // gameRepository
      {} as never, // notificationsService
      {} as never, // badgesService
      {} as never, // usersService
      {} as never, // discord
    );
  });

  afterEach(() => {
    delete process.env.ADMIN_USER_IDS;
  });

  describe('AC10: 관리자 목록', () => {
    it.each([undefined, ...Object.values(CreationRequestStatus)])(
      '비관리자는 status=%s 조회도 403, 레포지토리를 호출하지 않는다',
      async (status) => {
        await expect(
          service.listCreationRequestsForAdmin('user-uuid', status as CreationRequestStatus),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(creationRepo.find).not.toHaveBeenCalled();
      },
    );

    it('ADMIN_USER_IDS 가 비어 있으면 아무도 관리자가 아니다 (C4 판단 근거)', async () => {
      process.env.ADMIN_USER_IDS = '';
      await expect(service.listCreationRequestsForAdmin('admin-uuid')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('관리자(공백 포함 목록의 두 번째 ID)는 status 필터 그대로 조회', async () => {
      await service.listCreationRequestsForAdmin('admin-2', CreationRequestStatus.PENDING);
      expect(creationRepo.find).toHaveBeenCalledWith({
        where: { status: CreationRequestStatus.PENDING },
        relations: ['requester'],
        order: { created_at: 'DESC' },
      });
    });

    it('관리자가 status 없이 조회하면 전체', async () => {
      await service.listCreationRequestsForAdmin('admin-uuid');
      expect(creationRepo.find).toHaveBeenCalledWith(expect.objectContaining({ where: {} }));
    });
  });

  describe('AC11: 내 신청 목록', () => {
    it('requester_id = 토큰 사용자 조건으로만 조회한다 (상태 무관, 최신순)', async () => {
      await service.listMyCreationRequests('user-uuid');
      expect(creationRepo.find).toHaveBeenCalledTimes(1);
      expect(creationRepo.find).toHaveBeenCalledWith({
        where: { requester_id: 'user-uuid' },
        relations: ['requester'],
        order: { created_at: 'DESC' },
      });
    });

    it('관리자도 /me 에서는 본인 신청만 (관리자 권한으로 확장되지 않음)', async () => {
      await service.listMyCreationRequests('admin-uuid');
      expect(creationRepo.find.mock.calls[0][0].where).toEqual({ requester_id: 'admin-uuid' });
    });
  });

  describe('AC12: requester 응답에 비밀번호 미포함', () => {
    it('User.password 컬럼은 select:false 라 relations 로딩에 포함되지 않는다', () => {
      const col = getMetadataArgsStorage().columns.find(
        (c) => c.target === User && c.propertyName === 'password',
      );
      expect(col).toBeDefined();
      expect(col!.options.select).toBe(false);
    });

    it('비밀번호 외에 select:false 가 빠진 비밀 성격 컬럼이 없다 (password 만 비밀)', () => {
      const userCols = getMetadataArgsStorage()
        .columns.filter((c) => c.target === User)
        .map((c) => c.propertyName);
      const secretLike = userCols.filter((p) => /pass|secret|token|hash/i.test(p));
      expect(secretLike).toEqual(['password']);
    });
  });

  it('C2 근거: 엔티티에 admin_reminded_at 컬럼이 있어 운영 DB에 마이그레이션 1806 이 필요하다', () => {
    const col = getMetadataArgsStorage().columns.find(
      (c) => c.target === GroupCreationRequest && c.propertyName === 'admin_reminded_at',
    );
    expect(col).toBeDefined();
  });
});
