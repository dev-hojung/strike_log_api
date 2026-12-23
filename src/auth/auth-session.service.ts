import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, MoreThan, Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import { AuthSession } from './entities/auth-session.entity';
import { User } from '../users/entities/user.entity';
import {
  generateRefreshToken,
  parseDurationSec,
  parsePositiveInt,
  sha256Hex,
  shortId,
} from './auth-tokens';
import type { JwtPayload } from './jwt.strategy';

/** /auth/refresh · /auth/upgrade · v2 로그인 응답 */
export interface TokenPair {
  access_token: string;
  access_token_expires_in: number;
  refresh_token: string;
}

export type RevokeReason =
  | 'logout'
  | 'reuse_detected'
  | 'password_changed'
  | 'password_reset'
  | 'limit_exceeded'
  | 'user_missing';

const DAY_MS = 24 * 60 * 60 * 1000;
/** 회전 경합 시 재시도 횟수 상한 (무한 루프 방지) */
const MAX_ROTATE_ATTEMPTS = 3;

/**
 * refresh 토큰 세션 관리 (#124).
 *
 * - access(v2)는 지금처럼 stateless JWT로 검증한다. DB는 refresh/upgrade/logout 때만 본다.
 * - refresh는 매번 회전한다. 직전 토큰은 재시도 창(기본 60초) 안이면 재발급, 밖이면
 *   재사용 공격으로 보고 세션을 폐기한다.
 * - 회전은 `current_token_hash` 조건부 UPDATE로 원자 처리한다(동시 요청 이중 회전 방지).
 * - 로그에는 토큰 원문·해시를 남기지 않는다. sid 앞 8자와 user id, 결과만 남긴다.
 */
@Injectable()
export class AuthSessionService {
  private readonly logger = new Logger('AuthSession');

  constructor(
    @InjectRepository(AuthSession)
    private readonly sessions: Repository<AuthSession>,
    @InjectRepository(User)
    private readonly users: Repository<User>,
    private readonly jwtService: JwtService,
    private readonly config: ConfigService,
  ) {}

  // ─── 설정값 (모두 기본값이 있어 환경변수 없이 동작) ───────────────────
  get accessTtlSec(): number {
    return parseDurationSec(this.config.get<string>('JWT_ACCESS_EXPIRES_IN_V2'), 3600);
  }
  private get idleMs(): number {
    return parsePositiveInt(this.config.get('REFRESH_IDLE_DAYS'), 60) * DAY_MS;
  }
  private get absoluteMs(): number {
    return parsePositiveInt(this.config.get('REFRESH_ABSOLUTE_DAYS'), 365) * DAY_MS;
  }
  private get reuseIntervalMs(): number {
    return parsePositiveInt(this.config.get('REFRESH_REUSE_INTERVAL_SEC'), 60) * 1000;
  }
  private get maxSessions(): number {
    return parsePositiveInt(this.config.get('AUTH_MAX_SESSIONS_PER_USER'), 10);
  }

  /** 테스트에서 시간 조작용으로 덮어쓴다. */
  protected now(): Date {
    return new Date();
  }

  // ─── 발급 ────────────────────────────────────────────────────────
  /**
   * 로그인·가입(v2) 시 새 세션을 만들고 토큰 쌍을 발급한다.
   * [legacyTokenHash]가 있으면 레거시 교환 1회 제한용으로 기록한다.
   */
  async createSession(
    user: Pick<User, 'id' | 'email'>,
    opts: { platform?: string | null; legacyTokenHash?: string | null } = {},
  ): Promise<TokenPair> {
    const now = this.now();
    const refresh = generateRefreshToken();
    const absolute = new Date(now.getTime() + this.absoluteMs);
    const session: AuthSession = {
      id: randomUUID(),
      user_id: user.id,
      current_token_hash: sha256Hex(refresh),
      previous_token_hash: null,
      rotated_at: null,
      platform: opts.platform ?? null,
      legacy_token_hash: opts.legacyTokenHash ?? null,
      created_at: now,
      last_used_at: now,
      idle_expires_at: this.minDate(new Date(now.getTime() + this.idleMs), absolute),
      absolute_expires_at: absolute,
      revoked_at: null,
      revoke_reason: null,
    };
    try {
      await this.sessions.insert(session);
    } catch (e: any) {
      if (opts.legacyTokenHash && (e?.code === 'ER_DUP_ENTRY' || e?.errno === 1062)) {
        throw this.legacyConflict();
      }
      throw e;
    }
    await this.enforceSessionLimit(user.id, now);
    this.logger.log(`session created sid=${shortId(session.id)} user=${user.id}`);
    return this.buildPair(user, session.id, refresh);
  }

  /**
   * 레거시(ver 없는 7일) 토큰을 1회만 세션으로 교환한다.
   * @param rawLegacyToken Authorization 헤더의 원문 (해시만 저장)
   */
  async upgradeLegacy(
    user: { id: string; email: string; sid?: string },
    rawLegacyToken: string | null,
    opts: { authV2: boolean; platform?: string | null },
  ): Promise<TokenPair> {
    if (!opts.authV2 || user.sid || !rawLegacyToken) {
      throw new BadRequestException({
        statusCode: 400,
        message: '레거시 토큰만 교환할 수 있습니다.',
        code: 'upgrade_not_allowed',
      });
    }
    const legacyHash = sha256Hex(rawLegacyToken);
    const existing = await this.sessions.findOne({ where: { legacy_token_hash: legacyHash } });
    if (existing) {
      this.logger.warn(`legacy upgrade conflict user=${user.id}`);
      throw this.legacyConflict();
    }
    const dbUser = await this.users.findOne({ where: { id: user.id } });
    if (!dbUser) throw this.refreshInvalid();
    const pair = await this.createSession(
      { id: dbUser.id, email: dbUser.email },
      { platform: opts.platform, legacyTokenHash: legacyHash },
    );
    this.logger.log(`legacy upgraded user=${user.id}`);
    return pair;
  }

  // ─── 회전 ────────────────────────────────────────────────────────
  async refresh(rawRefresh: unknown): Promise<TokenPair> {
    if (typeof rawRefresh !== 'string' || rawRefresh.length < 16 || rawRefresh.length > 512) {
      throw this.refreshInvalid();
    }
    const hash = sha256Hex(rawRefresh);

    for (let attempt = 0; attempt < MAX_ROTATE_ATTEMPTS; attempt++) {
      const now = this.now();
      const session = await this.sessions.findOne({
        where: [{ current_token_hash: hash }, { previous_token_hash: hash }],
      });
      if (!session) {
        this.logger.log('refresh rejected result=unknown');
        throw this.refreshInvalid();
      }
      const sid = shortId(session.id);
      if (session.revoked_at) {
        this.logger.log(`refresh rejected sid=${sid} result=revoked`);
        throw this.refreshInvalid();
      }
      if (session.idle_expires_at <= now || session.absolute_expires_at <= now) {
        this.logger.log(`refresh rejected sid=${sid} result=expired`);
        throw this.refreshInvalid();
      }

      const isCurrent = session.current_token_hash === hash;
      if (!isCurrent) {
        // 직전 토큰: 재시도 창 안이면 재발급, 밖이면 재사용 공격.
        const rotatedAt = session.rotated_at?.getTime() ?? 0;
        if (now.getTime() - rotatedAt > this.reuseIntervalMs) {
          await this.revokeById(session.id, 'reuse_detected', now);
          this.logger.warn(`refresh rejected sid=${sid} user=${session.user_id} result=reuse_detected`);
          throw this.refreshInvalid();
        }
      }

      const user = await this.users.findOne({ where: { id: session.user_id } });
      if (!user) {
        await this.revokeById(session.id, 'user_missing', now);
        this.logger.log(`refresh rejected sid=${sid} result=user_missing`);
        throw this.refreshInvalid();
      }

      const next = generateRefreshToken();
      const nextHash = sha256Hex(next);
      const idle = this.minDate(new Date(now.getTime() + this.idleMs), session.absolute_expires_at);

      // 조건부 UPDATE: 읽은 시점의 current 해시가 그대로일 때만 바꾼다.
      const result = await this.sessions.update(
        {
          id: session.id,
          current_token_hash: session.current_token_hash,
          revoked_at: IsNull(),
        },
        isCurrent
          ? {
              previous_token_hash: hash,
              current_token_hash: nextHash,
              rotated_at: now,
              last_used_at: now,
              idle_expires_at: idle,
            }
          : {
              // 재시도 창: previous(=보낸 토큰)·rotated_at은 유지하고 current만 다시 발급.
              current_token_hash: nextHash,
              last_used_at: now,
              idle_expires_at: idle,
            },
      );
      if (result.affected === 1) {
        this.logger.log(
          `refresh ok sid=${sid} user=${user.id} result=${isCurrent ? 'rotated' : 'retry_window'}`,
        );
        return this.buildPair(user, session.id, next);
      }
      // 다른 요청이 먼저 회전했다 → 다시 읽어서 재시도 창 경로로 처리한다.
      this.logger.log(`refresh race sid=${sid} attempt=${attempt + 1}`);
    }
    throw this.refreshInvalid();
  }

  // ─── 폐기 ────────────────────────────────────────────────────────
  /** 멱등. 모르는 토큰이어도 조용히 끝낸다(정보 노출 방지). */
  async logout(rawRefresh: unknown): Promise<void> {
    if (typeof rawRefresh !== 'string' || rawRefresh.length < 16 || rawRefresh.length > 512) {
      return;
    }
    const hash = sha256Hex(rawRefresh);
    const session = await this.sessions.findOne({
      where: [{ current_token_hash: hash }, { previous_token_hash: hash }],
    });
    if (!session || session.revoked_at) return;
    await this.revokeById(session.id, 'logout', this.now());
    this.logger.log(`logout sid=${shortId(session.id)} user=${session.user_id}`);
  }

  /** 사용자의 활성 세션을 모두 폐기. [exceptSid]는 남긴다(비밀번호 변경 시 현재 기기). */
  async revokeAllForUser(
    userId: string,
    reason: RevokeReason,
    exceptSid?: string,
  ): Promise<number> {
    const now = this.now();
    const active = await this.sessions.find({
      where: { user_id: userId, revoked_at: IsNull() },
    });
    let count = 0;
    for (const s of active) {
      if (exceptSid && s.id === exceptSid) continue;
      await this.revokeById(s.id, reason, now);
      count++;
    }
    if (count > 0) this.logger.log(`revoked user=${userId} count=${count} reason=${reason}`);
    return count;
  }

  /** 상한 초과 시 last_used_at이 가장 오래된 세션부터 폐기. */
  private async enforceSessionLimit(userId: string, now: Date): Promise<void> {
    const active = await this.sessions.find({
      where: {
        user_id: userId,
        revoked_at: IsNull(),
        idle_expires_at: MoreThan(now),
      },
      order: { last_used_at: 'ASC' },
    });
    const live = active.filter((s) => s.absolute_expires_at > now);
    const excess = live.length - this.maxSessions;
    for (let i = 0; i < excess; i++) {
      await this.revokeById(live[i].id, 'limit_exceeded', now);
      this.logger.log(`session limit sid=${shortId(live[i].id)} user=${userId}`);
    }
  }

  private async revokeById(id: string, reason: RevokeReason, now: Date): Promise<void> {
    await this.sessions.update(
      { id, revoked_at: IsNull() },
      { revoked_at: now, revoke_reason: reason },
    );
  }

  /** 매일 04:30 — 폐기·만료 후 30일 지난 행 삭제 (주기: scheduled-jobs/job-schedule.ts `auth-session-cleanup`, #564) */
  // opts.rethrow: 예약 실행기(ScheduledJobExecutor)가 실패를 알 수 있게 오류를 다시 던진다 (#564 QA).
  async cleanupExpired(opts: { rethrow?: boolean } = {}): Promise<void> {
    const cutoff = new Date(this.now().getTime() - 30 * DAY_MS);
    try {
      const res = await this.sessions
        .createQueryBuilder()
        .delete()
        .from(AuthSession)
        .where('revoked_at IS NOT NULL AND revoked_at < :cutoff', { cutoff })
        .orWhere('idle_expires_at < :cutoff', { cutoff })
        .orWhere('absolute_expires_at < :cutoff', { cutoff })
        .execute();
      if (res.affected) this.logger.log(`cleanup deleted=${res.affected}`);
    } catch (e) {
      this.logger.error(`cleanup failed: ${(e as Error).message}`);
      if (opts.rethrow) throw e;
    }
  }

  // ─── 내부 ────────────────────────────────────────────────────────
  private buildPair(user: Pick<User, 'id' | 'email'>, sid: string, refresh: string): TokenPair {
    const ttl = this.accessTtlSec;
    const payload: JwtPayload = { sub: user.id, email: user.email, ver: 2, sid };
    const access_token = this.jwtService.sign(payload, { expiresIn: ttl });
    return { access_token, access_token_expires_in: ttl, refresh_token: refresh };
  }

  private minDate(a: Date, b: Date): Date {
    return a.getTime() <= b.getTime() ? a : b;
  }

  private refreshInvalid(): UnauthorizedException {
    return new UnauthorizedException({
      statusCode: 401,
      message: '세션이 만료되었습니다. 다시 로그인해주세요.',
      code: 'refresh_invalid',
    });
  }

  private legacyConflict(): ConflictException {
    return new ConflictException({
      statusCode: 409,
      message: '이미 전환된 로그인입니다. 다시 로그인해주세요.',
      code: 'legacy_already_upgraded',
    });
  }
}
