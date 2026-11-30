import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule, JwtModuleOptions } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { TypeOrmModule } from '@nestjs/typeorm';
import { JwtStrategy } from './jwt.strategy';
import { AuthSession } from './entities/auth-session.entity';
import { AuthSessionService } from './auth-session.service';
import { AuthController } from './auth.controller';
import { User } from '../users/entities/user.entity';

/**
 * JWT 전략을 등록하고, 다른 모듈에서 `JwtService`를 주입받을 수 있도록 JwtModule을 재익스포트한다.
 *
 * 환경변수 (README 참고):
 *   JWT_SECRET                 — 서명/검증 시크릿 (필수)
 *   JWT_EXPIRES_IN             — 레거시(옛 앱) 액세스 토큰 유효기간 (기본 7d). 줄이지 않는다.
 *   JWT_ACCESS_EXPIRES_IN_V2   — v2 액세스 토큰 유효기간 (기본 1h)
 *   REFRESH_IDLE_DAYS          — refresh 유휴 만료 (기본 60)
 *   REFRESH_ABSOLUTE_DAYS      — refresh 절대 만료 (기본 365)
 *   REFRESH_REUSE_INTERVAL_SEC — 직전 토큰 재시도 허용 창 (기본 60)
 *   AUTH_MAX_SESSIONS_PER_USER — 사용자당 활성 세션 상한 (기본 10)
 */
@Module({
  imports: [
    PassportModule.register({ defaultStrategy: 'jwt' }),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService): JwtModuleOptions => ({
        secret: config.get<string>('JWT_SECRET'),
        signOptions: {
          // `expiresIn`은 ms 문자열("7d", "1h") 또는 숫자(초) 허용.
          // @types/ms의 리터럴 타입을 만족시키려면 타입 단언 필요.
          // 레거시 토큰 기본값. v2 토큰은 AuthSessionService가 sign 옵션으로 덮어쓴다.
          expiresIn: (config.get<string>('JWT_EXPIRES_IN') ?? '7d') as unknown as number,
        },
      }),
    }),
    TypeOrmModule.forFeature([AuthSession, User]),
  ],
  controllers: [AuthController],
  providers: [JwtStrategy, AuthSessionService],
  exports: [JwtModule, PassportModule, AuthSessionService],
})
export class AuthModule {}
