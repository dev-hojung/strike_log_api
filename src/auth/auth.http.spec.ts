import { Controller, Get, INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import request from 'supertest';
import { AuthController } from './auth.controller';
import { AuthSessionService } from './auth-session.service';
import { CurrentUser } from './current-user.decorator';
import { JwtAuthGuard } from './jwt-auth.guard';
import { JwtStrategy } from './jwt.strategy';
import type { AuthenticatedUser } from './jwt.strategy';

@Controller('probe')
class ProbeController {
  @Get()
  me(@CurrentUser() user: AuthenticatedUser) {
    return user;
  }
}

/**
 * HTTP 계층 검증 (#124): 전역 가드의 401 code, 레거시/v2 토큰 통과,
 * /auth/* 라우팅·헤더 전달, refresh rate limit.
 */
describe('Auth HTTP (#124)', () => {
  let app: INestApplication;
  let jwt: JwtService;
  const sessions = {
    refresh: jest.fn(),
    upgradeLegacy: jest.fn(),
    logout: jest.fn(),
  };

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          ignoreEnvFile: true,
          load: [() => ({ JWT_SECRET: 'http-secret' })],
        }),
        PassportModule,
        JwtModule.register({ secret: 'http-secret' }),
        ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 100 }]),
      ],
      controllers: [AuthController, ProbeController],
      providers: [
        JwtStrategy,
        { provide: AuthSessionService, useValue: sessions },
        { provide: APP_GUARD, useClass: ThrottlerGuard },
        { provide: APP_GUARD, useClass: JwtAuthGuard },
      ],
    }).compile();
    app = mod.createNestApplication();
    await app.init();
    jwt = mod.get(JwtService);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => jest.clearAllMocks());

  // AC-S3
  it('레거시 토큰과 v2 토큰 모두 보호 API를 통과한다', async () => {
    const legacy = jwt.sign({ sub: 'u1', email: 'a@b.c' }, { expiresIn: '7d' });
    const v2 = jwt.sign({ sub: 'u1', email: 'a@b.c', ver: 2, sid: 's-1' }, { expiresIn: 3600 });
    const r1 = await request(app.getHttpServer()).get('/probe').set('Authorization', `Bearer ${legacy}`);
    expect(r1.status).toBe(200);
    expect(r1.body).toEqual({ id: 'u1', email: 'a@b.c' });
    const r2 = await request(app.getHttpServer()).get('/probe').set('Authorization', `Bearer ${v2}`);
    expect(r2.status).toBe(200);
    expect(r2.body).toEqual({ id: 'u1', email: 'a@b.c', sid: 's-1' });
  });

  // AC-S4
  it('만료 토큰 → 401 token_expired, 위조·누락 → 401 token_invalid', async () => {
    const expired = jwt.sign(
      { sub: 'u1', email: 'a@b.c', exp: Math.floor(Date.now() / 1000) - 10 },
    );
    const forged = new JwtService({ secret: 'other' }).sign({ sub: 'u1', email: 'a@b.c' });
    const e = await request(app.getHttpServer()).get('/probe').set('Authorization', `Bearer ${expired}`);
    expect(e.status).toBe(401);
    expect(e.body.code).toBe('token_expired');
    const f = await request(app.getHttpServer()).get('/probe').set('Authorization', `Bearer ${forged}`);
    expect(f.status).toBe(401);
    expect(f.body.code).toBe('token_invalid');
    const n = await request(app.getHttpServer()).get('/probe');
    expect(n.status).toBe(401);
    expect(n.body.code).toBe('token_invalid');
  });

  it('/auth/upgrade 는 인증 필요, 레거시 원문·헤더를 서비스에 넘긴다', async () => {
    sessions.upgradeLegacy.mockResolvedValue({ access_token: 'a', refresh_token: 'r' });
    const legacy = jwt.sign({ sub: 'u1', email: 'a@b.c' }, { expiresIn: '7d' });
    const res = await request(app.getHttpServer())
      .post('/auth/upgrade')
      .set('Authorization', `Bearer ${legacy}`)
      .set('X-Auth-Version', '2')
      .set('X-Client-Platform', 'android');
    expect(res.status).toBe(200);
    expect(sessions.upgradeLegacy).toHaveBeenCalledWith(
      { id: 'u1', email: 'a@b.c' },
      legacy,
      { authV2: true, platform: 'android' },
    );
    const noAuth = await request(app.getHttpServer()).post('/auth/upgrade');
    expect(noAuth.status).toBe(401);
  });

  it('/auth/logout 은 공개·200', async () => {
    sessions.logout.mockResolvedValue(undefined);
    const res = await request(app.getHttpServer())
      .post('/auth/logout')
      .send({ refresh_token: 'whatever' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  // AC-S17 (마지막에 실행: rate limit 카운터를 소진한다)
  it('/auth/refresh 는 공개, IP당 분당 21번째 요청은 429', async () => {
    sessions.refresh.mockResolvedValue({ access_token: 'a', refresh_token: 'r' });
    const statuses: number[] = [];
    for (let i = 0; i < 21; i++) {
      const r = await request(app.getHttpServer())
        .post('/auth/refresh')
        .send({ refresh_token: 'r'.repeat(43) });
      statuses.push(r.status);
    }
    expect(statuses.slice(0, 20).every((s) => s === 200)).toBe(true);
    expect(statuses[20]).toBe(429);
  });
});
