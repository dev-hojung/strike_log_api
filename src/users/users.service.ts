import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { JwtService } from '@nestjs/jwt';
import { DataSource, Repository } from 'typeorm';
import * as bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';
import { User } from './entities/user.entity';
import { FcmToken } from '../notifications/entities/fcm-token.entity';
import { AttendanceLog } from '../badges/entities/attendance-log.entity';
import { GameRoom } from '../game-rooms/entities/game-room.entity';
import { GameRoomParticipant } from '../game-rooms/entities/game-room-participant.entity';
import { Inquiry } from '../inquiries/entities/inquiry.entity';
import { JwtPayload } from '../auth/jwt.strategy';
import { AuthSessionService } from '../auth/auth-session.service';
import { AuthSession } from '../auth/entities/auth-session.entity';
import { EmailService } from '../email/email.service';
import { EmailAuth } from '../email/entities/email-auth.entity';

/** 로그인·가입 응답 형식 선택 (#124) */
export interface IssueTokenOptions {
  /** `X-Auth-Version: 2` 헤더가 있으면 true */
  authV2?: boolean;
  /** `X-Client-Platform` (android/ios) */
  platform?: string | null;
}

@Injectable()
export class UsersService {
  constructor(
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRepository(FcmToken)
    private readonly fcmTokenRepository: Repository<FcmToken>,
    private readonly jwtService: JwtService,
    private readonly emailService: EmailService,
    private readonly dataSource: DataSource,
    private readonly authSessions: AuthSessionService,
  ) {}

  /**
   * 유저 레코드로부터 JWT 발급. 응답에 access_token + 기본 프로필을 함께 담는다.
   *
   * #124: 새 앱(`X-Auth-Version: 2`)이면 세션을 만들고
   *   `{access_token(1h, ver:2, sid), access_token_expires_in, refresh_token, user}`를 돌려준다.
   * 헤더가 없으면(옛 앱) 지금과 똑같이 `{access_token(7d), user}`만 돌려준다.
   */
  private async issueToken(user: User, opts: IssueTokenOptions = {}) {
    const { password: _omit, ...safe } = user;
    if (opts.authV2) {
      const pair = await this.authSessions.createSession(
        { id: user.id, email: user.email },
        { platform: opts.platform ?? null },
      );
      return { ...pair, user: safe };
    }
    const payload: JwtPayload = { sub: user.id, email: user.email };
    const access_token = this.jwtService.sign(payload);
    return { access_token, user: safe };
  }

  /**
   * 이메일과 비밀번호를 사용하여 회원가입을 진행합니다.
   *
   * @param email 사용자 이메일
   * @param password 평문 비밀번호 (해싱 전)
   * @param nickname 선택적 닉네임
   * @returns 생성된 사용자 정보
   * @throws ConflictException 이미 존재하는 이메일일 경우 발생
   */
  async signup(
    email: string,
    password?: string,
    nickname?: string,
    opts: IssueTokenOptions = {},
  ) {
    // 비밀번호 필수. 빈 문자열도 허용 안 함 — 이전 구현은 password 누락 시 NULL로 저장되어
    // 이후 어떤 비밀번호로도 로그인 통과되는 버그가 있었음 (login 수정으로 차단됐지만
    // 가입 단계에서도 함께 막아 부적합 계정 자체가 안 생기게 한다).
    if (!password || password.length < 8) {
      throw new BadRequestException('비밀번호는 8자 이상이어야 합니다.');
    }

    const existingUser = await this.userRepository.findOne({
      where: { email },
    });
    if (existingUser) {
      throw new ConflictException('이미 가입된 이메일입니다.');
    }

    const id = randomUUID();
    const salt = await bcrypt.genSalt();
    const hashedPassword = await bcrypt.hash(password, salt);

    const user = this.userRepository.create({
      id,
      email,
      password: hashedPassword,
      nickname: nickname || email.split('@')[0], // 닉네임 미입력 시 이메일 아이디 사용
    });

    try {
      const saved = await this.userRepository.save(user);
      return await this.issueToken(saved, opts);
    } catch (e: any) {
      if (e?.code === 'ER_DUP_ENTRY' || e?.errno === 1062) {
        throw new ConflictException('이미 가입된 이메일입니다.');
      }
      throw e;
    }
  }

  /**
   * Supabase Auth 성공 시 DB에 유저 정보 동기화
   */

  /**
   * 이메일과 비밀번호를 사용하여 로그인을 진행합니다.
   *
   * 모든 경로에서 반드시 비밀번호 검증을 거치도록 한다.
   * (이전 구현은 user.password가 NULL이면 어떤 비밀번호든 통과되는 버그가 있었음)
   */
  async login(email: string, password?: string, opts: IssueTokenOptions = {}) {
    // password 컬럼은 엔티티에 select: false로 선언돼 있어 findOne 기본 SELECT에서 빠진다.
    // 검증을 위해 명시적으로 가져온다.
    const user = await this.userRepository
      .createQueryBuilder('user')
      .where('user.email = :email', { email })
      .addSelect('user.password')
      .getOne();
    if (!user) {
      throw new UnauthorizedException('이메일 또는 비밀번호가 일치하지 않습니다.');
    }
    if (!user.password) {
      throw new UnauthorizedException('이메일 또는 비밀번호가 일치하지 않습니다.');
    }
    if (!password) {
      throw new UnauthorizedException('비밀번호를 입력해주세요.');
    }

    const isPasswordValid = await bcrypt.compare(password, user.password);
    if (!isPasswordValid) {
      throw new UnauthorizedException('이메일 또는 비밀번호가 일치하지 않습니다.');
    }

    return this.issueToken(user, opts);
  }

  async syncUser(id: string, email: string) {
    let user = await this.userRepository.findOne({ where: { id } });
    if (!user) {
      user = this.userRepository.create({ id, email });
      await this.userRepository.save(user);
    }
    return user;
  }

  /**
   * ID로 유저 조회. 없으면 null 반환.
   * GameRoomsGateway 등 외부 서비스에서 trial 체크 시 사용.
   */
  async findById(id: string): Promise<User | null> {
    return this.userRepository.findOne({ where: { id } });
  }

  /**
   * 클럽 무료 체험을 아직 시작하지 않은 유저에게 30일 체험을 시작시킨다.
   * 이미 started_at이 있으면 멱등 처리(아무 것도 하지 않음).
   * createGroup / approveJoinRequest 시작부에서 호출.
   */
  async ensureClubTrialStarted(userId: string): Promise<void> {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user || user.club_trial_started_at) return;
    const now = new Date();
    const expires = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
    user.club_trial_started_at = now;
    user.club_trial_expires_at = expires;
    await this.userRepository.save(user);
  }

  /**
   * 해당 유저의 클럽 무료 체험이 현재 활성 상태인지 반환.
   * 플랫폼 어드민 면제 여부는 호출자가 처리한다.
   */
  isClubTrialActive(user: User): boolean {
    if (!user.club_trial_expires_at) return false;
    return user.club_trial_expires_at.getTime() > Date.now();
  }

  /**
   * 내 프로필 정보 조회
   */
  async getProfile(id: string) {
    const user = await this.userRepository.findOne({ where: { id } });
    if (!user) {
      throw new NotFoundException('유저를 찾을 수 없습니다.');
    }
    return user;
  }

  /**
   * 이메일 OTP 검증 후 비밀번호 재설정 (forgot-password 플로우).
   *
   * 보안 고려:
   *   - OTP는 EmailService.consumeOtp가 1회성으로 소비 (재사용 방지)
   *   - 사용자 존재 누설 방지를 위해 모든 실패는 동일한 401 메시지로 반환
   *   - newPassword 8자 이상 강제
   *
   * 흐름: 앱이 먼저 /email/send-otp + /email/verify-otp로 사용자 확인 → 본 엔드포인트로
   * 새 비밀번호 + 같은 OTP 코드 다시 보내서 소비 + 비밀번호 갱신.
   */
  async resetPasswordWithOtp(
    email: string,
    code: string,
    newPassword: string,
  ): Promise<{ message: string }> {
    if (!newPassword || newPassword.length < 8) {
      throw new BadRequestException('비밀번호는 8자 이상이어야 합니다.');
    }
    if (!email || !code) {
      throw new BadRequestException('인증번호가 일치하지 않거나 만료되었습니다.');
    }

    const consumed = await this.emailService.consumeOtp(email, code);
    if (!consumed) {
      throw new UnauthorizedException('인증번호가 일치하지 않거나 만료되었습니다.');
    }

    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) {
      // OTP는 이미 소비됐지만 사용자가 없으면 의미 없음. 동일한 메시지로 응답.
      throw new UnauthorizedException('인증번호가 일치하지 않거나 만료되었습니다.');
    }

    const salt = await bcrypt.genSalt();
    user.password = await bcrypt.hash(newPassword, salt);
    await this.userRepository.save(user);

    // #124: 탈취가 의심되는 흐름이므로 모든 refresh 세션을 폐기한다.
    // (레거시 7일 토큰과 이미 발급된 1h access 토큰은 stateless라 만료까지 유효 — 알려진 한계)
    await this.authSessions.revokeAllForUser(user.id, 'password_reset');

    return { message: '비밀번호가 변경되었습니다.' };
  }

  /**
   * 비밀번호 변경
   *
   * @param currentSid 요청 토큰의 세션 id(v2). 이 세션은 남기고 나머지 기기 세션을 폐기한다.
   */
  async changePassword(
    id: string,
    currentPassword: string,
    newPassword: string,
    currentSid?: string,
  ) {
    if (!newPassword || newPassword.length < 8) {
      throw new BadRequestException('비밀번호는 8자 이상이어야 합니다.');
    }
    // password는 select: false라 명시적으로 가져와야 한다.
    const user = await this.userRepository
      .createQueryBuilder('user')
      .where('user.id = :id', { id })
      .addSelect('user.password')
      .getOne();
    if (!user) {
      throw new NotFoundException('유저를 찾을 수 없습니다.');
    }

    if (!user.password) {
      throw new UnauthorizedException('비밀번호가 설정되지 않은 계정입니다.');
    }

    const isValid = await bcrypt.compare(currentPassword ?? '', user.password);
    if (!isValid) {
      // #124: 401이면 앱이 세션 만료로 보고 강제 로그아웃시키므로 400으로 응답한다.
      throw new BadRequestException({
        statusCode: 400,
        message: '현재 비밀번호가 일치하지 않습니다.',
        code: 'invalid_current_password',
      });
    }

    const salt = await bcrypt.genSalt();
    user.password = await bcrypt.hash(newPassword, salt);
    await this.userRepository.save(user);

    // #124: 현재 기기를 뺀 모든 세션 폐기 (분실 기기 로그아웃)
    await this.authSessions.revokeAllForUser(id, 'password_changed', currentSid);

    return { message: '비밀번호가 변경되었습니다.' };
  }

  /**
   * 내 프로필 정보 수정 (화이트리스트 필드만 허용)
   */
  async updateProfile(
    id: string,
    updateData: { nickname?: string; profile_image_url?: string; phone?: string },
  ) {
    const user = await this.getProfile(id);
    if (updateData.nickname !== undefined) user.nickname = updateData.nickname;
    if (updateData.profile_image_url !== undefined) user.profile_image_url = updateData.profile_image_url;
    if (updateData.phone !== undefined) user.phone = updateData.phone;
    return this.userRepository.save(user);
  }

  /**
   * 회원 탈퇴 — 본인 계정과 연관된 모든 데이터를 삭제한다.
   *
   * 삭제 범위:
   * - games / frames / game_series — FK CASCADE
   * - group_members / group_join_requests / group_creation_requests — FK CASCADE
   * - notifications / user_badges — FK CASCADE
   * - fcm_tokens / attendance_logs / game_rooms(host) / game_room_participants
   *   / inquiries / auth_sessions — user_id가 FK relation이 아닌 일반 컬럼이라 cascade되지 않으므로 직접 삭제
   * - email_auth — user_id가 없고 이메일로 저장되므로 해당 이메일의 행을 직접 삭제
   * - users 본 행
   *
   * 모든 삭제는 단일 트랜잭션으로 처리해 일부만 지워지는 상태를 방지한다.
   * 그룹(클럽) 자체는 삭제하지 않는다. 사용자가 만든 클럽이라도 다른 멤버가 남아 있다면 보존.
   *
   * @throws NotFoundException 대상 사용자가 존재하지 않을 때
   */
  async deleteMe(userId: string): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const user = await manager.findOne(User, {
        where: { id: userId },
        select: { id: true, email: true },
      });
      if (!user) {
        throw new NotFoundException('사용자를 찾을 수 없습니다.');
      }

      // email_auth는 user_id가 아니라 이메일로 저장되므로 이메일 기준으로 삭제한다.
      // (개인정보처리방침: 탈퇴 시 인증 기록도 함께 파기)
      if (user.email) {
        await manager.delete(EmailAuth, { email: user.email });
      }

      // user_id가 FK relation이 아닌 일반 컬럼이라 cascade되지 않는 데이터들을 직접 정리.
      await manager.delete(FcmToken, { userId });
      // #124: refresh 세션도 FK가 없으므로 직접 삭제
      await manager.delete(AuthSession, { user_id: userId });
      await manager.delete(AttendanceLog, { user_id: userId });
      await manager.delete(GameRoomParticipant, { user_id: userId });
      // 사용자가 호스트한 방 삭제 → 해당 방의 다른 참가자 행은 FK CASCADE로 함께 정리.
      await manager.delete(GameRoom, { host_id: userId });
      await manager.delete(Inquiry, { user_id: userId });

      // users 삭제 → games/frames/series/group_*/notifications/user_badges는 FK CASCADE.
      const result = await manager.delete(User, { id: userId });
      if (result.affected === 0) {
        throw new NotFoundException('사용자를 찾을 수 없습니다.');
      }
    });
  }
}
