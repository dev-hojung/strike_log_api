import { FindOperator } from 'typeorm';
import { CreationRequestReminderService } from './creation-request-reminder.service';
import {
  CreationRequestStatus,
  GroupCreationRequest,
} from './entities/group-creation-request.entity';
import { NotificationType } from '../notifications/entities/notification.entity';

type Row = Pick<
  GroupCreationRequest,
  'id' | 'name' | 'status' | 'created_at' | 'admin_reminded_at'
>;

/** TypeORM where(OR 배열 + LessThanOrEqual/IsNull/In/값 일치)를 해석하는 최소 메모리 저장소 */
function matchValue(actual: unknown, cond: unknown): boolean {
  if (cond instanceof FindOperator) {
    const v = cond.value as unknown;
    switch (cond.type) {
      case 'isNull':
        return actual === null || actual === undefined;
      case 'lessThanOrEqual':
        return actual instanceof Date && actual.getTime() <= (v as Date).getTime();
      case 'in':
        return (v as unknown[]).includes(actual);
      default:
        throw new Error(`unsupported operator ${cond.type}`);
    }
  }
  if (cond instanceof Date) {
    return actual instanceof Date && actual.getTime() === cond.getTime();
  }
  return actual === cond;
}

function matchWhere(row: Row, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([k, c]) => matchValue(row[k as keyof Row], c));
}

/** 호출 사이에 await를 끼워 넣어 두 실행이 실제로 엇갈리도록 한다 (동시 실행 재현용). */
const tick = () => new Promise((r) => setImmediate(r));

function makeRepo(rows: Row[]) {
  return {
    rows,
    find: jest.fn(async (opts: { where: Record<string, unknown>[] }) => {
      await tick();
      return rows
        .filter((r) => opts.where.some((w) => matchWhere(r, w)))
        .map((r) => ({ ...r })) // DB 조회처럼 스냅샷 반환
        .sort((a, b) => a.created_at.getTime() - b.created_at.getTime());
    }),
    update: jest.fn(async (where: Record<string, unknown>, patch: Partial<Row>) => {
      await tick();
      const hit = rows.filter((r) => matchWhere(r, where));
      hit.forEach((r) => Object.assign(r, patch));
      return { affected: hit.length, raw: {}, generatedMaps: [] };
    }),
  };
}

const HOUR = 3600_000;

describe('CreationRequestReminderService (#123 미처리 신청 재알림)', () => {
  const now = new Date('2026-11-30T12:00:00Z');
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const pending = (id: number, ageMs: number, reminded: Date | null = null): Row => ({
    id,
    name: `club${id}`,
    status: CreationRequestStatus.PENDING,
    created_at: ago(ageMs),
    admin_reminded_at: reminded,
  });

  let notifications: { createBulk: jest.Mock };
  let discord: { notifyClubCreationReminder: jest.Mock; notifyError: jest.Mock };

  beforeEach(() => {
    process.env.ADMIN_USER_IDS = 'admin-uuid';
    notifications = { createBulk: jest.fn().mockResolvedValue(undefined) };
    discord = {
      notifyClubCreationReminder: jest.fn().mockResolvedValue(true),
      notifyError: jest.fn().mockResolvedValue(undefined),
    };
  });

  const newService = (repo: ReturnType<typeof makeRepo>) =>
    new CreationRequestReminderService(
      repo as never,
      notifications as never,
      discord as never,
    );

  const build = (rows: Row[]) => {
    const repo = makeRepo(rows);
    return { repo, svc: newService(repo) };
  };

  it('AC-6: 24시간 지난 PENDING 2건 → Discord 요약 1건 + 관리자 알림 1건 + admin_reminded_at 기록', async () => {
    const { repo, svc } = build([pending(1, 48 * HOUR), pending(2, 25 * HOUR)]);
    const count = await svc.run(now);

    expect(count).toBe(2);
    expect(discord.notifyClubCreationReminder).toHaveBeenCalledTimes(1);
    const [items] = discord.notifyClubCreationReminder.mock.calls[0];
    expect(items.map((i: { id: number }) => i.id)).toEqual([1, 2]);

    expect(notifications.createBulk).toHaveBeenCalledTimes(1);
    expect(notifications.createBulk).toHaveBeenCalledWith(
      ['admin-uuid'],
      expect.objectContaining({
        type: NotificationType.CLUB_CREATION_REQUEST,
        title: '미처리 클럽 생성 신청 2건',
      }),
    );
    expect(repo.rows.every((r) => r.admin_reminded_at?.getTime() === now.getTime())).toBe(true);
  });

  it('AC-7: 바로 다시 실행하면(24시간 이내) 알림 0건, 24시간 뒤엔 다시 대상', async () => {
    const { svc } = build([pending(1, 48 * HOUR), pending(2, 25 * HOUR)]);
    await svc.run(now);
    discord.notifyClubCreationReminder.mockClear();
    notifications.createBulk.mockClear();

    const later = new Date(now.getTime() + 23 * HOUR);
    expect(await svc.run(later)).toBe(0);
    expect(discord.notifyClubCreationReminder).not.toHaveBeenCalled();
    expect(notifications.createBulk).not.toHaveBeenCalled();

    expect(await svc.run(new Date(now.getTime() + 24 * HOUR))).toBe(2);
  });

  it('AC-8: 23시간 59분 된 PENDING과 처리된 신청은 대상이 아니다', async () => {
    const rows: Row[] = [
      pending(1, 24 * HOUR - 60_000),
      { ...pending(2, 72 * HOUR), status: CreationRequestStatus.APPROVED },
      { ...pending(3, 72 * HOUR), status: CreationRequestStatus.REJECTED },
      { ...pending(4, 72 * HOUR), status: CreationRequestStatus.CANCELLED },
    ];
    const { svc } = build(rows);
    expect(await svc.run(now)).toBe(0);
    expect(discord.notifyClubCreationReminder).not.toHaveBeenCalled();
    expect(notifications.createBulk).not.toHaveBeenCalled();
  });

  it('이미 쌓인 건: 재알림 기록이 24시간 지난 건만 다시 보낸다', async () => {
    const { svc } = build([
      pending(1, 96 * HOUR, ago(25 * HOUR)),
      pending(2, 96 * HOUR, ago(2 * HOUR)),
    ]);
    expect(await svc.run(now)).toBe(1);
    const [items] = discord.notifyClubCreationReminder.mock.calls[0];
    expect(items.map((i: { id: number }) => i.id)).toEqual([1]);
  });

  it('AC-10: cron은 신청 상태를 바꾸지 않는다 (자동 승인·반려 없음)', async () => {
    const { repo, svc } = build([pending(1, 48 * HOUR)]);
    await svc.run(now);
    expect(repo.rows[0].status).toBe(CreationRequestStatus.PENDING);
    for (const [, patch] of repo.update.mock.calls) {
      expect(Object.keys(patch)).toEqual(['admin_reminded_at']);
    }
  });

  it('QA-중복: 두 인스턴스가 같은 시각에 동시에 실행돼도 같은 건은 1번만 보낸다', async () => {
    const repo = makeRepo([pending(1, 48 * HOUR), pending(2, 30 * HOUR, ago(25 * HOUR))]);
    const a = newService(repo);
    const b = newService(repo);

    const [ca, cb] = await Promise.all([a.run(now), b.run(now)]);

    expect(ca + cb).toBe(2);
    const sentIds = discord.notifyClubCreationReminder.mock.calls.flatMap(
      ([items]: [{ id: number }[]]) => items.map((i) => i.id),
    );
    expect(sentIds.sort()).toEqual([1, 2]); // 각 건이 정확히 1번
    // 관리자 알림함도 실제로 선점한 실행에서만 생성
    expect(notifications.createBulk.mock.calls.length).toBe(
      discord.notifyClubCreationReminder.mock.calls.length,
    );
  });

  it('QA-중복: 선점 중 승인돼 status가 바뀐 건은 보내지 않는다', async () => {
    const { repo, svc } = build([pending(1, 48 * HOUR)]);
    repo.find.mockImplementationOnce(async () => {
      const snap = repo.rows.map((r) => ({ ...r }));
      repo.rows[0].status = CreationRequestStatus.APPROVED; // 조회 직후 관리자가 승인
      return snap;
    });
    expect(await svc.run(now)).toBe(0);
    expect(discord.notifyClubCreationReminder).not.toHaveBeenCalled();
    expect(repo.rows[0].admin_reminded_at).toBeNull();
  });

  it('Discord·알림함 모두 실패하면 선점을 되돌려 다음 정시에 재시도한다', async () => {
    discord.notifyClubCreationReminder.mockResolvedValue(false);
    notifications.createBulk.mockRejectedValue(new Error('db down'));
    const prev = ago(30 * HOUR);
    const { repo, svc } = build([pending(1, 48 * HOUR), pending(2, 72 * HOUR, prev)]);

    expect(await svc.run(now)).toBe(0);
    const byId = (id: number) => repo.rows.find((r) => r.id === id)!;
    expect(byId(1).admin_reminded_at).toBeNull();
    expect(byId(2).admin_reminded_at?.getTime()).toBe(prev.getTime());

    // 한 시간 뒤 채널이 복구되면 다시 보낸다
    discord.notifyClubCreationReminder.mockResolvedValue(true);
    notifications.createBulk.mockResolvedValue(undefined);
    expect(await svc.run(new Date(now.getTime() + HOUR))).toBe(2);
  });

  it('Discord만 실패하고 알림함 저장이 성공하면 선점을 유지한다 (매시 알림함 스팸 방지)', async () => {
    discord.notifyClubCreationReminder.mockResolvedValue(false);
    const { repo, svc } = build([pending(1, 48 * HOUR)]);
    expect(await svc.run(now)).toBe(1);
    expect(repo.rows[0].admin_reminded_at).toEqual(now);
  });

  it('관리자 알림 저장이 실패해도 Discord가 성공하면 기록을 유지한다', async () => {
    notifications.createBulk.mockRejectedValueOnce(new Error('db down'));
    const { repo, svc } = build([pending(1, 48 * HOUR)]);
    await expect(svc.run(now)).resolves.toBe(1);
    expect(discord.notifyClubCreationReminder).toHaveBeenCalledTimes(1);
    expect(repo.rows[0].admin_reminded_at).toEqual(now);
  });

  it('cron 실패 시 에러 채널로 보고하고 throw 하지 않는다', async () => {
    const { repo, svc } = build([]);
    repo.find.mockRejectedValueOnce(new Error('query failed'));
    await expect(svc.handleHourly()).resolves.toBeUndefined();
    expect(discord.notifyError).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'cron' }),
    );
  });
});
