import { ConfigService } from '@nestjs/config';
import { buildTypeOrmOptions } from './typeorm-options';

/** #246 T2: synchronize·schema 로그는 development·test에서만 */
describe('buildTypeOrmOptions (#246)', () => {
  const make = (env: Record<string, string | undefined>) =>
    ({
      get: (key: string, def?: unknown) => (env[key] !== undefined ? env[key] : def),
    }) as unknown as ConfigService;

  const cases: Array<[string, string | undefined, boolean]> = [
    ['미설정', undefined, false],
    ['production', 'production', false],
    ['development', 'development', true],
    ['test', 'test', true],
    ['오타값 prod', 'prod', false],
  ];

  it.each(cases)('NODE_ENV=%s + TYPEORM_SYNCHRONIZE=true', (_n, nodeEnv, devLike) => {
    const o = buildTypeOrmOptions(make({ NODE_ENV: nodeEnv, TYPEORM_SYNCHRONIZE: 'true' }), '/x');
    expect(o.synchronize).toBe(devLike);
    expect(o.logging).toEqual(devLike ? ['error', 'warn', 'schema'] : ['error', 'warn']);
  });

  it('development여도 TYPEORM_SYNCHRONIZE가 정확히 true가 아니면 synchronize는 false', () => {
    expect(buildTypeOrmOptions(make({ NODE_ENV: 'development' }), '/x').synchronize).toBe(false);
    expect(
      buildTypeOrmOptions(make({ NODE_ENV: 'development', TYPEORM_SYNCHRONIZE: 'TRUE' }), '/x')
        .synchronize,
    ).toBe(false);
  });

  it('그 밖의 옵션은 이전과 같다 (migrationsRun·테이블명·경로·기본 접속값)', () => {
    const o = buildTypeOrmOptions(make({}), '/src') as unknown as Record<string, unknown>;
    expect(o).toMatchObject({
      type: 'mysql',
      host: 'localhost',
      port: 3306,
      username: 'root',
      password: '',
      database: 'strike_log',
      entities: ['/src/**/*.entity{.ts,.js}'],
      migrations: ['/src/migrations/*{.ts,.js}'],
      migrationsTableName: 'typeorm_migrations',
      migrationsRun: true,
    });
  });
});
