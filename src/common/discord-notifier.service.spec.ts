import {
  DiscordNotifierService,
  formatElapsedKo,
  parseMentionIds,
  sanitizeDiscordText,
  ZERO_WIDTH_SPACE,
} from './discord-notifier.service';

const ENV_KEYS = [
  'DISCORD_ERROR_WEBHOOK_URL',
  'DISCORD_INQUIRY_WEBHOOK_URL',
  'DISCORD_INQUIRY_MENTION',
  'DISCORD_CLUB_REQUEST_WEBHOOK_URL',
  'DISCORD_CLUB_REQUEST_MENTION',
];

describe('DiscordNotifierService — 클럽 채널 (#123·#206)', () => {
  const saved: Record<string, string | undefined> = {};
  let fetchMock: jest.Mock;

  beforeEach(() => {
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 204, statusText: '' });
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  const club = {
    groupId: 7,
    name: '@everyone 테스트 *클럽*',
    description: 'a'.repeat(300),
    activityRegion: '서울 강남구',
    createdAt: new Date('2026-11-30T00:00:00Z'),
  };

  const lastPayload = () =>
    JSON.parse(fetchMock.mock.calls.at(-1)[1].body as string) as {
      content?: string;
      allowed_mentions?: { parse: string[]; users: string[]; roles: string[] };
      embeds: { title: string; description: string; fields: { name: string; value: string }[] }[];
    };

  it('전용 채널 URL이 있으면 그 URL로 보낸다', async () => {
    process.env.DISCORD_CLUB_REQUEST_WEBHOOK_URL = 'https://discord.test/club';
    process.env.DISCORD_INQUIRY_WEBHOOK_URL = 'https://discord.test/inquiry';
    const svc = new DiscordNotifierService();
    await svc.notifyClubCreated(club);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('https://discord.test/club');
  });

  it('AC-3: 전용 URL이 없으면 문의 채널로 대체 발송한다', async () => {
    process.env.DISCORD_INQUIRY_WEBHOOK_URL = 'https://discord.test/inquiry';
    const svc = new DiscordNotifierService();
    expect(svc.clubRequestEnabled).toBe(true);
    await svc.notifyClubCreated(club);
    expect(fetchMock.mock.calls[0][0]).toBe('https://discord.test/inquiry');
  });

  it('AC-3: 둘 다 없으면 비활성화되고 아무것도 보내지 않는다', async () => {
    const svc = new DiscordNotifierService();
    expect(svc.clubRequestEnabled).toBe(false);
    await svc.notifyClubCreated(club);
    await svc.notifyClubCreationReminder([{ id: 1, name: 'x', createdAt: new Date() }]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('#206: 생성 알림 embed — 제목·안내 문구, 처리 경로 없음, 멘션 설정돼 있어도 멘션하지 않음', async () => {
    process.env.DISCORD_CLUB_REQUEST_WEBHOOK_URL = 'https://discord.test/club';
    process.env.DISCORD_CLUB_REQUEST_MENTION = '<@123456>';
    const svc = new DiscordNotifierService();
    await svc.notifyClubCreated(club);

    const p = lastPayload();
    expect(p.content).toBeUndefined();
    expect(p.allowed_mentions).toEqual({ parse: [], users: [], roles: [] });
    expect(p.embeds[0].title).toBe('🎳 새 클럽 생성됨 #7');
    expect(p.embeds[0].description).toBe('자동 생성 · 별도 조치 필요 없음');
    expect(JSON.stringify(p)).not.toMatch(/처리:|관리자 도구|승인/);
  });

  it('#206·AC-12·13: 개인정보 없음, @everyone 무력화, 마크다운 이스케이프, 소개 200자 제한', async () => {
    process.env.DISCORD_CLUB_REQUEST_WEBHOOK_URL = 'https://discord.test/club';
    const svc = new DiscordNotifierService();
    await svc.notifyClubCreated(club);

    const p = lastPayload();
    const name = p.embeds[0].fields.find((f) => f.name === '클럽 이름')!.value;
    expect(name).not.toContain('@everyone');
    expect(name).toContain(`@${ZERO_WIDTH_SPACE}everyone`);
    expect(name).toContain('\\*클럽\\*');

    const desc = p.embeds[0].fields.find((f) => f.name === '소개')!.value;
    expect(desc.length).toBeLessThanOrEqual(201);

    const fieldNames = p.embeds[0].fields.map((f) => f.name);
    expect(fieldNames).toEqual(['클럽 이름', '활동 지역', '소개', '생성 시각']);
    const raw = JSON.stringify(p);
    expect(raw).not.toMatch(/email|이메일|닉네임|requester/i);
  });

  it('멘션 미설정이어도 allowed_mentions.parse=[] 로 전체 멘션을 막는다', async () => {
    process.env.DISCORD_CLUB_REQUEST_WEBHOOK_URL = 'https://discord.test/club';
    const svc = new DiscordNotifierService();
    await svc.notifyClubCreated(club);
    const p = lastPayload();
    expect(p.content).toBeUndefined();
    expect(p.allowed_mentions).toEqual({ parse: [], users: [], roles: [] });
  });

  it('같은 클럽 ID는 한 번만 보낸다', async () => {
    process.env.DISCORD_CLUB_REQUEST_WEBHOOK_URL = 'https://discord.test/club';
    const svc = new DiscordNotifierService();
    await svc.notifyClubCreated(club);
    await svc.notifyClubCreated(club);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('AC-4: webhook 404·네트워크 실패에도 throw 하지 않는다', async () => {
    process.env.DISCORD_CLUB_REQUEST_WEBHOOK_URL = 'https://discord.test/club';
    const svc = new DiscordNotifierService();
    fetchMock.mockResolvedValueOnce({ ok: false, status: 404, statusText: 'Not Found' });
    await expect(svc.notifyClubCreated(club)).resolves.toBeUndefined();
    fetchMock.mockRejectedValueOnce(new Error('ECONNRESET'));
    await expect(
      svc.notifyClubCreated({ ...club, groupId: 8 }),
    ).resolves.toBeUndefined();
  });

  it('AC-9: 재알림 요약은 최대 10건 + "외 N건"', async () => {
    process.env.DISCORD_CLUB_REQUEST_WEBHOOK_URL = 'https://discord.test/club';
    const svc = new DiscordNotifierService();
    const now = new Date('2026-11-30T12:00:00Z');
    const items = Array.from({ length: 12 }, (_, i) => ({
      id: i + 1,
      name: `club${i + 1}`,
      createdAt: new Date(now.getTime() - 2 * 24 * 3600_000),
    }));
    await svc.notifyClubCreationReminder(items, now);
    const e = lastPayload().embeds[0];
    expect(e.title).toContain('12건');
    expect(e.description).toContain('#10 club10');
    expect(e.description).not.toContain('#11 ');
    expect(e.description).toContain('외 2건');
    expect(e.description).toContain('2일 전');
  });

  it('재알림 대상이 0건이면 보내지 않는다', async () => {
    process.env.DISCORD_CLUB_REQUEST_WEBHOOK_URL = 'https://discord.test/club';
    const svc = new DiscordNotifierService();
    await expect(svc.notifyClubCreationReminder([])).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('재알림 전송 결과를 boolean으로 돌려준다 (2xx=true, 404·네트워크 실패·비활성=false)', async () => {
    const item = [{ id: 1, name: 'x', createdAt: new Date() }];
    expect(await new DiscordNotifierService().notifyClubCreationReminder(item)).toBe(false);

    process.env.DISCORD_CLUB_REQUEST_WEBHOOK_URL = 'https://discord.test/club';
    const svc = new DiscordNotifierService();
    expect(await svc.notifyClubCreationReminder(item)).toBe(true);
    fetchMock.mockResolvedValueOnce({ ok: false, status: 404, statusText: 'Not Found' });
    expect(await svc.notifyClubCreationReminder(item)).toBe(false);
    fetchMock.mockRejectedValueOnce(new Error('ECONNRESET'));
    expect(await svc.notifyClubCreationReminder(item)).toBe(false);
  });
});

describe('Discord 텍스트 유틸', () => {
  it('sanitizeDiscordText: 빈 값은 "-"', () => {
    expect(sanitizeDiscordText(null, 10)).toBe('-');
    expect(sanitizeDiscordText('   ', 10)).toBe('-');
  });

  it('sanitizeDiscordText: @here·<@id> 무력화, 백틱 이스케이프, 줄바꿈 제거', () => {
    const out = sanitizeDiscordText('hi @here <@123>\n`code`', 100);
    expect(out).not.toMatch(/@here|<@123>/);
    expect(out).toContain(`@${ZERO_WIDTH_SPACE}here`);
    expect(out).toContain('\\`code\\`');
    expect(out).not.toContain('\n');
  });

  it('parseMentionIds: user/role 구분', () => {
    expect(parseMentionIds('<@1> <@!2> <@&3>')).toEqual({ users: ['1', '2'], roles: ['3'] });
    expect(parseMentionIds('')).toEqual({ users: [], roles: [] });
  });

  it('formatElapsedKo', () => {
    const now = new Date('2026-11-30T12:00:00Z');
    expect(formatElapsedKo(new Date(now.getTime() - 5 * 60_000), now)).toBe('5분 전');
    expect(formatElapsedKo(new Date(now.getTime() - 3 * 3600_000), now)).toBe('3시간 전');
    expect(formatElapsedKo(new Date(now.getTime() - 26 * 3600_000), now)).toBe('1일 전');
  });
});

describe('DiscordNotifierService 부팅 알림 환경 표시 (#246 T7)', () => {
  const KEYS = ['NODE_ENV', 'DISCORD_ERROR_WEBHOOK_URL', 'DISCORD_NOTIFY_STARTUP'];
  const saved: Record<string, string | undefined> = {};
  let fetchMock: jest.Mock;

  beforeEach(() => {
    for (const k of KEYS) saved[k] = process.env[k];
    process.env.DISCORD_ERROR_WEBHOOK_URL = 'https://discord.test/error';
    process.env.DISCORD_NOTIFY_STARTUP = 'on';
    fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 204, statusText: '' });
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  const startupDescription = async () => {
    new DiscordNotifierService().onModuleInit();
    await new Promise((r) => setImmediate(r));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string) as {
      embeds: { description: string }[];
    };
    return body.embeds[0].description;
  };

  it('NODE_ENV 미설정이면 "production (NODE_ENV unset)"으로 표시한다 (development 아님)', async () => {
    delete process.env.NODE_ENV;
    const desc = await startupDescription();
    expect(desc).toContain('환경: `production (NODE_ENV unset)`');
    expect(desc).not.toContain('development');
  });

  it('NODE_ENV=production이면 "production"으로 표시한다', async () => {
    process.env.NODE_ENV = 'production';
    expect(await startupDescription()).toContain('환경: `production`');
  });
});

describe('DiscordNotifierService.flush (#564)', () => {
  const saved = process.env.DISCORD_ERROR_WEBHOOK_URL;
  afterEach(() => {
    if (saved === undefined) delete process.env.DISCORD_ERROR_WEBHOOK_URL;
    else process.env.DISCORD_ERROR_WEBHOOK_URL = saved;
  });

  it('void로 보낸 알림이 끝날 때까지 기다린다 (러너 종료 전 유실 방지)', async () => {
    process.env.DISCORD_ERROR_WEBHOOK_URL = 'https://discord.test/err';
    let resolveFetch!: (v: unknown) => void;
    global.fetch = jest.fn(() => new Promise((r) => (resolveFetch = r))) as unknown as typeof fetch;
    const svc = new DiscordNotifierService();
    void svc.notifyError({ source: 'cron', title: 'Cron failed: x', message: 'm' });
    let flushed = false;
    const p = svc.flush(5000).then(() => (flushed = true));
    await new Promise((r) => setImmediate(r));
    expect(flushed).toBe(false);
    resolveFetch({ ok: true, status: 204, statusText: '' });
    await p;
    expect(flushed).toBe(true);
  });

  it('보낼 것이 없으면 바로 끝나고, 응답이 없으면 timeoutMs 뒤 포기한다', async () => {
    process.env.DISCORD_ERROR_WEBHOOK_URL = 'https://discord.test/err';
    const svc = new DiscordNotifierService();
    await expect(svc.flush(10)).resolves.toBeUndefined();
    global.fetch = jest.fn(() => new Promise(() => {})) as unknown as typeof fetch;
    void svc.notifyError({ source: 'cron', title: 'Cron failed: y', message: 'm' });
    await expect(svc.flush(20)).resolves.toBeUndefined();
  });
});
