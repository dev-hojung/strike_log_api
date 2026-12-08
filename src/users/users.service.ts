import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { JwtService } from '@nestjs/jwt';
import { DataSource, EntityManager, Repository } from 'typeorm';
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
import { normalizeEmail } from '../common/normalize-email';
import { maskEmail } from '../inquiries/inquiries.service';
import { normalizeSignupCode, resolveSignupOtpMode } from './signup-otp-mode';
import { isPlatformAdmin } from '../common/admin';
import { DeletedAccountTrial } from './entities/deleted-account-trial.entity';
import {
  DELETED_ACCOUNT_TRIAL_RETENTION_MS,
  hashEmailForTrial,
  resolveDeletedAccountTrialKey,
} from './deleted-account-hash';

/** 계정당 1회 클럽 무료 체험 기간 (30일). ensureClubTrialStarted·탈퇴 기록(#209)이 같이 쓴다. */
export const CLUB_TRIAL_DURATION_MS = 30 * 24 * 60 * 60 * 1000;

/** 가입 409 응답의 `code`. 앱이 이 값으로 "이미 가입된 이메일" 안내를 띄운다. (#170) */
export const EMAIL_ALREADY_REGISTERED = 'EMAIL_ALREADY_REGISTERED';

/**
 * 가입 400 응답의 `code`. 이메일 OTP 인증이 없거나·틀렸거나·만료됐거나·이미 쓰였을 때. (#171)
 * 원인을 구분하지 않고 같은 응답을 준다. 앱은 이 값을 받으면 인증 단계로 되돌린다.
 */
export const EMAIL_NOT_VERIFIED = 'EMAIL_NOT_VERIFIED';

/** 가입 성공 경로 관측용 (#171). strict 전환 판단 근거(legacy_verified 비율). */
type SignupOtpPath = 'code' | 'legacy_verified';

/** 로그인·가입 응답 형식 선택 (#124) */
export interface IssueTokenOptions {
  /** `X-Auth-Version: 2` 헤더가 있으면 true */
  authV2?: boolean;
  /** `X-Client-Platform` (android/ios) */
  platform?: string | null;
}

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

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
   * #171: 이메일 OTP 인증을 서버에서 확인한다. 검사 순서는 고정이다(이메일 열거 방지).
   *   1) 입력 검증(400) → 2) OTP 소비(실패 시 400 EMAIL_NOT_VERIFIED)
   *   → 3) 가입 여부(409 EMAIL_ALREADY_REGISTERED) → 4) 생성
   * 409는 메일함 소유를 증명한 사람에게만 보인다.
   * OTP 소비와 users INSERT는 한 트랜잭션이다. INSERT가 실패하면 OTP도 되살아나 같은 code로 다시 시도할 수 있다.
   *
   * @param code 앱이 verify-otp에 보낸 것과 같은 OTP. 구버전 앱은 보내지 않는다(SIGNUP_OTP_MODE 참고).
   * @throws BadRequestException 입력 오류, 또는 EMAIL_NOT_VERIFIED
   * @throws ConflictException 이미 존재하는 이메일일 경우 발생
   */
  async signup(
    email: string,
    password?: string,
    nickname?: string,
    opts: IssueTokenOptions = {},
    code?: unknown,
  ) {
    // 비밀번호 필수. 빈 문자열도 허용 안 함 — 이전 구현은 password 누락 시 NULL로 저장되어
    // 이후 어떤 비밀번호로도 로그인 통과되는 버그가 있었음 (login 수정으로 차단됐지만
    // 가입 단계에서도 함께 막아 부적합 계정 자체가 안 생기게 한다).
    if (!password || password.length < 8) {
      throw new BadRequestException('비밀번호는 8자 이상이어야 합니다.');
    }
    if (!email || typeof email !== 'string') {
      throw new BadRequestException('이메일을 입력해주세요.');
    }
    email = normalizeEmail(email);

    const otpCode = normalizeSignupCode(code);
    const path: SignupOtpPath = otpCode === null ? 'legacy_verified' : 'code';
    if (otpCode === null && resolveSignupOtpMode() === 'strict') {
      throw this.emailNotVerified(path, 'strict_no_code');
    }

    // 해시는 트랜잭션 밖에서 미리 한다(잠금 시간을 줄이기 위해).
    const salt = await bcrypt.genSalt();
    const hashedPassword = await bcrypt.hash(password, salt);
    const user = this.userRepository.create({
      id: randomUUID(),
      email,
      password: hashedPassword,
      nickname: nickname || email.split('@')[0], // 닉네임 미입력 시 이메일 아이디 사용
    });

    // #209: 탈퇴 계정 체험 기록 대조용 해시. 키나 보관 테이블이 없으면 대조하지 않는다.
    const trialKey = resolveDeletedAccountTrialKey();
    const emailHash = trialKey ? hashEmailForTrial(email, trialKey) : null;
    let trialRestored = false;

    // 'taken'은 throw하지 않고 반환해 커밋한다 → 409여도 OTP는 소비된 상태로 남는다(PRD D3).
    // users 저장의 중복 키(동시 가입)는 throw → 롤백되어 OTP가 되살아난다.
    let outcome: 'not_verified' | 'taken' | User;
    try {
      outcome = await this.dataSource.transaction(async (manager) => {
        trialRestored = false;
        const consumed = await this.emailService.consumeVerifiedOtp(email, otpCode, {
          manager,
        });
        if (!consumed) return 'not_verified' as const;
        const existing = await manager.findOne(User, { where: { email } });
        if (existing) return 'taken' as const;
        if (emailHash) {
          trialRestored = await this.applyDeletedAccountTrial(manager, emailHash, user);
        }
        return manager.save(User, user);
      });
    } catch (e: any) {
      // #170: 중복 키 변환(409)은 users 저장에만 적용한다. 세션 생성은 이 블록 밖이다.
      if (e?.code === 'ER_DUP_ENTRY' || e?.errno === 1062) {
        throw this.emailTaken(email, 'duplicate_key');
      }
      throw e;
    }
    if (outcome === 'not_verified') {
      throw this.emailNotVerified(path, 'no_verified_otp');
    }
    if (outcome === 'taken') {
      throw this.emailTaken(email, 'precheck');
    }
    const saved = outcome;
    // 트랜잭션 콜백 안에서 대입돼 TS 흐름 분석이 false로 좁히므로 명시적으로 타입을 되돌린다.
    if (trialRestored as boolean) {
      // 이메일·해시·체험 값은 남기지 않는다 (#209)
      this.logger.log('signup trial_restored=true');
    }

    try {
      const result = await this.issueToken(saved, opts);
      // 이메일 원문은 남기지 않는다(#170 S4). strict 전환 판단용 관측 로그 (#171 S7).
      this.logger.log(`signup ok signup_otp_path=${path}`);
      return result;
    } catch (e) {
      // 토큰·세션 발급이 실패하면 방금 만든 계정을 되돌린다.
      // 사용자는 오류를 보고 다시 시도하는데, 계정이 남아 있으면 그 재시도가 409가 된다.
      // (OTP는 이미 커밋돼 소비됐으므로 재시도는 인증부터 다시 해야 한다 — 알려진 한계, #171)
      await this.userRepository.delete({ id: saved.id }).catch((err) => {
        this.logger.error(
          `signup rollback failed user=${saved.id}: ${(err as Error)?.message}`,
        );
      });
      // #209: 탈퇴 계정 체험 기록은 가입 때 지우지 않으므로 여기서 되살릴 것이 없다.
      throw e;
    }
  }

  /**
   * #209 재가입 대조(F4). 같은 해시의 탈퇴 기록이 보관 기간 안이면 새 계정에 체험 시작·만료 시각을 그대로 복사한다.
   * 기록 행은 지우지 않는다(가입 직후 토큰 발급 실패로 계정이 롤백돼도 기록이 남게). 행 잠금도 걸지 않는다
   * (#208 QA: 없는 키에 FOR UPDATE를 걸면 gap lock 교착 가능). 복원했으면 true.
   */
  private async applyDeletedAccountTrial(
    manager: EntityManager,
    emailHash: string,
    user: User,
    now: Date = new Date(),
  ): Promise<boolean> {
    const row = await manager.findOne(DeletedAccountTrial, {
      where: { email_hash: emailHash },
    });
    if (!row) return false;
    const deletedAt = new Date(row.deleted_at).getTime();
    // 보관 기간이 지났지만 아직 파기 작업이 돌기 전인 행은 없는 것으로 본다.
    if (deletedAt < now.getTime() - DELETED_ACCOUNT_TRIAL_RETENTION_MS) return false;
    user.club_trial_started_at = new Date(row.trial_started_at);
    user.club_trial_expires_at = new Date(row.trial_expires_at);
    return true;
  }

  /** 가입 400 EMAIL_NOT_VERIFIED. 원인과 관계없이 같은 응답을 준다. 로그에는 이메일을 남기지 않는다. (#171) */
  private emailNotVerified(path: SignupOtpPath, reason: 'strict_no_code' | 'no_verified_otp') {
    this.logger.warn(`signup rejected ${EMAIL_NOT_VERIFIED} (${reason}) signup_otp_path=${path}`);
    return new BadRequestException({
      statusCode: 400,
      code: EMAIL_NOT_VERIFIED,
      message: '이메일 인증이 만료되었거나 완료되지 않았습니다. 인증을 다시 진행해 주세요.',
    });
  }

  /** 가입 409 응답. 앱은 `code`로 분기한다. 로그에는 이메일을 가려서 남긴다. (#170) */
  private emailTaken(email: string, reason: 'precheck' | 'duplicate_key') {
    this.logger.warn(`signup conflict (${reason}) email=${maskEmail(email)}`);
    return new ConflictException({
      statusCode: 409,
      code: EMAIL_ALREADY_REGISTERED,
      message: '이미 가입된 이메일입니다.',
    });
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
    email = normalizeEmail(email);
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
    const expires = new Date(now.getTime() + CLUB_TRIAL_DURATION_MS);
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
   *   - OTP는 EmailService.consumeVerifiedOtp가 1회성으로 소비 (재사용 방지)
   *   - #171: verify-otp를 통과한(is_verified) 기록만, 생성 30분 이내만 소비한다.
   *     verify를 건너뛰고 reset으로 코드를 추측하는 경로를 막는다(오답 제한은 verify-otp에 있음).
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
    email = normalizeEmail(email);

    const consumed = await this.emailService.consumeVerifiedOtp(email, String(code).trim());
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
   * #209 보관 예외: 클럽 체험을 시작한 일반 계정은 재가입 체험 중복 방지를 위해
   * 이메일 HMAC 해시·체험 시작/만료 시각·탈퇴 시각만 `deleted_account_trials`에 12개월 보관한다
   * (같은 트랜잭션, 실패 시 전체 롤백).
   * 키(DELETED_ACCOUNT_HASH_KEY)가 없거나 보관 테이블이 없으면(마이그레이션 미반영) 보관하지 않고 탈퇴만 진행한다.
   *
   * @throws NotFoundException 대상 사용자가 존재하지 않을 때
   */
  async deleteMe(userId: string): Promise<void> {
    const trialKey = resolveDeletedAccountTrialKey();
    await this.dataSource.transaction(async (manager) => {
      const user = await manager.findOne(User, {
        where: { id: userId },
        select: {
          id: true,
          email: true,
          club_trial_started_at: true,
          club_trial_expires_at: true,
        },
      });
      if (!user) {
        throw new NotFoundException('사용자를 찾을 수 없습니다.');
      }

      // #209 F3: users 삭제보다 먼저 저장한다. 실패하면 탈퇴 전체가 롤백된다.
      // email_hash 기준 upsert(INSERT … ON DUPLICATE KEY UPDATE) — 이미 있으면 새 값으로 덮고 deleted_at을 갱신.
      // 재가입 때 값을 그대로 이어받으므로 덮어써도 체험이 길어지지 않는다.
      if (
        trialKey &&
        user.email &&
        user.club_trial_started_at &&
        !isPlatformAdmin(user.id)
      ) {
        const startedAt = new Date(user.club_trial_started_at);
        const expires = user.club_trial_expires_at
          ? new Date(user.club_trial_expires_at)
          : new Date(startedAt.getTime() + CLUB_TRIAL_DURATION_MS);
        await manager.upsert(
          DeletedAccountTrial,
          {
            email_hash: hashEmailForTrial(user.email, trialKey),
            trial_started_at: startedAt,
            trial_expires_at: expires,
            deleted_at: new Date(),
          },
          ['email_hash'],
        );
        this.logger.log('deleted_account_trial stored');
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
