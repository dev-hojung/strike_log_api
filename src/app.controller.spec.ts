import { Test, TestingModule } from '@nestjs/testing';
import type { Response } from 'express';
import { AppController } from './app.controller';
import { AppService } from './app.service';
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
