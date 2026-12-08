import { Controller, Get, Post, Patch, Delete, Body, Param, Query, GoneException, UseGuards } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiParam, ApiBody, ApiQuery, ApiBearerAuth } from '@nestjs/swagger';
import { GroupsService } from './groups.service';
import { ClubEventsService } from './club-events.service';
import {
  CreationRequestStatus,
  CreationRejectReason,
} from './entities/group-creation-request.entity';
import { ClubEventStatus } from './entities/club-event.entity';
import { isPlatformAdmin } from '../common/admin';
import { CurrentUser } from '../auth/current-user.decorator';
import { ClubAccessGuard } from '../auth/club-access.guard';
import { CreateClubEventDto } from './dto/create-club-event.dto';
import { UpdateClubEventDto } from './dto/update-club-event.dto';
import { AssignLanesDto } from './dto/assign-lanes.dto';
import { AddParticipantsDto } from './dto/add-participants.dto';

@ApiTags('groups')
@ApiBearerAuth('access-token')
@Controller('groups')
export class GroupsController {
  constructor(
    private readonly groupsService: GroupsService,
    private readonly clubEventsService: ClubEventsService,
  ) {}

  /**
   * 새로운 클럽을 생성합니다. (플랫폼 관리자 전용 — 일반 유저는 creation-requests 사용)
   */
  @ApiOperation({ summary: '새 클럽 생성 (플랫폼 관리자 전용)' })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string', example: '볼링 클럽 A' },
        description: { type: 'string', example: '주말 볼링 모임' },
        cover_image_url: { type: 'string', example: 'https://example.com/cover.png' },
      },
    },
  })
  @Post()
  createGroup(
    @CurrentUser('id') userId: string,
    @Body()
    body: {
      name: string;
      description?: string;
      cover_image_url?: string;
    },
  ) {
    // 일반 유저는 POST /groups/creation-requests를 사용. 관리자만 즉시 생성 허용.
    if (!isPlatformAdmin(userId)) {
      throw new GoneException(
        '직접 생성은 지원되지 않습니다. POST /groups/creation-requests를 사용해주세요.',
      );
    }
    return this.groupsService.createGroup(userId, body);
  }

  @ApiOperation({ summary: '전체 클럽 목록 조회' })
  @Get()
  getAllGroups() {
    return this.groupsService.getAllGroups();
  }

  @ApiOperation({ summary: '내가 속한 클럽 목록 조회' })
  @Get('me')
  getMyGroups(@CurrentUser('id') userId: string) {
    return this.groupsService.getMyGroups(userId);
  }

  // ──────────────────────────────────────
  //  초대 코드로 가입 (승인 없이 즉시 가입)
  //  주의: `@Get(':id')` 이전에 정의해야 한다.
  // ──────────────────────────────────────

  @ApiOperation({ summary: '초대 코드로 클럽 미리보기 조회' })
  @ApiParam({ name: 'code', description: '초대 코드', example: 'ABCD2345' })
  @Get('by-code/:code')
  getGroupByInviteCode(@Param('code') code: string) {
    return this.groupsService.getGroupByInviteCode(code);
  }

  @ApiOperation({ summary: '초대 코드로 클럽 즉시 가입' })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['code'],
      properties: {
        code: { type: 'string', example: 'ABCD2345' },
      },
    },
  })
  @Post('join-by-code')
  joinByInviteCode(
    @CurrentUser('id') userId: string,
    @Body() body: { code: string },
  ) {
    return this.groupsService.joinByInviteCode(body?.code, userId);
  }

  // ──────────────────────────────────────
  //  클럽 생성 (creation-requests)
  //  #206: 승인제 폐지 → POST 시 즉시 생성. 승인·반려·취소 API는 기존 PENDING 정리용으로 유지
  // ──────────────────────────────────────
  // 주의: NestJS 라우트 매칭은 정의 순서를 따르므로
  // `@Get(':id')` 이전에 정의해야 한다.

  @ApiOperation({
    summary: '클럽 생성(즉시)',
    description:
      '관리자 승인 없이 즉시 클럽을 만들고 요청자를 OWNER로 등록한다. 응답은 신청 row(status=approved, approved_group_id). 1인 1클럽·이름 중복·24시간 2회 제한 위반 시 409.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string', example: '볼링 클럽 A' },
        description: { type: 'string' },
        cover_image_url: { type: 'string' },
      },
    },
  })
  @Post('creation-requests')
  createCreationRequest(
    @CurrentUser('id') userId: string,
    @Body()
    body: {
      name: string;
      description?: string;
      activity_region?: string;
      cover_image_url?: string;
    },
  ) {
    return this.groupsService.createCreationRequest({
      requester_id: userId,
      name: body.name,
      description: body.description,
      activity_region: body.activity_region,
      cover_image_url: body.cover_image_url,
    });
  }

  @ApiOperation({ summary: '내 클럽 생성 신청 목록' })
  @Get('creation-requests/me')
  getMyCreationRequests(@CurrentUser('id') userId: string) {
    return this.groupsService.listMyCreationRequests(userId);
  }

  @ApiOperation({ summary: '[ADMIN] 클럽 생성 신청 목록 조회' })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: CreationRequestStatus,
  })
  @Get('creation-requests')
  listCreationRequestsForAdmin(
    @CurrentUser('id') userId: string,
    @Query('status') status?: CreationRequestStatus,
  ) {
    return this.groupsService.listCreationRequestsForAdmin(userId, status);
  }

  @ApiOperation({ summary: '[ADMIN] 클럽 생성 신청 승인' })
  @ApiParam({ name: 'id', description: '신청 ID' })
  @Post('creation-requests/:id/approve')
  approveCreationRequest(@Param('id') id: string, @CurrentUser('id') userId: string) {
    return this.groupsService.approveCreationRequest(+id, userId);
  }

  @ApiOperation({ summary: '[ADMIN] 클럽 생성 신청 반려' })
  @ApiParam({ name: 'id', description: '신청 ID' })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['reason'],
      properties: {
        reason: {
          type: 'string',
          enum: Object.values(CreationRejectReason),
        },
      },
    },
  })
  @Post('creation-requests/:id/reject')
  rejectCreationRequest(
    @Param('id') id: string,
    @CurrentUser('id') userId: string,
    @Body() body: { reason: CreationRejectReason },
  ) {
    return this.groupsService.rejectCreationRequest(+id, userId, body.reason);
  }

  @ApiOperation({ summary: '본인 클럽 생성 신청 취소' })
  @ApiParam({ name: 'id', description: '신청 ID' })
  @Post('creation-requests/:id/cancel')
  cancelCreationRequest(@Param('id') id: string, @CurrentUser('id') userId: string) {
    return this.groupsService.cancelCreationRequest(+id, userId);
  }

  // ──────────────────────────────────────

  @ApiOperation({ summary: '클럽 상세 정보 조회' })
  @ApiParam({ name: 'id', description: '클럽 ID', example: '1' })
  @Get(':id')
  getGroupDetail(@Param('id') id: string) {
    return this.groupsService.getGroupDetail(+id);
  }

  @ApiOperation({
    summary: '클럽 리더보드 조회 (평균 점수 내림차순)',
    description:
      '클럽 멤버 전원의 누적 평균/최고 점수/경기 수를 집계해 정렬한 리스트와 본인 순위(myRank)를 함께 반환.',
  })
  @ApiParam({ name: 'id', description: '클럽 ID', example: '1' })
  @UseGuards(ClubAccessGuard)
  @Get(':id/leaderboard')
  getLeaderboard(
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
  ) {
    return this.groupsService.getClubLeaderboard(+id, userId);
  }

  /**
   * [DEPRECATED] 즉시 가입은 폐기됨. join-requests를 사용하세요.
   */
  @ApiOperation({ summary: '[DEPRECATED] 즉시 가입 (폐기됨, join-requests 사용)' })
  @ApiParam({ name: 'id', description: '클럽 ID', example: '1' })
  @Post(':id/join')
  joinGroup() {
    throw new GoneException(
      '즉시 가입은 더 이상 지원되지 않습니다. POST /groups/:id/join-requests를 사용해주세요.',
    );
  }

  // ──────────────────────────────────────
  //  가입 신청 승인제
  // ──────────────────────────────────────

  /**
   * 가입 신청 생성
   */
  @ApiOperation({ summary: '클럽 가입 신청 생성' })
  @ApiParam({ name: 'id', description: '클럽 ID', example: '1' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        message: { type: 'string', example: '가입하고 싶습니다!' },
      },
    },
  })
  @Post(':id/join-requests')
  createJoinRequest(
    @Param('id') id: string,
    @CurrentUser('id') userId: string,
    @Body() body: { message?: string },
  ) {
    return this.groupsService.createJoinRequest(+id, userId, body?.message);
  }

  /**
   * 가입 신청 목록 조회 (클럽장 전용)
   */
  @ApiOperation({ summary: '가입 신청 목록 조회 (클럽장 전용)' })
  @ApiParam({ name: 'id', description: '클럽 ID', example: '1' })
  @Get(':id/join-requests')
  getJoinRequests(@Param('id') id: string, @CurrentUser('id') userId: string) {
    return this.groupsService.getJoinRequests(+id, userId);
  }

  /**
   * 가입 신청 승인 (클럽장 전용)
   */
  @ApiOperation({ summary: '가입 신청 승인 (클럽장 전용)' })
  @ApiParam({ name: 'id', description: '클럽 ID', example: '1' })
  @ApiParam({ name: 'requestId', description: '신청 ID', example: '5' })
  @Post(':id/join-requests/:requestId/approve')
  approveJoinRequest(
    @Param('id') id: string,
    @Param('requestId') requestId: string,
    @CurrentUser('id') userId: string,
  ) {
    return this.groupsService.approveJoinRequest(+id, +requestId, userId);
  }

  /**
   * 가입 신청 거절 (클럽장 전용)
   */
  @ApiOperation({ summary: '가입 신청 거절 (클럽장 전용)' })
  @ApiParam({ name: 'id', description: '클럽 ID', example: '1' })
  @ApiParam({ name: 'requestId', description: '신청 ID', example: '5' })
  @Post(':id/join-requests/:requestId/reject')
  rejectJoinRequest(
    @Param('id') id: string,
    @Param('requestId') requestId: string,
    @CurrentUser('id') userId: string,
  ) {
    return this.groupsService.rejectJoinRequest(+id, +requestId, userId);
  }

  // ──────────────────────────────────────
  //  초대 코드 관리 (STAFF+)
  // ──────────────────────────────────────

  @ApiOperation({ summary: '클럽 초대 코드 조회 (없으면 발급, STAFF+)' })
  @ApiParam({ name: 'id', description: '클럽 ID', example: '1' })
  @Get(':id/invite-code')
  getInviteCode(@Param('id') id: string, @CurrentUser('id') userId: string) {
    return this.groupsService.getOrCreateInviteCode(+id, userId);
  }

  @ApiOperation({ summary: '클럽 초대 코드 재발급 (회전, STAFF+)' })
  @ApiParam({ name: 'id', description: '클럽 ID', example: '1' })
  @Post(':id/invite-code')
  rotateInviteCode(@Param('id') id: string, @CurrentUser('id') userId: string) {
    return this.groupsService.rotateInviteCode(+id, userId);
  }

  @ApiOperation({ summary: '클럽 멤버 목록 조회' })
  @ApiParam({ name: 'id', description: '클럽 ID', example: '1' })
  @UseGuards(ClubAccessGuard)
  @Get(':id/members')
  getMembers(@Param('id') id: string) {
    return this.groupsService.getMembers(+id);
  }

  @ApiOperation({ summary: '클럽 멤버 목록 + 통계 조회' })
  @ApiParam({ name: 'id', description: '클럽 ID', example: '1' })
  @UseGuards(ClubAccessGuard)
  @Get(':id/members-with-stats')
  getMembersWithStats(@Param('id') id: string) {
    return this.groupsService.getMembersWithStats(+id);
  }

  @ApiOperation({
    summary: '내가 운영자인 클럽의 pending 가입 신청 수',
    description: '하단 네비/헤더 뱃지에 사용. 일반 멤버는 항상 0.',
  })
  @Get('me/pending-join-requests-count')
  async getMyPendingJoinRequestsCount(@CurrentUser('id') userId: string) {
    const count = await this.groupsService.countPendingJoinRequestsForAdmin(userId);
    return { count };
  }

  @ApiOperation({
    summary: '운영진(STAFF) 임명 (클럽장 전용)',
    description:
      '호출자는 해당 클럽의 OWNER여야 한다. 대상이 본인이거나 이미 STAFF 이상이면 409.',
  })
  @ApiParam({ name: 'id', description: '클럽 ID', example: '1' })
  @ApiParam({ name: 'userId', description: '임명 대상 사용자 UUID' })
  @Post(':id/members/:userId/promote')
  appointStaff(
    @Param('id') id: string,
    @Param('userId') targetUserId: string,
    @CurrentUser('id') currentUserId: string,
  ) {
    return this.groupsService.appointStaff(+id, currentUserId, targetUserId);
  }

  @ApiOperation({
    summary: '운영진(STAFF) 해제 (클럽장 전용)',
    description:
      '호출자는 해당 클럽의 OWNER여야 한다. 대상이 STAFF가 아니면 400.',
  })
  @ApiParam({ name: 'id', description: '클럽 ID', example: '1' })
  @ApiParam({ name: 'userId', description: '해제 대상 사용자 UUID' })
  @Delete(':id/members/:userId/staff')
  revokeStaff(
    @Param('id') id: string,
    @Param('userId') targetUserId: string,
    @CurrentUser('id') currentUserId: string,
  ) {
    return this.groupsService.revokeStaff(+id, currentUserId, targetUserId);
  }

  @ApiOperation({
    summary: '클럽장 이양 (클럽장 전용)',
    description:
      '현재 OWNER만 호출 가능. 대상을 OWNER로, 본인을 STAFF로 변경. 트랜잭션으로 원자적 이양.',
  })
  @ApiParam({ name: 'id', description: '클럽 ID', example: '1' })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['targetUserId'],
      properties: {
        targetUserId: { type: 'string', description: '이양 대상 사용자 UUID' },
      },
    },
  })
  @Post(':id/transfer-ownership')
  transferOwnership(
    @Param('id') id: string,
    @CurrentUser('id') currentUserId: string,
    @Body() body: { targetUserId: string },
  ) {
    return this.groupsService.transferOwnership(+id, currentUserId, body.targetUserId);
  }

  @ApiOperation({
    summary: '클럽 탈퇴',
    description:
      '본인 멤버십 삭제. 유일 ADMIN+다른 멤버 있으면 409 (권한 위임 필요). 본인이 유일 멤버면 클럽도 함께 삭제.',
  })
  @ApiParam({ name: 'id', description: '클럽 ID', example: '1' })
  @Delete(':id/leave')
  leaveGroup(
    @Param('id') id: string,
    @CurrentUser('id') currentUserId: string,
  ) {
    return this.groupsService.leaveGroup(+id, currentUserId);
  }

  @ApiOperation({
    summary: '회원 추방',
    description:
      '운영자만 호출 가능. 일반 MEMBER만 추방할 수 있고 ADMIN/본인은 차단된다. 추방 시 대상에게 CLUB_KICKED 알림 발송.',
  })
  @ApiParam({ name: 'id', description: '클럽 ID', example: '1' })
  @ApiParam({ name: 'userId', description: '추방 대상 사용자 UUID' })
  @Delete(':id/members/:userId')
  kickMember(
    @Param('id') id: string,
    @Param('userId') targetUserId: string,
    @CurrentUser('id') currentUserId: string,
  ) {
    return this.groupsService.kickMember(+id, currentUserId, targetUserId);
  }

  // ─── 클럽 공지사항 ──────────────────────────────────────

  @ApiOperation({ summary: '클럽 공지 목록', description: '멤버만 조회 가능.' })
  @ApiParam({ name: 'id', description: '클럽 ID' })
  @UseGuards(ClubAccessGuard)
  @Get(':id/announcements')
  listAnnouncements(
    @Param('id') id: string,
    @CurrentUser('id') currentUserId: string,
  ) {
    return this.groupsService.listAnnouncements(+id, currentUserId);
  }

  @ApiOperation({
    summary: '클럽 공지 작성',
    description: '운영자만. 작성 후 멤버 전원에게 CLUB_ANNOUNCEMENT 알림 발송. link_url 포함 가능.',
  })
  @ApiParam({ name: 'id', description: '클럽 ID' })
  @UseGuards(ClubAccessGuard)
  @Post(':id/announcements')
  createAnnouncement(
    @Param('id') id: string,
    @CurrentUser('id') currentUserId: string,
    @Body() body: { title: string; body: string; pinned?: boolean; link_url?: string | null },
  ) {
    return this.groupsService.createAnnouncement(+id, currentUserId, body);
  }

  @ApiOperation({ summary: '클럽 공지 수정', description: '운영자만. link_url 포함 가능.' })
  @ApiParam({ name: 'id', description: '클럽 ID' })
  @ApiParam({ name: 'aid', description: '공지 ID' })
  @UseGuards(ClubAccessGuard)
  @Patch(':id/announcements/:aid')
  updateAnnouncement(
    @Param('id') id: string,
    @Param('aid') aid: string,
    @CurrentUser('id') currentUserId: string,
    @Body() body: { title?: string; body?: string; pinned?: boolean; link_url?: string | null },
  ) {
    return this.groupsService.updateAnnouncement(+id, +aid, currentUserId, body);
  }

  @ApiOperation({ summary: '클럽 공지 삭제', description: '운영자만.' })
  @ApiParam({ name: 'id', description: '클럽 ID' })
  @ApiParam({ name: 'aid', description: '공지 ID' })
  @UseGuards(ClubAccessGuard)
  @Delete(':id/announcements/:aid')
  deleteAnnouncement(
    @Param('id') id: string,
    @Param('aid') aid: string,
    @CurrentUser('id') currentUserId: string,
  ) {
    return this.groupsService.deleteAnnouncement(+id, +aid, currentUserId);
  }

  // ─── 정기전/모임 ──────────────────────────────────────────

  @ApiOperation({ summary: '정기전 생성 (운영자 전용)' })
  @ApiParam({ name: 'id', description: '클럽 ID' })
  @UseGuards(ClubAccessGuard)
  @Post(':id/events')
  createEvent(
    @Param('id') id: string,
    @CurrentUser('id') currentUserId: string,
    @Body() dto: CreateClubEventDto,
  ) {
    return this.clubEventsService.createEvent(+id, currentUserId, dto);
  }

  @ApiOperation({ summary: '정기전 목록 조회' })
  @ApiParam({ name: 'id', description: '클럽 ID' })
  @ApiQuery({ name: 'status', required: false, enum: ClubEventStatus })
  @UseGuards(ClubAccessGuard)
  @Get(':id/events')
  listEvents(
    @Param('id') id: string,
    @Query('status') status?: ClubEventStatus,
  ) {
    return this.clubEventsService.listEvents(+id, status);
  }

  @ApiOperation({ summary: '정기전 상세 조회 (참가자·레인·팀 포함)' })
  @ApiParam({ name: 'id', description: '클럽 ID' })
  @ApiParam({ name: 'eid', description: '정기전 ID' })
  @UseGuards(ClubAccessGuard)
  @Get(':id/events/:eid')
  getEvent(
    @Param('id') id: string,
    @Param('eid') eid: string,
  ) {
    return this.clubEventsService.getEvent(+eid, +id);
  }

  @ApiOperation({ summary: '정기전 수정 (운영자 전용)' })
  @ApiParam({ name: 'id', description: '클럽 ID' })
  @ApiParam({ name: 'eid', description: '정기전 ID' })
  @UseGuards(ClubAccessGuard)
  @Patch(':id/events/:eid')
  updateEvent(
    @Param('id') id: string,
    @Param('eid') eid: string,
    @CurrentUser('id') currentUserId: string,
    @Body() dto: UpdateClubEventDto,
  ) {
    return this.clubEventsService.updateEvent(+eid, +id, currentUserId, dto);
  }

  @ApiOperation({ summary: '정기전 완료 처리 (운영자 전용) — 순위·평균 스냅샷 반환' })
  @ApiParam({ name: 'id', description: '클럽 ID' })
  @ApiParam({ name: 'eid', description: '정기전 ID' })
  @UseGuards(ClubAccessGuard)
  @Post(':id/events/:eid/complete')
  completeEvent(
    @Param('id') id: string,
    @Param('eid') eid: string,
    @CurrentUser('id') currentUserId: string,
  ) {
    return this.clubEventsService.completeEvent(+eid, +id, currentUserId);
  }

  @ApiOperation({ summary: '본인 참석 신청 (클럽 멤버 전용)' })
  @ApiParam({ name: 'id', description: '클럽 ID' })
  @ApiParam({ name: 'eid', description: '정기전 ID' })
  @UseGuards(ClubAccessGuard)
  @Post(':id/events/:eid/attend')
  attendEvent(
    @Param('id') id: string,
    @Param('eid') eid: string,
    @CurrentUser('id') currentUserId: string,
  ) {
    return this.clubEventsService.attendEvent(+eid, +id, currentUserId);
  }

  @ApiOperation({ summary: '본인 참석 취소 (클럽 멤버 전용)' })
  @ApiParam({ name: 'id', description: '클럽 ID' })
  @ApiParam({ name: 'eid', description: '정기전 ID' })
  @UseGuards(ClubAccessGuard)
  @Delete(':id/events/:eid/attend')
  unattendEvent(
    @Param('id') id: string,
    @Param('eid') eid: string,
    @CurrentUser('id') currentUserId: string,
  ) {
    return this.clubEventsService.unattendEvent(+eid, +id, currentUserId);
  }

  @ApiOperation({ summary: '참가자 추가 (운영자 전용)' })
  @ApiParam({ name: 'id', description: '클럽 ID' })
  @ApiParam({ name: 'eid', description: '정기전 ID' })
  @UseGuards(ClubAccessGuard)
  @Post(':id/events/:eid/participants')
  addParticipants(
    @Param('id') id: string,
    @Param('eid') eid: string,
    @CurrentUser('id') currentUserId: string,
    @Body() dto: AddParticipantsDto,
  ) {
    return this.clubEventsService.addParticipants(+eid, +id, currentUserId, dto);
  }

  @ApiOperation({ summary: '참가자 제거 (운영자 전용)' })
  @ApiParam({ name: 'id', description: '클럽 ID' })
  @ApiParam({ name: 'eid', description: '정기전 ID' })
  @ApiParam({ name: 'uid', description: '제거할 user_id' })
  @UseGuards(ClubAccessGuard)
  @Delete(':id/events/:eid/participants/:uid')
  removeParticipant(
    @Param('id') id: string,
    @Param('eid') eid: string,
    @Param('uid') uid: string,
    @CurrentUser('id') currentUserId: string,
  ) {
    return this.clubEventsService.removeParticipant(+eid, +id, currentUserId, uid);
  }

  @ApiOperation({ summary: '레인/팀 배치 (운영자 전용)' })
  @ApiParam({ name: 'id', description: '클럽 ID' })
  @ApiParam({ name: 'eid', description: '정기전 ID' })
  @UseGuards(ClubAccessGuard)
  @Post(':id/events/:eid/assign-lanes')
  assignLanes(
    @Param('id') id: string,
    @Param('eid') eid: string,
    @CurrentUser('id') currentUserId: string,
    @Body() dto: AssignLanesDto,
  ) {
    return this.clubEventsService.assignLanes(+eid, +id, currentUserId, dto);
  }

  @ApiOperation({ summary: '정기전 결과 집계 (참가자/팀 순위·평균)' })
  @ApiParam({ name: 'id', description: '클럽 ID' })
  @ApiParam({ name: 'eid', description: '정기전 ID' })
  @UseGuards(ClubAccessGuard)
  @Get(':id/events/:eid/result')
  getEventResult(
    @Param('id') id: string,
    @Param('eid') eid: string,
  ) {
    return this.clubEventsService.getEventResult(+eid, +id);
  }
}
