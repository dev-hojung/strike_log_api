import { Body, Controller, Headers, HttpCode, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiBody, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from './public.decorator';
import { CurrentUser } from './current-user.decorator';
import type { AuthenticatedUser } from './jwt.strategy';
import { AuthSessionService } from './auth-session.service';
import type { TokenPair } from './auth-session.service';
import {
  AUTH_VERSION_HEADER,
  CLIENT_PLATFORM_HEADER,
  isAuthV2,
  normalizePlatform,
} from './auth-tokens';

const refreshBody = {
  schema: {
    type: 'object',
    required: ['refresh_token'],
    properties: { refresh_token: { type: 'string' } },
  },
};

/** Authorization: Bearer <token> → <token> */
function bearer(header: string | undefined): string | null {
  if (!header || typeof header !== 'string') return null;
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  return m ? m[1].trim() : null;
}

/**
 * refresh 토큰 엔드포인트 (#124). 새 앱(`X-Auth-Version: 2`)만 사용한다.
 * 실패 응답은 사유와 상관없이 401 `{code:'refresh_invalid'}` 하나로 돌려준다.
 */
@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly sessions: AuthSessionService) {}

  @ApiOperation({ summary: 'refresh 토큰 회전 → 새 access/refresh 발급' })
  @ApiBody(refreshBody)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Public()
  @Post('refresh')
  @HttpCode(200)
  refresh(@Body() body: { refresh_token?: unknown }): Promise<TokenPair> {
    return this.sessions.refresh(body?.refresh_token);
  }

  @ApiOperation({ summary: '레거시(7일) 토큰을 refresh 세션으로 1회 교환' })
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('upgrade')
  @HttpCode(200)
  upgrade(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('authorization') authorization: string | undefined,
    @Headers(AUTH_VERSION_HEADER) authVersion: string | undefined,
    @Headers(CLIENT_PLATFORM_HEADER) platform: string | undefined,
  ): Promise<TokenPair> {
    return this.sessions.upgradeLegacy(user, bearer(authorization), {
      authV2: isAuthV2(authVersion),
      platform: normalizePlatform(platform),
    });
  }

  @ApiOperation({ summary: '현재 기기 세션 폐기 (멱등, 항상 200)' })
  @ApiBody(refreshBody)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Public()
  @Post('logout')
  @HttpCode(200)
  async logout(@Body() body: { refresh_token?: unknown }): Promise<{ ok: true }> {
    await this.sessions.logout(body?.refresh_token);
    return { ok: true };
  }
}
