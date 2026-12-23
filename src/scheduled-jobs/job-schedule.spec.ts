import {
  findStaleJobs,
  inProcessJobSpecs,
  isLedgerOffNoticeSlot,
  JobRunHealth,
  JobRunState,
  jobsDueAt,
  localTimeOf,
  MAX_ATTEMPTS_PER_DUE_SLOT,
  planDispatch,
  SCHEDULED_JOB_IDS,
  ScheduledJobId,
  slotOf,
  STALE_ALERT_COOLDOWN_MS,
} from './job-schedule';
import { formatPlan } from './cron-runner-cli';

/** #564 T1: 회차 판정. Railway 기본값과 같은 TZ=UTC 기준 + KST에서 로컬 시각 판정 확인 */
describe('job-schedule (#564)', () => {
  // jest는 process.env.TZ를 바꿔도 Date에 반영되지 않으므로 시간대를 인자로 넘겨 판정한다.
  // 운영(러너)은 인자 없이 프로세스 로컬(TZ 환경변수)을 쓴다 — localTimeOf 참고.
  let tz = 'UTC';
  const due = (iso: string) => jobsDueAt(slotOf(new Date(iso)), tz).map((s) => s.id);

  describe('TZ=UTC (현재 Railway)', () => {
    beforeEach(() => {
      tz = 'UTC';
    });

    it('slotOf: (시작 시각+1분)을 10분 단위로 내림한다 — 늦게 시작한 실행은 원래 회차 (QA #564 높음)', () => {
      const slot = (iso: string) => slotOf(new Date(iso)).toISOString();
      expect(slot('2026-12-24T00:06:00Z')).toBe('2026-12-24T00:00:00.000Z'); // 6분 지연 → 00:00 회차
      expect(slot('2026-12-24T00:08:59Z')).toBe('2026-12-24T00:00:00.000Z');
      expect(slot('2026-12-24T04:36:00Z')).toBe('2026-12-24T04:30:00.000Z'); // 04:40 작업을 일찍 돌리지 않음
      expect(slot('2026-12-24T04:30:00Z')).toBe('2026-12-24T04:30:00.000Z');
      expect(slot('2026-12-24T03:59:30Z')).toBe('2026-12-24T04:00:00.000Z'); // 시계가 조금 빠를 때
      expect(slot('2026-12-24T03:58:00Z')).toBe('2026-12-24T03:50:00.000Z'); // 03:50 회차가 8분 늦은 것
    });

    const cases: Array<[string, string[]]> = [
      [
        '2026-12-24T00:00:00Z',
        [
          'club-event-reminder',
          'creation-request-reminder',
          'email-auth-purge',
          'system-notice-daily',
          'game-rooms-sweep',
        ],
      ],
      ['2026-12-24T04:30:00Z', ['club-event-reminder', 'auth-session-cleanup', 'game-rooms-sweep']],
      [
        '2026-12-24T04:40:00Z',
        ['club-event-reminder', 'deleted-account-trial-purge', 'game-rooms-sweep'],
      ],
      [
        '2026-12-24T09:00:00Z',
        [
          'club-event-reminder',
          'creation-request-reminder',
          'email-auth-purge',
          'trial-reminder',
          'game-rooms-sweep',
        ],
      ],
      // 6분 늦게 시작한 00:00 회차도 매시·매일 작업을 실행한다
      [
        '2026-12-24T00:06:00Z',
        [
          'club-event-reminder',
          'creation-request-reminder',
          'email-auth-purge',
          'system-notice-daily',
          'game-rooms-sweep',
        ],
      ],
      // 03:59:30 → 04:00 회차 (매시 작업)
      [
        '2026-12-24T03:59:30Z',
        [
          'club-event-reminder',
          'creation-request-reminder',
          'email-auth-purge',
          'game-rooms-sweep',
        ],
      ],
      // 04:34·04:36 → 04:30 회차 (04:40 작업은 아직)
      ['2026-12-24T04:34:00Z', ['club-event-reminder', 'auth-session-cleanup', 'game-rooms-sweep']],
      ['2026-12-24T04:36:00Z', ['club-event-reminder', 'auth-session-cleanup', 'game-rooms-sweep']],
      // 그 밖의 시각
      ['2026-12-24T13:20:00Z', ['club-event-reminder', 'game-rooms-sweep']],
      ['2026-12-24T23:50:00Z', ['club-event-reminder', 'game-rooms-sweep']],
    ];
    it.each(cases)('%s 회차 작업', (iso, expected) => {
      expect(due(iso)).toEqual(expected);
    });

    it('하루 144회차 동안 각 작업 실행 횟수가 #564 이전 cron과 같다', () => {
      const counts: Record<string, number> = {};
      const start = Date.parse('2026-12-24T00:00:00Z');
      for (let i = 0; i < 144; i++) {
        for (const id of due(new Date(start + i * 600_000).toISOString())) {
          counts[id] = (counts[id] ?? 0) + 1;
        }
      }
      expect(counts).toEqual({
        'club-event-reminder': 144, // 10분마다
        'game-rooms-sweep': 144,
        'creation-request-reminder': 24, // 매시
        'email-auth-purge': 24,
        'auth-session-cleanup': 1,
        'deleted-account-trial-purge': 1,
        'trial-reminder': 1,
        'system-notice-daily': 1,
      });
    });

    it('formatPlan은 DB 없이 회차와 작업 목록을 출력한다', () => {
      const out = formatPlan(new Date('2026-12-24T04:34:00Z'), 'UTC');
      expect(out).toContain('slot=2026-12-24T04:30:00.000Z');
      expect(out).toContain('jobs=3 club-event-reminder,auth-session-cleanup,game-rooms-sweep');
    });
  });

  describe('TZ=Asia/Seoul (서버 TZ 작업은 로컬 시각, 공지는 UTC)', () => {
    beforeEach(() => {
      tz = 'Asia/Seoul';
    });

    it('KST 09:00(=UTC 00:00) 회차: 체험판 알림(로컬 09:00)과 반복 공지(UTC 00:00) 모두', () => {
      expect(due('2026-12-24T00:00:00Z')).toEqual(
        expect.arrayContaining(['trial-reminder', 'system-notice-daily']),
      );
    });

    it('KST 04:30(=UTC 19:30) 회차: 세션 정리', () => {
      expect(due('2026-12-23T19:30:00Z')).toContain('auth-session-cleanup');
      expect(due('2026-12-24T04:30:00Z')).not.toContain('auth-session-cleanup');
    });
  });

  it('localTimeOf: 시간대 생략 시 프로세스 로컬 시각과 같다', () => {
    const d = new Date('2026-12-24T04:30:00Z');
    expect(localTimeOf(d)).toEqual({ hours: d.getHours(), minutes: d.getMinutes() });
    expect(localTimeOf(d, 'UTC')).toEqual({ hours: 4, minutes: 30 });
    expect(localTimeOf(d, 'Asia/Seoul')).toEqual({ hours: 13, minutes: 30 });
  });

  it('작업 id는 8개, API 내부 cron 대상은 게임방 정리를 뺀 7개', () => {
    expect(SCHEDULED_JOB_IDS).toHaveLength(8);
    expect(inProcessJobSpecs().map((s) => s.id)).not.toContain('game-rooms-sweep');
    expect(inProcessJobSpecs()).toHaveLength(7);
  });

  /**
   * QA #564 높음: 실행 기록(마지막 성공 회차) 기반 디스패치.
   * 10분마다 도는 러너를 시뮬레이션한다. ledger는 runJobs·JobRunLedger와 같은 규칙으로 갱신한다.
   */
  describe('planDispatch (실행 기록 기반 보충)', () => {
    const T = (iso: string) => new Date(iso);
    const ms = (iso: string) => Date.parse(iso);
    type Ledger = Map<ScheduledJobId, JobRunState>;
    const ids = (slot: string, ledger: Ledger | null) =>
      planDispatch(T(slot), ledger, 'UTC').map((d) => d.id);
    /** 러너 1회: 계획 → 실행(failing 작업은 실패) → 기록 갱신. 실행한 결정 목록을 돌려준다 */
    const tick = (startedAt: string, ledger: Ledger, failing: ScheduledJobId[] = []) => {
      const decisions = planDispatch(slotOf(T(startedAt)), ledger, 'UTC');
      for (const d of decisions) {
        const prev = ledger.get(d.id);
        const due = d.dueSlot.getTime();
        const st: JobRunState = {
          lastSuccessSlotMs: prev?.lastSuccessSlotMs ?? null,
          lastDueSlotMs: due,
          attemptsForDueSlot: prev?.lastDueSlotMs === due ? prev.attemptsForDueSlot + 1 : 1,
        };
        if (!failing.includes(d.id)) {
          st.lastSuccessSlotMs = Math.max(st.lastSuccessSlotMs ?? 0, due);
        }
        ledger.set(d.id, st);
      }
      return decisions;
    };
    const done = (slotIso: string): JobRunState => ({
      lastSuccessSlotMs: ms(slotIso),
      lastDueSlotMs: ms(slotIso),
      attemptsForDueSlot: 1,
    });
    /** 23:50 회차까지 모든 작업이 정상 실행된 기록 */
    const healthyLedger = (): Ledger =>
      new Map<ScheduledJobId, JobRunState>([
        ['club-event-reminder', done('2026-12-23T23:50:00Z')],
        ['game-rooms-sweep', done('2026-12-23T23:50:00Z')],
        ['creation-request-reminder', done('2026-12-23T23:00:00Z')],
        ['email-auth-purge', done('2026-12-23T23:00:00Z')],
        ['auth-session-cleanup', done('2026-12-23T04:30:00Z')],
        ['deleted-account-trial-purge', done('2026-12-23T04:40:00Z')],
        ['trial-reminder', done('2026-12-23T09:00:00Z')],
        ['system-notice-daily', done('2026-12-23T00:00:00Z')],
      ]);

    it('기록 없음(null): 정시 회차 작업 + 매시·매일 작업은 바로 다음 회차에 1번 더(repeat)', () => {
      expect(
        planDispatch(T('2026-12-24T00:00:00Z'), null, 'UTC').every((d) => d.reason === 'on-time'),
      ).toBe(true);
      expect(ids('2026-12-24T00:00:00Z', null)).toEqual(
        jobsDueAt(T('2026-12-24T00:00:00Z'), 'UTC').map((s) => s.id),
      );
      expect(
        planDispatch(T('2026-12-24T00:10:00Z'), null, 'UTC').map((d) => [
          d.id,
          d.reason,
          d.dueSlot.toISOString(),
        ]),
      ).toEqual([
        ['club-event-reminder', 'on-time', '2026-12-24T00:10:00.000Z'],
        ['creation-request-reminder', 'repeat', '2026-12-24T00:00:00.000Z'],
        ['email-auth-purge', 'repeat', '2026-12-24T00:00:00.000Z'],
        ['system-notice-daily', 'repeat', '2026-12-24T00:00:00.000Z'],
        ['game-rooms-sweep', 'on-time', '2026-12-24T00:10:00.000Z'],
      ]);
      // 04:40 회차: 04:40 정시 작업 + 04:30 작업 반복
      expect(ids('2026-12-24T04:40:00Z', null)).toEqual([
        'club-event-reminder',
        'auth-session-cleanup',
        'deleted-account-trial-purge',
        'game-rooms-sweep',
      ]);
      // 그 밖의 회차에는 반복 없음
      expect(ids('2026-12-24T00:20:00Z', null)).toEqual([
        'club-event-reminder',
        'game-rooms-sweep',
      ]);
    });

    /**
     * QA #564 3차 높음: 실행 기록 테이블(마이그레이션)이 없어도 회차 1개가 빠지거나 9분 넘게 늦을 때
     * 매시·매일 작업이 빠지지 않는다. 두 번째 실행은 각 작업의 중복 방지(멱등 DELETE·발송 플래그)로 할 일이 없다.
     */
    describe('기록 없음(null) 보조 모드 — 하루 시뮬레이션', () => {
      /** 정시 회차(dueSlot)별로 실행된 적이 있는지 센다 */
      const simulate = (opts: {
        skip?: (i: number) => boolean;
        delayMs?: (i: number) => number;
      }) => {
        const start = ms('2026-12-24T00:00:00Z');
        const runs: Record<string, number> = {};
        const coveredDue = new Map<string, Set<number>>();
        for (let i = 0; i < 144; i++) {
          if (opts.skip?.(i)) continue;
          const startedAt = new Date(start + i * 600_000 + (opts.delayMs?.(i) ?? 0));
          for (const d of planDispatch(slotOf(startedAt), null, 'UTC')) {
            runs[d.id] = (runs[d.id] ?? 0) + 1;
            if (!coveredDue.has(d.id)) coveredDue.set(d.id, new Set());
            coveredDue.get(d.id)!.add(d.dueSlot.getTime());
          }
        }
        // 이날(00:00~23:50) 정시 회차만 센다 (지연 시 마지막 실행이 다음 날 00:00 회차를 맡을 수 있음)
        const end = start + 144 * 600_000;
        const covered = (id: string) =>
          [...(coveredDue.get(id) ?? [])].filter((t) => t < end).length;
        return { runs, covered };
      };

      it('정상: 매시 작업은 24개 정시 회차를 모두 실행(각 2번), 매일 작업은 1개 회차(2번)', () => {
        const { runs, covered } = simulate({});
        expect(covered('creation-request-reminder')).toBe(24);
        expect(covered('email-auth-purge')).toBe(24);
        for (const id of [
          'auth-session-cleanup',
          'deleted-account-trial-purge',
          'trial-reminder',
          'system-notice-daily',
        ]) {
          expect(covered(id)).toBe(1);
          expect(runs[id]).toBe(2);
        }
        expect(runs['creation-request-reminder']).toBe(48);
        expect(runs['club-event-reminder']).toBe(144);
      });

      it('3회차마다 1번 SKIPPED여도 매시·매일 작업의 정시 회차가 하나도 빠지지 않는다', () => {
        const { covered } = simulate({ skip: (i) => i % 3 === 0 });
        expect(covered('creation-request-reminder')).toBe(24);
        expect(covered('email-auth-purge')).toBe(24);
        expect(covered('auth-session-cleanup')).toBe(1);
        expect(covered('deleted-account-trial-purge')).toBe(1);
        expect(covered('trial-reminder')).toBe(1);
        expect(covered('system-notice-daily')).toBe(1);
      });

      it('정시 실행이 9분 30초 늦어 다음 회차로 판정돼도 빠지지 않는다', () => {
        const { covered } = simulate({ delayMs: () => 9.5 * 60_000 });
        expect(covered('creation-request-reminder')).toBe(24);
        expect(covered('trial-reminder')).toBe(1);
        expect(covered('system-notice-daily')).toBe(1);
      });

      it('한계: 연속 2회차가 빠지면 보충하지 못한다 (실행 기록 테이블이 필요한 이유)', () => {
        // 09:00·09:10 실행이 모두 없으면 trial-reminder는 그날 실행되지 않는다
        const { covered } = simulate({ skip: (i) => i === 54 || i === 55 });
        expect(covered('trial-reminder')).toBe(0);
      });
    });

    it('isLedgerOffNoticeSlot: 기록 없음 알림은 UTC 00:00 회차에만 (하루 1번)', () => {
      expect(isLedgerOffNoticeSlot(T('2026-12-24T00:00:00Z'))).toBe(true);
      expect(isLedgerOffNoticeSlot(T('2026-12-24T00:10:00Z'))).toBe(false);
      expect(isLedgerOffNoticeSlot(T('2026-12-24T09:00:00Z'))).toBe(false);
    });

    it('00:00 실행이 통째로 건너뛰어져도(SKIPPED) 00:10 실행이 매시·매일 작업을 1번 보충한다', () => {
      const ledger = healthyLedger();
      // 00:00 회차 실행 없음 → 00:10 실행
      const d = tick('2026-12-24T00:10:20Z', ledger);
      expect(d.map((x) => [x.id, x.reason, x.dueSlot.toISOString()])).toEqual([
        ['club-event-reminder', 'on-time', '2026-12-24T00:10:00.000Z'],
        ['creation-request-reminder', 'catch-up', '2026-12-24T00:00:00.000Z'],
        ['email-auth-purge', 'catch-up', '2026-12-24T00:00:00.000Z'],
        ['system-notice-daily', 'catch-up', '2026-12-24T00:00:00.000Z'],
        ['game-rooms-sweep', 'on-time', '2026-12-24T00:10:00.000Z'],
      ]);
      // 다음 회차에는 다시 돌지 않는다 (중복 없음)
      expect(tick('2026-12-24T00:20:00Z', ledger).map((x) => x.id)).toEqual([
        'club-event-reminder',
        'game-rooms-sweep',
      ]);
    });

    it('같은 회차를 두 번 실행해도(지연된 실행 + 정시 실행, 재시작) 두 번째는 매시·매일 작업을 건너뛴다', () => {
      const ledger = healthyLedger();
      const first = tick('2026-12-24T00:06:00Z', ledger); // 6분 늦은 00:00 회차
      expect(first.map((x) => x.id)).toContain('system-notice-daily');
      const second = tick('2026-12-24T00:07:00Z', ledger); // 같은 회차가 한 번 더 뜬 경우
      expect(second).toEqual([]);
    });

    it('6분·9분 지연이 하루 내내 이어져도 작업별 실행 횟수가 #564 이전 cron과 같다', () => {
      for (const delayMs of [6 * 60_000, 9 * 60_000 - 1000]) {
        const ledger = healthyLedger();
        const counts: Record<string, number> = {};
        const start = ms('2026-12-24T00:00:00Z');
        for (let i = 0; i < 144; i++) {
          for (const d of tick(new Date(start + i * 600_000 + delayMs).toISOString(), ledger)) {
            counts[d.id] = (counts[d.id] ?? 0) + 1;
          }
        }
        expect(counts).toEqual({
          'club-event-reminder': 144,
          'game-rooms-sweep': 144,
          'creation-request-reminder': 24,
          'email-auth-purge': 24,
          'auth-session-cleanup': 1,
          'deleted-account-trial-purge': 1,
          'trial-reminder': 1,
          'system-notice-daily': 1,
        });
      }
    });

    it('9분 넘게 늦어 다음 회차로 판정돼도 놓친 회차를 보충하고, 지연이 겹쳐도 하루 실행 횟수는 같다', () => {
      const ledger = healthyLedger();
      const counts: Record<string, number> = {};
      const start = ms('2026-12-24T00:00:00Z');
      for (let i = 0; i < 144; i++) {
        // 3회차마다 1번씩 실행이 통째로 건너뛰어진다 (Railway SKIPPED·장애 가정)
        if (i % 3 === 0) continue;
        for (const d of tick(new Date(start + i * 600_000).toISOString(), ledger)) {
          counts[d.id] = (counts[d.id] ?? 0) + 1;
        }
      }
      expect(counts['creation-request-reminder']).toBe(24);
      expect(counts['email-auth-purge']).toBe(24);
      expect(counts['auth-session-cleanup']).toBe(1);
      expect(counts['deleted-account-trial-purge']).toBe(1);
      expect(counts['trial-reminder']).toBe(1);
      expect(counts['system-notice-daily']).toBe(1);
      expect(counts['club-event-reminder']).toBe(96); // 매 회차 작업은 돈 회차만큼 (보충 없음)
    });

    it('실패한 매일 작업은 다음 회차에 재시도하고, 같은 회차를 최대 3번까지만 시도한다', () => {
      const ledger = healthyLedger();
      const seen: string[] = [];
      for (const iso of [
        '2026-12-24T04:30:00Z',
        '2026-12-24T04:40:00Z',
        '2026-12-24T04:50:00Z',
        '2026-12-24T05:00:00Z',
        '2026-12-24T05:10:00Z',
      ]) {
        const d = tick(iso, ledger, ['auth-session-cleanup']).find(
          (x) => x.id === 'auth-session-cleanup',
        );
        seen.push(d ? d.reason : '-');
      }
      expect(seen).toEqual(['on-time', 'retry', 'retry', '-', '-']);
      expect(MAX_ATTEMPTS_PER_DUE_SLOT).toBe(3);
      // 다음 날 정시 회차에는 다시 시도한다
      expect(ids('2026-12-25T04:30:00Z', ledger)).toContain('auth-session-cleanup');
    });

    it('보충 범위를 넘으면 보충하지 않는다 (매시 50분, 매일 6시간)', () => {
      const ledger = healthyLedger();
      ledger.set('trial-reminder', done('2026-12-23T09:00:00Z'));
      expect(ids('2026-12-24T14:50:00Z', ledger)).toContain('trial-reminder'); // 09:00 + 5h50m
      expect(ids('2026-12-24T15:10:00Z', ledger)).not.toContain('trial-reminder'); // 6시간 넘음
      ledger.set('email-auth-purge', done('2026-12-24T09:00:00Z'));
      expect(ids('2026-12-24T10:50:00Z', ledger)).toContain('email-auth-purge'); // 10:00 회차 보충
    });

    it('기록 행이 없는 작업은 처음 실행으로 보고 보충 범위 안이면 실행한다', () => {
      const ledger = new Map<ScheduledJobId, JobRunState>();
      expect(ids('2026-12-24T04:50:00Z', ledger)).toEqual([
        'club-event-reminder',
        'creation-request-reminder',
        'email-auth-purge',
        'auth-session-cleanup',
        'deleted-account-trial-purge',
        'system-notice-daily',
        'game-rooms-sweep',
      ]);
    });

    it('--job 수동 실행이 이번 회차를 성공으로 남기면 같은 회차 예약 실행은 건너뛴다', () => {
      const ledger = healthyLedger();
      ledger.set('trial-reminder', done('2026-12-24T09:00:00Z')); // 09:05에 수동 실행 → slot 09:00
      expect(ids('2026-12-24T09:10:00Z', ledger)).not.toContain('trial-reminder');
    });
  });

  describe('findStaleJobs (지연 경고)', () => {
    const now = Date.parse('2026-12-24T12:00:00Z');
    const h = (hoursAgo: number | null, alertedHoursAgo: number | null = null): JobRunHealth => ({
      lastSuccessAtMs: hoursAgo === null ? null : now - hoursAgo * 3_600_000,
      createdAtMs: now - 100 * 3_600_000,
      lastAlertedAtMs: alertedHoursAgo === null ? null : now - alertedHoursAgo * 3_600_000,
    });

    it('기준(10분 작업 35분, 매시 2시간 10분, 매일 26시간)을 넘은 작업만', () => {
      const health = new Map<ScheduledJobId, JobRunHealth>([
        ['club-event-reminder', h(0.5)], // 30분 → 정상
        ['game-rooms-sweep', h(0.7)], // 42분 → 지연
        ['email-auth-purge', h(2)], // 정상
        ['creation-request-reminder', h(2.5)], // 지연
        ['trial-reminder', h(25)], // 정상
        ['system-notice-daily', h(27)], // 지연
        ['auth-session-cleanup', h(null)], // 성공 기록 없음 + 기록 생성 100시간 전 → 지연
      ]);
      expect(findStaleJobs(now, health).map((s) => s.id)).toEqual([
        'creation-request-reminder',
        'auth-session-cleanup',
        'system-notice-daily',
        'game-rooms-sweep',
      ]);
    });

    it('같은 작업은 6시간에 1번만 경고하고, 기록 행이 없으면 판정하지 않는다', () => {
      const health = new Map<ScheduledJobId, JobRunHealth>([
        ['club-event-reminder', h(3, 1)], // 1시간 전에 경고함 → 제외
        ['game-rooms-sweep', h(8, 7)], // 7시간 전 경고 → 다시 경고
      ]);
      expect(STALE_ALERT_COOLDOWN_MS).toBe(6 * 3_600_000);
      expect(findStaleJobs(now, health).map((s) => s.id)).toEqual(['game-rooms-sweep']);
    });
  });
});
