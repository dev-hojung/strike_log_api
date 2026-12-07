import { INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import request from 'supertest';
import { EmailController } from '../email/email.controller';
import { EmailService } from '../email/email.service';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

/**
 * #171 AC-18: 가입·OTP 경로의 IP rate limit이 실제 HTTP 요청에서 걸리는지 확인한다.
 *
 * - DB·외부 서비스 없이 컨트롤러 + ThrottlerGuard만 띄운다(서비스는 모의). 운영 서버 기동이 아니다.
 * - ThrottlerModule 설정은 app.module.ts와 같은 값, `trust proxy 1`은 main.ts와 같은 값이다.
 *   (값이 바뀌면 이 테스트도 같이 고칠 것)
 * - X-Forwarded-For로 클라이언트 IP를 바꿔, 프록시(Railway) 뒤에서도 실제 클라이언트 IP별로 센다는 것을 본다.
 */
describe('가입·OTP rate limit (#171 AC-18)', () => {
  let app: INestApplication;
  const usersService = { signup: jest.fn(async () => ({ ok: true })) };
  const emailService = { verifyOtp: jest.fn(async () => false) };

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ThrottlerModule.forRoot([
          { name: 'default', ttl: 60_000, limit: 100 },
          { name: 'long', ttl: 3_600_000, limit: 1000 },
        ]),
      ],
      controllers: [UsersController, EmailController],
      providers: [
        { provide: UsersService, useValue: usersService },
        { provide: EmailService, useValue: emailService },
        { provide: APP_GUARD, useClass: ThrottlerGuard },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.getHttpAdapter().getInstance().set('trust proxy', 1);
    await app.init();
  });

  afterEach(async () => {
    await app.close();
    jest.clearAllMocks();
  });

  const signup = (ip: string) =>
    request(app.getHttpServer())
      .post('/users/signup')
      .set('X-Forwarded-For', ip)
      .send({ email: 'a@example.com', password: 'password123', code: '123456' });

  it('signup: 같은 IP 1시간 5회까지 통과, 6번째는 429이고 서비스는 호출되지 않는다', async () => {
    for (let i = 0; i < 5; i++) {
      expect((await signup('203.0.113.1')).status).toBe(201);
    }
    const sixth = await signup('203.0.113.1');
    expect(sixth.status).toBe(429);
    expect(usersService.signup).toHaveBeenCalledTimes(5);
  });

  it('signup: 프록시 뒤 다른 클라이언트 IP(X-Forwarded-For)는 따로 센다', async () => {
    for (let i = 0; i < 6; i++) await signup('203.0.113.1');
    expect((await signup('198.51.100.7')).status).toBe(201);
  });

  it('verify-otp: 같은 IP 60초 5회까지, 6번째는 429', async () => {
    const verify = () =>
      request(app.getHttpServer())
        .post('/email/verify-otp')
        .set('X-Forwarded-For', '203.0.113.9')
        .send({ email: 'a@example.com', code: '000000' });
    for (let i = 0; i < 5; i++) {
      expect((await verify()).status).toBe(400); // 오답 → 400
    }
    expect((await verify()).status).toBe(429);
    expect(emailService.verifyOtp).toHaveBeenCalledTimes(5);
  });
});
