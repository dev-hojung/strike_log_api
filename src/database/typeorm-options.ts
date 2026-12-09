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
 */
export function buildTypeOrmOptions(
  configService: ConfigService,
  srcDir: string = join(__dirname, '..'),
): TypeOrmModuleOptions {
  const devLike = isDevLike(configService.get<string>('NODE_ENV'));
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
    migrationsRun: true,
    logging: devLike ? ['error', 'warn', 'schema'] : ['error', 'warn'],
  };
}
