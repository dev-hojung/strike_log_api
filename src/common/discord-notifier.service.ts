import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { runtimeEnvLabel } from './runtime-env';

export interface DiscordNotifyOptions {
  source: 'http' | 'cron' | string;
  title: string;
  message: string;
  stack?: string;
  statusCode?: number;
  requestPath?: string;
  extra?: unknown;
  /** 같은 fingerprint 재전송을 막는 간격(ms). 생략하면 60초 (#247: OTP 발송 실패는 10분). */
  dedupWindowMs?: number;
}

export interface DiscordInquiryOptions {
  title: string;
  message: string;
  fields?: { name: string; value: string; inline?: boolean }[];
}

interface DiscordEmbed {
  title: string;
  description: string;
  color: number;
  fields: { name: string; value: string; inline: boolean }[];
  timestamp: string;
}

/** 자동 생성된 클럽 알림 내용 (#206). 생성자 개인정보는 넣지 않는다. */
export interface ClubCreatedNotice {
  groupId: number;
  name: string;
  description?: string | null;
  activityRegion?: string | null;
  createdAt: Date;
}

export interface ClubCreationReminderItem {
  id: number;
  name: string;
  createdAt: Date;
}

interface ChannelConfig {
  url: string;
  mention: string;
}

/** 멘션 문자열(`<@123> <@&456>`)에서 허용할 user/role ID만 뽑아낸다. */
export function parseMentionIds(mention: string): {
  users: string[];
  roles: string[];
} {
  const users: string[] = [];
  const roles: string[] = [];
  for (const m of mention.matchAll(/<@(&?)!?(\d+)>/g)) {
    (m[1] === '&' ? roles : users).push(m[2]);
  }
  return { users, roles };
}

/** 멘션 무력화용 zero-width space (U+200B). 눈에 안 보이는 리터럴 대신 코드로 명시. */
export const ZERO_WIDTH_SPACE = String.fromCharCode(0x200b);

/**
 * 사용자 입력을 Discord 메시지에 안전하게 넣기 위해 정제한다.
 * - `@everyone`/`@here`/`<@…>` 등 멘션 무력화 (`@` 뒤 zero-width space)
 * - 마크다운 특수문자 이스케이프
 * - 줄바꿈 → 공백, 최대 길이 제한
 */
export function sanitizeDiscordText(
  input: string | null | undefined,
  maxLen: number,
): string {
  const raw = (input ?? '').replace(/[\r\n]+/g, ' ').trim();
  if (!raw) return '-';
  const truncated =
    raw.length > maxLen ? raw.slice(0, maxLen) + '…' : raw;
  return truncated
    .replace(/([\\`*_~|>[\]()#:-])/g, '\\$1')
    .replace(/@/g, '@' + ZERO_WIDTH_SPACE);
}

/** "N분 전 / N시간 전 / N일 전" (관리자용 경과 시간 표기) */
export function formatElapsedKo(from: Date, now: Date = new Date()): string {
  const diffMin = Math.max(0, Math.floor((now.getTime() - from.getTime()) / 60_000));
  if (diffMin < 60) return `${diffMin}분 전`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}시간 전`;
  return `${Math.floor(diffHour / 24)}일 전`;
}

/**
 * Discord 채널 알림 서비스.
 *
 * 세 종류의 채널을 분리해서 운용한다:
 * - 에러: DISCORD_ERROR_WEBHOOK_URL (+ 선택 DISCORD_ALERT_MENTION)
 * - 문의: DISCORD_INQUIRY_WEBHOOK_URL (+ 선택 DISCORD_INQUIRY_MENTION)
 * - 클럽: DISCORD_CLUB_REQUEST_WEBHOOK_URL (+ 선택 DISCORD_CLUB_REQUEST_MENTION)
 *   미설정 시 문의 채널(URL·멘션)로 대체 발송. 둘 다 없으면 비활성화.
 *   새 클럽 생성 알림(#206, 멘션 없음)과 승인제 시절 남은 PENDING 신청 재알림(멘션)에 쓴다.
 *
 * URL 미설정 시 해당 채널만 disabled. 다른 채널엔 영향 없음.
 */
@Injectable()
export class DiscordNotifierService implements OnModuleInit {
  private readonly logger = new Logger(DiscordNotifierService.name);
  private readonly errorChannel: ChannelConfig;
  private readonly inquiryChannel: ChannelConfig;
  private readonly clubRequestChannel: ChannelConfig;
  private readonly lastSent = new Map<string, number>();
  /** 이미 Discord로 보낸 생성 클럽 ID (같은 클럽 중복 발송 방지, #206) */
  private readonly sentClubCreatedIds = new Set<number>();
  /** 발송 중인 webhook 요청 (flush용, #564) */
  private readonly inFlight = new Set<Promise<boolean>>();

  private static readonly CLUB_DESC_MAX_LEN = 200;
  private static readonly CLUB_NAME_MAX_LEN = 100;
  private static readonly REMINDER_LIST_MAX = 10;
  private static readonly ADMIN_PATH =
    '앱 > 프로필 > 관리자 도구 > 클럽 생성 신청 관리';

  private static readonly DEDUP_WINDOW_MS = 60_000;
  private static readonly MAX_DESCRIPTION_LEN = 1500;

  // embed colors
  private static readonly COLOR_RED = 0xe53935;
  private static readonly COLOR_ORANGE = 0xfb8c00;
  private static readonly COLOR_GREY = 0x9e9e9e;
  private static readonly COLOR_GREEN = 0x4caf50;
  private static readonly COLOR_BLUE = 0x1e88e5;

  constructor() {
    this.errorChannel = {
      url: (process.env.DISCORD_ERROR_WEBHOOK_URL ?? '').trim(),
      mention: (process.env.DISCORD_ALERT_MENTION ?? '').trim(),
    };
    this.inquiryChannel = {
      url: (process.env.DISCORD_INQUIRY_WEBHOOK_URL ?? '').trim(),
      mention: (process.env.DISCORD_INQUIRY_MENTION ?? '').trim(),
    };

    if (!this.errorChannel.url) {
      this.logger.warn(
        'DISCORD_ERROR_WEBHOOK_URL 미설정 — 에러 알림 비활성화 (로컬 dev 모드)',
      );
    }
    if (!this.inquiryChannel.url) {
      this.logger.warn(
        'DISCORD_INQUIRY_WEBHOOK_URL 미설정 — 문의 알림 비활성화',
      );
    }

    const clubUrl = (process.env.DISCORD_CLUB_REQUEST_WEBHOOK_URL ?? '').trim();
    const clubMention = (process.env.DISCORD_CLUB_REQUEST_MENTION ?? '').trim();
    this.clubRequestChannel = clubUrl
      ? { url: clubUrl, mention: clubMention }
      : {
          url: this.inquiryChannel.url,
          mention: clubMention || this.inquiryChannel.mention,
        };
    if (!this.clubRequestChannel.url) {
      this.logger.warn(
        'DISCORD_CLUB_REQUEST_WEBHOOK_URL·DISCORD_INQUIRY_WEBHOOK_URL 미설정 — 클럽 생성 신청 Discord 알림 비활성화',
      );
    } else if (!clubUrl) {
      this.logger.log(
        'DISCORD_CLUB_REQUEST_WEBHOOK_URL 미설정 — 클럽 생성 신청 알림을 문의 채널로 보냄',
      );
    }
  }

  /** 클럽 생성 신청 Discord 채널 활성 여부 */
  get clubRequestEnabled(): boolean {
    return !!this.clubRequestChannel.url;
  }

  /**
   * 새 클럽이 자동 생성됐음을 Discord로 알린다 (#206, 알림 전용).
   * - 처리 경로·승인 안내·멘션 없음 (`allowed_mentions.parse=[]`)
   * - 같은 클럽 ID는 프로세스 내 1회만 발송
   * - 생성자 이메일·UUID·닉네임은 넣지 않는다 (개인정보 최소화)
   * - 실패해도 throw 하지 않는다
   */
  async notifyClubCreated(club: ClubCreatedNotice): Promise<void> {
    if (!this.clubRequestChannel.url) return;
    if (this.sentClubCreatedIds.has(club.groupId)) return;
    if (this.sentClubCreatedIds.size >= 1000) this.sentClubCreatedIds.clear();
    this.sentClubCreatedIds.add(club.groupId);

    const embed: DiscordEmbed = {
      title: `🎳 새 클럽 생성됨 #${club.groupId}`,
      description: '자동 생성 · 별도 조치 필요 없음',
      color: DiscordNotifierService.COLOR_GREEN,
      fields: [
        {
          name: '클럽 이름',
          value: sanitizeDiscordText(club.name, DiscordNotifierService.CLUB_NAME_MAX_LEN),
          inline: true,
        },
        {
          name: '활동 지역',
          value: sanitizeDiscordText(club.activityRegion, 100),
          inline: true,
        },
        {
          name: '소개',
          value: sanitizeDiscordText(
            club.description,
            DiscordNotifierService.CLUB_DESC_MAX_LEN,
          ),
          inline: false,
        },
        { name: '생성 시각', value: club.createdAt.toISOString(), inline: false },
      ],
      timestamp: new Date().toISOString(),
    };
    await this.sendEmbed(this.clubRequestChannel, embed, {
      withMention: false,
      restrictMentions: true,
    });
  }

  /**
   * 24시간 넘게 처리되지 않은 클럽 생성 신청 요약 1건을 Discord로 보낸다.
   * 목록은 최대 10건, 넘으면 "외 N건".
   * 반환값: 실제로 Discord가 2xx로 받았으면 true, 비활성화·0건·실패면 false (throw 없음).
   */
  async notifyClubCreationReminder(
    items: ClubCreationReminderItem[],
    now: Date = new Date(),
  ): Promise<boolean> {
    if (!this.clubRequestChannel.url || items.length === 0) return false;

    const max = DiscordNotifierService.REMINDER_LIST_MAX;
    const lines = items
      .slice(0, max)
      .map(
        (it) =>
          `#${it.id} ${sanitizeDiscordText(it.name, DiscordNotifierService.CLUB_NAME_MAX_LEN)} · ${formatElapsedKo(it.createdAt, now)}`,
      );
    if (items.length > max) lines.push(`외 ${items.length - max}건`);

    const embed: DiscordEmbed = {
      title: `⏰ 미처리 클럽 생성 신청 ${items.length}건 (24시간 경과)`,
      description: `${lines.join('\n')}\n\n처리: ${DiscordNotifierService.ADMIN_PATH}`,
      color: DiscordNotifierService.COLOR_ORANGE,
      fields: [],
      timestamp: now.toISOString(),
    };
    return this.sendEmbed(this.clubRequestChannel, embed, {
      withMention: true,
      restrictMentions: true,
    });
  }

  /**
   * Discord embed으로 에러를 알린다 (에러 채널).
   * - de-dup: 동일 fingerprint는 dedupWindowMs(기본 60초) 내 1회만 전송
   * - fire-and-forget: 호출자는 await 없이 void로 호출할 것
   * - 알림 자체 실패는 warn 로그로 흘려보냄 (throw 금지)
   */
  async notifyError(opts: DiscordNotifyOptions): Promise<void> {
    if (!this.errorChannel.url) return;

    const { source, title, message, stack, statusCode, requestPath, extra, dedupWindowMs } = opts;

    // de-dup fingerprint
    const firstStackLine = stack ? stack.split('\n')[1]?.trim() ?? '' : '';
    const fingerprint = `${title}::${firstStackLine || message.slice(0, 100)}`;
    const now = Date.now();
    const last = this.lastSent.get(fingerprint) ?? 0;
    const window = dedupWindowMs ?? DiscordNotifierService.DEDUP_WINDOW_MS;
    if (now - last < window) return;
    this.lastSent.set(fingerprint, now);

    // embed color
    let color = DiscordNotifierService.COLOR_GREY;
    if (source === 'http' && statusCode !== undefined && statusCode >= 500) {
      color = DiscordNotifierService.COLOR_RED;
    } else if (source === 'cron') {
      color = DiscordNotifierService.COLOR_ORANGE;
    }

    // description: message + stack 코드블록
    let description = message;
    if (stack) {
      const codeBlock = `\`\`\`\n${stack}\n\`\`\``;
      const full = `${message}\n${codeBlock}`;
      description =
        full.length > DiscordNotifierService.MAX_DESCRIPTION_LEN
          ? full.slice(0, DiscordNotifierService.MAX_DESCRIPTION_LEN) + '…'
          : full;
    }

    // optional fields
    const fields: { name: string; value: string; inline: boolean }[] = [];
    if (source) fields.push({ name: 'source', value: source, inline: true });
    if (statusCode !== undefined)
      fields.push({ name: 'statusCode', value: String(statusCode), inline: true });
    if (requestPath)
      fields.push({ name: 'requestPath', value: requestPath, inline: true });
    if (extra !== undefined)
      fields.push({
        name: 'extra',
        value: `\`\`\`json\n${JSON.stringify(extra, null, 2).slice(0, 500)}\n\`\`\``,
        inline: false,
      });

    const embed: DiscordEmbed = {
      title,
      description,
      color,
      fields,
      timestamp: new Date().toISOString(),
    };
    await this.sendEmbed(this.errorChannel, embed, { withMention: true });
  }

  /**
   * 사용자가 인앱 폼으로 보낸 문의를 문의 채널에 알린다.
   */
  async notifyInquiry(opts: DiscordInquiryOptions): Promise<void> {
    if (!this.inquiryChannel.url) return;

    const description =
      opts.message.length > DiscordNotifierService.MAX_DESCRIPTION_LEN
        ? opts.message.slice(0, DiscordNotifierService.MAX_DESCRIPTION_LEN) + '…'
        : opts.message;

    const embed: DiscordEmbed = {
      title: opts.title,
      description,
      color: DiscordNotifierService.COLOR_BLUE,
      fields: (opts.fields ?? []).map((f) => ({
        name: f.name,
        value: f.value,
        inline: f.inline ?? true,
      })),
      timestamp: new Date().toISOString(),
    };
    await this.sendEmbed(this.inquiryChannel, embed, { withMention: true });
  }

  /**
   * 서버 부팅 시 헬스 체크용 알림 1회 발송 (에러 채널).
   * DISCORD_NOTIFY_STARTUP=on 일 때만 보낸다 (매 재배포마다 보내면 노이즈가 커서 기본 OFF).
   */
  onModuleInit(): void {
    if (!this.errorChannel.url) return;
    if (process.env.DISCORD_NOTIFY_STARTUP !== 'on') return;
    // 실제 동작 모드. 미설정이면 'production (NODE_ENV unset)' (#246).
    const env = runtimeEnvLabel();
    const embed: DiscordEmbed = {
      title: `🟢 Strike Log API 시작됨`,
      description: `환경: \`${env}\`\nDiscord webhook 연동 정상.`,
      color: DiscordNotifierService.COLOR_GREEN,
      fields: [],
      timestamp: new Date().toISOString(),
    };
    void this.sendEmbed(this.errorChannel, embed, { withMention: false });
  }

  /**
   * 공통 webhook 발송 헬퍼. 멘션 포함 여부는 호출자가 결정.
   * 호출 실패는 warn으로 흘려보내고 throw 금지(재귀 방지).
   * 반환값: 2xx 응답이면 true, 그 외(응답 오류·네트워크 실패)는 false.
   */
  private sendEmbed(
    channel: ChannelConfig,
    embed: DiscordEmbed,
    opts: { withMention: boolean; restrictMentions?: boolean },
  ): Promise<boolean> {
    // 발송 중인 요청을 추적해 flush()가 기다릴 수 있게 한다 (#564, 러너 종료 전 유실 방지).
    const p = this.postEmbed(channel, embed, opts);
    this.inFlight.add(p);
    void p.finally(() => this.inFlight.delete(p));
    return p;
  }

  /**
   * 발송 중인 webhook 요청이 끝날 때까지 기다린다 (#564).
   * 여러 서비스가 `void notifyError(...)`로 보내므로, 작업 후 바로 process.exit 하는
   * Cron 러너는 종료 전에 이걸 불러야 알림이 유실되지 않는다. 최대 timeoutMs까지만 기다린다.
   */
  async flush(timeoutMs = 10_000): Promise<void> {
    if (this.inFlight.size === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    try {
      await Promise.race([Promise.allSettled([...this.inFlight]).then(() => undefined), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async postEmbed(
    channel: ChannelConfig,
    embed: DiscordEmbed,
    opts: { withMention: boolean; restrictMentions?: boolean },
  ): Promise<boolean> {
    const payload: Record<string, unknown> = { embeds: [embed] };
    if (opts.restrictMentions) {
      // 사용자 입력이 섞이는 채널: 설정된 멘션 ID만 허용, @everyone/@here 차단
      const ids = opts.withMention && channel.mention
        ? parseMentionIds(channel.mention)
        : { users: [], roles: [] };
      if (opts.withMention && channel.mention) payload.content = channel.mention;
      payload.allowed_mentions = { parse: [], users: ids.users, roles: ids.roles };
    } else if (opts.withMention && channel.mention) {
      payload.content = channel.mention;
      payload.allowed_mentions = { parse: ['users', 'roles', 'everyone'] };
    }
    try {
      const res = await fetch(channel.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        this.logger.warn(
          `Discord webhook 응답 오류: ${res.status} ${res.statusText}`,
        );
        return false;
      }
      return true;
    } catch (err) {
      this.logger.warn(
        `Discord webhook 전송 실패 (무시): ${(err as Error).message}`,
      );
      return false;
    }
  }
}
