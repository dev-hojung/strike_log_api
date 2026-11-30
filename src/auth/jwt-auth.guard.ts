import { ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import { IS_PUBLIC_KEY } from './public.decorator';

/** 401 응답 본문의 `code` (#124). 앱은 token_expired일 때 refresh를 시도한다. */
export type AuthErrorCode = 'token_expired' | 'token_invalid';

/**
 * jsonwebtoken / passport-jwt 의 실패 info → 401 code.
 * jsonwebtoken의 만료 에러는 name이 'TokenExpiredError'다.
 */
export function authErrorCode(info: unknown): AuthErrorCode {
  if (info && typeof info === 'object' && (info as { name?: string }).name === 'TokenExpiredError') {
    return 'token_expired';
  }
  return 'token_invalid';
}

/** 401 본문: `{ statusCode: 401, message, code }` */
export function authUnauthorized(code: AuthErrorCode): UnauthorizedException {
  return new UnauthorizedException({
    statusCode: 401,
    message: code === 'token_expired' ? '인증이 만료되었습니다.' : 'Unauthorized',
    code,
  });
}

/**
 * 기본값이 "인증 필요"가 되도록 전역 적용되는 JWT 가드.
 * `@Public()` 데코레이터가 붙은 핸들러/컨트롤러는 통과시킨다.
 */
@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  constructor(private readonly reflector: Reflector) {
    super();
  }

  canActivate(context: ExecutionContext) {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;
    return super.canActivate(context);
  }

  /** 401 본문에 만료/그 밖의 실패를 구분하는 `code`를 싣는다. */
  handleRequest<TUser = unknown>(err: unknown, user: TUser, info: unknown): TUser {
    if (err || !user) {
      throw authUnauthorized(authErrorCode(info ?? err));
    }
    return user;
  }
}
