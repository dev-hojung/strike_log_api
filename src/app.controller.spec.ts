import { Controller, Get, INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test, TestingModule } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import type { Response } from 'express';
import request from 'supertest';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { JwtAuthGuard } from './auth/jwt-auth.guard';
import { JwtStrategy } from './auth/jwt.strategy';
import { IS_PUBLIC_KEY } from './auth/public.decorator';
import {
  isPrivacyRedirectEnabled,
  PRIVACY_POLICY_HTML,
  PRIVACY_POLICY_URL,
} from './legal/privacy-policy.html';

/** express Response의 필요한 부분만 흉내 낸다. */
class FakeResponse {
  statusCode = 0;
  headers: Record<string, string> = {};
  body: unknown = undefined;
  redirectedTo: { status: number; url: string } | undefined = undefined;

  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  set(name: string, value: string): this {
    this.headers[name.toLowerCase()] = value;
    return this;
  }

  send(body: unknown): this {
    this.body = body;
    return this;
  }

  redirect(status: number, url: string): void {
    this.redirectedTo = { status, url };
  }
}

const fakeResponse = () => new FakeResponse();

describe('AppController', () => {
  let appController: AppController;
  const original = process.env.PRIVACY_POLICY_REDIRECT;

  beforeEach(async () => {
    const app: TestingModule = await Test.createTestingModule({
      controllers: [AppController],
      providers: [AppService],
    }).compile();

    appController = app.get<AppController>(AppController);
  });

  afterEach(() => {
    if (original === undefined) delete process.env.PRIVACY_POLICY_REDIRECT;
    else process.env.PRIVACY_POLICY_REDIRECT = original;
  });

  describe('root', () => {
    it('should return "Hello World!"', () => {
      expect(appController.getHello()).toBe('Hello World!');
    });
  });

  describe('GET /privacy (#132)', () => {
    it('스위치가 켜져 있으면 기준 문서로 302 리다이렉트한다', () => {
      process.env.PRIVACY_POLICY_REDIRECT = 'true';
      const res = fakeResponse();
      appController.privacy(res as unknown as Response);
      expect(res.redirectedTo).toEqual({
        status: 302,
        url: 'https://dev-hojung.github.io/app-policies/strike-log/privacy/',
      });
      expect(res.redirectedTo?.url).toBe(PRIVACY_POLICY_URL);
      expect(res.body).toBeUndefined();
    });

    it('스위치가 꺼져 있으면 기존 HTML을 200 text/html로 그대로 반환한다', () => {
      delete process.env.PRIVACY_POLICY_REDIRECT;
      const res = fakeResponse();
      appController.privacy(res as unknown as Response);
      expect(res.redirectedTo).toBeUndefined();
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
      expect(res.body).toBe(PRIVACY_POLICY_HTML);
    });

    it('인증 없이 접근할 수 있다(@Public)', () => {
      const isPublic = Reflect.getMetadata(
        IS_PUBLIC_KEY,
        AppController.prototype.privacy,
      );
      expect(isPublic).toBe(true);
    });

    it('스위치는 정확히 true일 때만 켜진다', () => {
      expect(isPrivacyRedirectEnabled({})).toBe(false);
      expect(isPrivacyRedirectEnabled({ PRIVACY_POLICY_REDIRECT: '' })).toBe(
        false,
      );
      expect(
        isPrivacyRedirectEnabled({ PRIVACY_POLICY_REDIRECT: 'false' }),
      ).toBe(false);
      expect(isPrivacyRedirectEnabled({ PRIVACY_POLICY_REDIRECT: '1' })).toBe(
        false,
      );
      expect(
        isPrivacyRedirectEnabled({ PRIVACY_POLICY_REDIRECT: ' TRUE ' }),
      ).toBe(true);
    });
  });
});

/** AdMob app-ads.txt에 있어야 하는 줄 (#322). 바뀌면 광고 인벤토리 인증이 끊긴다. */
const APP_ADS_LINE =
  'google.com, pub-2629679506425191, DIRECT, f08c47fec0942fa0';

/** 대조군: @Public 없는 라우트. 전역 JwtAuthGuard가 실제로 켜져 있음을 증명한다. */
@Controller()
class GuardProbeController {
  @Get('__guard_probe')
  probe(): string {
    return 'should-not-reach';
  }
}

/** 운영과 같은 전역 가드(Throttler + JWT)를 건 HTTP 계층 앱 (app-config.spec.ts 패턴). */
async function buildHttpApp(): Promise<INestApplication> {
  const mod = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({
        ignoreEnvFile: true,
        ignoreEnvVars: true,
        load: [() => ({ JWT_SECRET: 'app-ads-test-secret' })],
      }),
      PassportModule,
      JwtModule.register({ secret: 'app-ads-test-secret' }),
      ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 100 }]),
    ],
    controllers: [AppController, GuardProbeController],
    providers: [
      AppService,
      JwtStrategy,
      { provide: APP_GUARD, useClass: ThrottlerGuard },
      { provide: APP_GUARD, useClass: JwtAuthGuard },
    ],
  }).compile();
  const app = mod.createNestApplication();
  await app.init();
  return app;
}

describe('GET /app-ads.txt (#322)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await buildHttpApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('인증 없이 200, Content-Type text/plain, pub ID 줄이 정확히 있다', async () => {
    const res = await request(app.getHttpServer()).get('/app-ads.txt');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/plain/);
    const lines = res.text.split(/\r?\n/).map((l) => l.trim());
    expect(lines).toContain(APP_ADS_LINE);
    expect(res.text).not.toMatch(/<html/i);
  });

  it('잘못된 Authorization 헤더가 붙어도 200 (크롤러 차단 회귀 방지)', async () => {
    const res = await request(app.getHttpServer())
      .get('/app-ads.txt')
      .set('Authorization', 'Bearer garbage');
    expect(res.status).toBe(200);
    expect(res.text.split(/\r?\n/)).toContain(APP_ADS_LINE);
  });

  it('대조군: 같은 앱에서 @Public 없는 라우트는 401 (가드가 실제로 동작)', async () => {
    const res = await request(app.getHttpServer()).get('/__guard_probe');
    expect(res.status).toBe(401);
  });

  it('@Public 메타데이터가 true다', () => {
    expect(
      Reflect.getMetadata(IS_PUBLIC_KEY, AppController.prototype.appAdsTxt),
    ).toBe(true);
  });
});
