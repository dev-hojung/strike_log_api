import {
  buildEnvFilePaths,
  emailForLog,
  isDevLike,
  isNodeEnvMisconfigured,
  nodeEnvMisconfiguredWarning,
  runtimeEnvLabel,
} from './runtime-env';

/** #246 T1·T6: NODE_ENV 판정 헬퍼 (fail-closed 허용 목록) */
describe('runtime-env (#246)', () => {
  const saved = process.env.NODE_ENV;
  afterEach(() => {
    if (saved === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = saved;
  });

  // [이름, 값, devLike, misconfigured, label]
  const cases: Array<[string, string | undefined, boolean, boolean, string]> = [
    ['미설정', undefined, false, true, 'production (NODE_ENV unset)'],
    ['빈 문자열', '', false, true, 'production (NODE_ENV unset)'],
    ['production', 'production', false, false, 'production'],
    ['development', 'development', true, false, 'development'],
    ['test', 'test', true, false, 'test'],
    ['오타값 staging', 'staging', false, true, 'production (NODE_ENV=staging)'],
    ['대소문자 Production', 'Production', false, true, 'production (NODE_ENV=Production)'],
    ['앞뒤 공백 " development"', ' development', false, true, 'production (NODE_ENV= development)'],
  ];

  it.each(cases)('T1 %s: 인자로 넘긴 값 판정', (_n, raw, devLike, misconf, label) => {
    expect(isDevLike(raw)).toBe(devLike);
    expect(isNodeEnvMisconfigured(raw)).toBe(misconf);
    expect(runtimeEnvLabel(raw)).toBe(label);
    expect(nodeEnvMisconfiguredWarning(raw) !== null).toBe(misconf);
  });

  it.each(cases)(
    'T1 %s: 기본 인자는 호출 시점의 process.env.NODE_ENV를 읽는다',
    (_n, raw, devLike, misconf, label) => {
      if (raw === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = raw;
      expect(isDevLike()).toBe(devLike);
      expect(isNodeEnvMisconfigured()).toBe(misconf);
      expect(runtimeEnvLabel()).toBe(label);
    },
  );

  it('부팅 경고 문구: 미설정은 unset, 오타값은 그 값을 보여 준다', () => {
    expect(nodeEnvMisconfiguredWarning(undefined)).toBe(
      '[env] NODE_ENV=unset → production 모드로 동작',
    );
    expect(nodeEnvMisconfiguredWarning('staging')).toBe(
      '[env] NODE_ENV=staging → production 모드로 동작',
    );
    expect(nodeEnvMisconfiguredWarning('production')).toBeNull();
    expect(nodeEnvMisconfiguredWarning('development')).toBeNull();
  });

  it('emailForLog: dev·test는 원문, 그 밖에는 maskEmail', () => {
    expect(emailForLog('bowler@gmail.com', 'development')).toBe('bowler@gmail.com');
    expect(emailForLog('bowler@gmail.com', 'test')).toBe('bowler@gmail.com');
    expect(emailForLog('bowler@gmail.com', undefined)).toBe('bo***@gmail.com');
    expect(emailForLog('bowler@gmail.com', 'production')).toBe('bo***@gmail.com');
    expect(emailForLog('bowler@gmail.com', 'staging')).toBe('bo***@gmail.com');
  });

  it('T6 buildEnvFilePaths: 미설정이면 .env.development를 넣지 않는다', () => {
    expect(buildEnvFilePaths(undefined)).toEqual(['.env.local', '.env']);
    expect(buildEnvFilePaths('')).toEqual(['.env.local', '.env']);
    expect(buildEnvFilePaths(undefined).some((p) => p.includes('development'))).toBe(false);
  });

  it('T6 buildEnvFilePaths: development면 .env.development(.local)을 먼저 읽는다', () => {
    expect(buildEnvFilePaths('development')).toEqual([
      '.env.development.local',
      '.env.development',
      '.env.local',
      '.env',
    ]);
  });
});
