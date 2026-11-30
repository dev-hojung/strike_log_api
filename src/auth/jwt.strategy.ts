import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';

/**
 * JWT payload에 실리는 사용자 정보.
 * `sub`은 JWT 표준 subject 클레임으로 user.id(uuid)를 담는다.
 *
 * #124: 토큰 형식이 두 가지다.
 *   - 레거시(옛 앱): `{sub, email}` — `JWT_EXPIRES_IN`(기본 7d), 서버 폐기 불가
 *   - v2(새 앱):     `{sub, email, ver: 2, sid}` — `JWT_ACCESS_EXPIRES_IN_V2`(기본 1h),
 *                    `sid` = auth_sessions.id (refresh 토큰 회전·폐기 기준)
 */
export interface JwtPayload {
  sub: string;
  email: string;
  ver?: number;
  sid?: string;
}

/**
 * 요청에 주입되는 유저 객체. 컨트롤러에서 `@CurrentUser()`로 꺼내 쓴다.
 * `sid`는 v2 토큰일 때만 있다(레거시 토큰이면 undefined).
 */
export interface AuthenticatedUser {
  id: string;
  email: string;
  sid?: string;
}

/** payload → AuthenticatedUser. HTTP 전략과 소켓 게이트웨이가 함께 쓴다. */
export function toAuthenticatedUser(payload: JwtPayload): AuthenticatedUser {
  const user: AuthenticatedUser = { id: payload.sub, email: payload.email };
  if (payload.ver === 2 && typeof payload.sid === 'string' && payload.sid) {
    user.sid = payload.sid;
  }
  return user;
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(configService: ConfigService) {
    const secret = configService.get<string>('JWT_SECRET');
    if (!secret) {
      throw new UnauthorizedException('JWT_SECRET 환경변수가 설정되지 않았습니다.');
    }
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: secret,
    });
  }

  validate(payload: JwtPayload): AuthenticatedUser {
    // Passport가 이 반환값을 `req.user`에 주입.
    return toAuthenticatedUser(payload);
  }
}
