import { ConfigService } from '@nestjs/config';
import { join } from 'path';
import { TypeOrmModuleOptions } from '@nestjs/typeorm';
import { isDevLike } from '../common/runtime-env';

/**
 * 앱 런타임용 TypeORM 옵션 (#246에서 app.module.ts의 useFactory를 순수 함수로 분리).
 *
 * - synchronize: NODE_ENV가 development·test(isDevLike)이고 TYPEORM_SYNCHRONIZE=true일 때만 켠다.
 *   NODE_ENV가 없거나 production·그 밖의 값이면 항상 false (fail-closed, 운영 스키마 보호).
 * - logging: dev-like일 때만 'schema'를 더한다.
 * - 그 밖의 옵션(host·migrationsRun 등)은 #246 이전과 같다.
 * - overrides: Cron 러너(#564)가 migrationsRun=false·작은 poolSize로 띄울 때 쓴다. API는 넘기지 않는다.
 * - DB_POOL_IDLE_TIMEOUT_MS(#564, 선택): 양의 정수면 유휴 연결을 그 시간 뒤 모두 닫는다
 *   (mysql2 `maxIdle: 0` + `idleTimeout`). Railway Serverless는 열린 DB 연결도 활동으로 볼 수 있어
 *   잠자기를 켤 때 설정을 권장한다. 미설정이면 #564 이전과 같다(mysql2 기본: 유휴 연결 유지, 타이머 없음).
 *   docs/scheduler-idle-check.md 참고.
 */
export function buildTypeOrmOptions(
  configService: ConfigService,
  srcDir: string = join(__dirname, '..'),
  overrides: { migrationsRun?: boolean; poolSize?: number } = {},
): TypeOrmModuleOptions {
  const devLike = isDevLike(configService.get<string>('NODE_ENV'));
  const idleTimeoutMs = parsePositiveInt(configService.get<string>('DB_POOL_IDLE_TIMEOUT_MS'));
  return {
    type: 'mysql',
    host: configService.get<string>('MYSQLHOST', 'localhost'),
    port: configService.get<number>('MYSQLPORT', 3306),
    username: configService.get<string>('MYSQLUSER', 'root'),
    password: configService.get<string>('MYSQLPASSWORD', ''),
    database: configService.get<string>('MYSQLDATABASE', 'strike_log'),
    entities: [srcDir + '/**/*.entity{.ts,.js}'],
    migrations: [srcDir + '/migrations/*{.ts,.js}'],
    migrationsTableName: 'typeorm_migrations',
    // 운영에서는 절대 synchronize 금지. development·test에서 TYPEORM_SYNCHRONIZE=true일 때만 활성.
    synchronize: devLike && configService.get<string>('TYPEORM_SYNCHRONIZE') === 'true',
    migrationsRun: overrides.migrationsRun ?? true,
    ...(overrides.poolSize ? { poolSize: overrides.poolSize } : {}),
    ...(idleTimeoutMs ? { extra: { maxIdle: 0, idleTimeout: idleTimeoutMs } } : {}),
    logging: devLike ? ['error', 'warn', 'schema'] : ['error', 'warn'],
  };
}

function parsePositiveInt(raw: string | number | undefined): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}
