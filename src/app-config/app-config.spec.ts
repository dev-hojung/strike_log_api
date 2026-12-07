import { INestApplication, Logger } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import request from 'supertest';

import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { JwtStrategy } from '../auth/jwt.strategy';
import { AppConfigController } from './app-config.controller';
import { AppConfigService } from './app-config.service';
import { parseMinBuild } from './app-version-policy';

/** 실제 전역 가드(Throttler + JWT)를 그대로 건 HTTP 계층 테스트 (#174 AC-15~19). */
async function buildApp(env: Record<string, string>): Promise<INestApplication> {
  const mod = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({
        ignoreEnvFile: true,
        ignoreEnvVars: true,
        load: [() => ({ JWT_SECRET: 'app-config-secret', ...env })],
      }),
      PassportModule,
      JwtModule.register({ secret: 'app-config-secret' }),
      ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 100 }]),
    ],
    controllers: [AppConfigController],
    providers: [
      AppConfigService,
      JwtStrategy,
      { provide: APP_GUARD, useClass: ThrottlerGuard },
      { provide: APP_GUARD, useClass: JwtAuthGuard },
    ],
  }).compile();
  const app = mod.createNestApplication();
  await app.init();
  return app;
}

describe('parseMinBuild (#174)', () => {
  it.each([
    [undefined, 0, false],
    ['', 0, false],
    ['  ', 0, false],
    ['0', 0, false],
    ['42', 42, false],
    [' 41 ', 41, false],
    ['1000000', 1_000_000, false],
    ['abc', 0, true],
    ['-5', 0, true],
    ['1.5', 0, true],
    ['99999999', 0, true],
    ['1000001', 0, true],
    ['4e2', 0, true],
    ['0x2A', 0, true],
  ])('%p → value=%p invalid=%p', (raw, value, invalid) => {
    expect(parseMinBuild(raw as string | undefined)).toEqual({ value, invalid });
  });
});

describe('GET /app-config/version (#174)', () => {
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warnSpy.mockRestore());

  // AC-15, AC-16, AC-19
  it('JWT 없이 200, 키는 android/ios.minBuild만, 환경변수 없으면 0, Cache-Control 헤더', async () => {
    const app = await buildApp({});
    try {
      const res = await request(app.getHttpServer()).get('/app-config/version');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ android: { minBuild: 0 }, ios: { minBuild: 0 } });
      expect(Object.keys(res.body).sort()).toEqual(['android', 'ios']);
      expect(Object.keys(res.body.android)).toEqual(['minBuild']);
      expect(Object.keys(res.body.ios)).toEqual(['minBuild']);
      expect(res.headers['cache-control']).toBe('public, max-age=60');
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  // AC-18
  it('APP_MIN_BUILD_ANDROID=42 → android 42, ios 0', async () => {
    const app = await buildApp({ APP_MIN_BUILD_ANDROID: '42' });
    try {
      const res = await request(app.getHttpServer()).get('/app-config/version');
      expect(res.body).toEqual({ android: { minBuild: 42 }, ios: { minBuild: 0 } });
    } finally {
      await app.close();
    }
  });

  // AC-17
  it.each(['abc', '-5', '1.5', '99999999'])(
    'APP_MIN_BUILD_ANDROID=%p → 0, 경고 1회 (요청 여러 번이어도)',
    async (bad) => {
      const app = await buildApp({ APP_MIN_BUILD_ANDROID: bad });
      try {
        const server = app.getHttpServer();
        const r1 = await request(server).get('/app-config/version');
        await request(server).get('/app-config/version');
        expect(r1.body.android.minBuild).toBe(0);
        const calls = warnSpy.mock.calls.filter((c) =>
          String(c[0]).includes('APP_MIN_BUILD_ANDROID'),
        );
        expect(calls).toHaveLength(1);
        // 잘못된 원문 값은 로그에 남기지 않는다
        expect(String(calls[0][0])).not.toContain(bad);
      } finally {
        await app.close();
      }
    },
  );

  it('유효하지 않은 Authorization 헤더가 붙어도 공개 라우트는 200', async () => {
    const app = await buildApp({ APP_MIN_BUILD_IOS: '7' });
    try {
      const res = await request(app.getHttpServer())
        .get('/app-config/version')
        .set('Authorization', 'Bearer garbage');
      expect(res.status).toBe(200);
      expect(res.body.ios.minBuild).toBe(7);
    } finally {
      await app.close();
    }
  });
});
