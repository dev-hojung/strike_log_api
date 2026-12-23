import { ClubEventReminderService } from './club-event-reminder.service';
import { ClubEventStatus } from './entities/club-event.entity';

/**
 * #564 T3 (F4): 정기전 알림 "먼저 선점, 그다음 발송".
 * 저장소는 메모리 목으로, update(조건부)는 InnoDB 행 잠금처럼 조건이 맞을 때만 affected=1을 돌려준다.
 */
describe('ClubEventReminderService — 선점 (#564)', () => {
  const pad = (n: number) => String(n).padStart(2, '0');
  const toSql = (d: Date) =>
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

  type Row = {
    id: number;
    group_id: number;
    name: string;
    status: ClubEventStatus;
    reminder_sent: boolean;
    event_date: string;
  };

  const setup = (rows: Row[]) => {
    const db = new Map(rows.map((r) => [r.id, { ...r }]));
    const eventRepository = {
      find: jest.fn(() =>
        Promise.resolve(
          [...db.values()]
            .filter((r) => r.status === ClubEventStatus.SCHEDULED && !r.reminder_sent)
            .map((r) => ({ ...r })),
        ),
      ),
      update: jest.fn(
        async (where: { id: number; reminder_sent?: boolean }, patch: Partial<Row>) => {
          await Promise.resolve(); // 실제 DB처럼 비동기 경계
          const row = db.get(where.id);
          if (!row) return { affected: 0 };
          if (where.reminder_sent !== undefined && row.reminder_sent !== where.reminder_sent)
            return { affected: 0 };
          Object.assign(row, patch);
          return { affected: 1 };
        },
      ),
      save: jest.fn(),
    };
    const participantRepository = {
      find: jest.fn(() => Promise.resolve([{ user_id: 'u1' }, { user_id: 'u2' }])),
    };
    const notifications = { createBulk: jest.fn().mockResolvedValue(undefined) };
    const discord = { notifyError: jest.fn() };
    const svc = new ClubEventReminderService(
      eventRepository as never,
      participantRepository as never,
      notifications as never,
      discord as never,
    );
    return { svc, db, eventRepository, notifications };
  };

  const soon = () => toSql(new Date(Date.now() + 30 * 60_000));
  const row = (id: number): Row => ({
    id,
    group_id: 9,
    name: `정기전${id}`,
    status: ClubEventStatus.SCHEDULED,
    reminder_sent: false,
    event_date: soon(),
  });

  it('동시에 2번 실행해도 createBulk는 이벤트당 1번', async () => {
    const { svc, db, notifications } = setup([row(1), row(2)]);
    await Promise.all([svc.run(), svc.run()]);
    expect(notifications.createBulk).toHaveBeenCalledTimes(2);
    const targets = notifications.createBulk.mock.calls.map(
      (c: [string[], { targetId: string }]) => c[1].targetId,
    );
    expect(targets.sort()).toEqual(['9:1', '9:2']);
    expect(db.get(1)!.reminder_sent).toBe(true);
    expect(db.get(2)!.reminder_sent).toBe(true);
  });

  it('createBulk 실패 → reminder_sent=false로 되돌리고 예외 전파, 다음 실행에서 발송', async () => {
    const { svc, db, notifications } = setup([row(1)]);
    notifications.createBulk.mockRejectedValueOnce(new Error('fcm down'));
    await expect(svc.run()).rejects.toThrow('fcm down');
    expect(db.get(1)!.reminder_sent).toBe(false);

    await svc.run();
    expect(notifications.createBulk).toHaveBeenCalledTimes(2);
    expect(db.get(1)!.reminder_sent).toBe(true);
  });

  it('창 밖(2시간보다 더 지난) 정기전과 이미 보낸 정기전은 건너뛴다', async () => {
    const old = { ...row(3), event_date: toSql(new Date(Date.now() - 3 * 3600_000)) };
    const sent = { ...row(4), reminder_sent: true };
    const { svc, notifications, eventRepository } = setup([old, sent]);
    await svc.run();
    expect(notifications.createBulk).not.toHaveBeenCalled();
    expect(eventRepository.update).not.toHaveBeenCalled();
  });

  it('참가자가 없으면 발송 없이 선점만 유지한다 (#564 이전과 같음)', async () => {
    const { svc, db, notifications } = setup([row(5)]);
    (
      svc as unknown as { participantRepository: { find: jest.Mock } }
    ).participantRepository.find.mockResolvedValue([]);
    await svc.run();
    expect(notifications.createBulk).not.toHaveBeenCalled();
    expect(db.get(5)!.reminder_sent).toBe(true);
  });
});
