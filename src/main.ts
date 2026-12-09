import * as dotenv from 'dotenv';
dotenv.config();

// FCM(googleapis.com) outbound 시 일부 네트워크에서 IPv6가 ETIMEDOUT으로 떨어진다.
// Node 20+의 Happy Eyeballs(autoSelectFamily=true)가 IPv4/IPv6를 병렬로 붙어서
// IPv6 timeout이 AggregateError에 같이 묶여 Firebase Admin 호출 전체가 실패함.
// IPv4 우선 + 자동 패밀리 선택 해제로 IPv4 단일 경로로 강제.
import * as dns from 'node:dns';
import * as net from 'node:net';
dns.setDefaultResultOrder('ipv4first');
// Node 20.0 도입, 20.5에서 setDefaultAutoSelectFamily 추가
if (typeof (net as any).setDefaultAutoSelectFamily === 'function') {
  (net as any).setDefaultAutoSelectFamily(false);
}

import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { json, urlencoded } from 'express';
import { AppModule } from './app.module';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { DataSource } from 'typeorm';
import {
  isDevLike,
  nodeEnvMisconfiguredWarning,
  runtimeEnvLabel,
} from './common/runtime-env';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  // Flutter 앱 또는 외부 클라이언트와의 연동을 위해 CORS를 활성화합니다.
  app.enableCors();

  // Railway 등 리버스 프록시 뒤에서 동작하므로 X-Forwarded-For를 신뢰하도록 설정.
  // 이게 없으면 rate limit(ThrottlerGuard)이 프록시 IP 하나로 전체 트래픽을 집계해
  // 모든 사용자가 함께 차단되거나 제한이 무의미해진다. (1 = 프록시 1홉 신뢰)
  app.getHttpAdapter().getInstance().set('trust proxy', 1);

  // 글로벌 ValidationPipe는 class-validator 의존 추가 + 모든 DTO 데코레이터 정리 후 도입 예정.
  // 현재는 updateProfile 화이트리스트 등 서비스 레이어에서 개별 방어함.

  // 프로필 이미지를 base64 Data URI로 전송하므로 기본 100KB 한도를 확장.
  // 클라 측에서도 350KB 한도(maxDataUriLength)로 차단하지만, 응답 조회 본문이 큰 경우를 대비해 여유.
  app.use(json({ limit: '10mb' }));
  app.use(urlencoded({ extended: true, limit: '10mb' }));

  // [DEBUG] 인입 요청 로그 (메서드/경로/상태/소요시간). 진단 끝나면 제거 가능.
  const httpLogger = new Logger('HTTP');
  app.use((req: any, res: any, next: any) => {
    const start = Date.now();
    res.on('finish', () => {
      httpLogger.log(`${req.method} ${req.originalUrl} → ${res.statusCode} (${Date.now() - start}ms)`);
    });
    next();
  });

  // Swagger(/api, /api-json, /api-yaml)는 development·test에서만 연다 (fail-closed 허용 목록).
  // NODE_ENV가 없거나 production·그 밖의 값이면 등록하지 않아 404가 된다. 판정은 공통 헬퍼(#246).
  const rawNodeEnv = process.env.NODE_ENV;
  const swaggerEnabled = isDevLike(rawNodeEnv);
  if (swaggerEnabled) {
    const config = new DocumentBuilder()
      .setTitle('Strike Log API')
      .setDescription('볼링 클럽 관리 API')
      .setVersion('1.0')
      .addBearerAuth(
        {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          in: 'header',
        },
        'access-token',
      )
      .build();
    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api', app, document);
  }

  const port = process.env.PORT || 3001;
  // 실제 동작 모드 표시. NODE_ENV가 없거나 오타값이면 'production (NODE_ENV unset|=값)'으로 표시하고
  // 경고 1줄을 남긴다. 서버는 멈추지 않고 운영 모드로 뜬다 (#246, 기동 실패 대신 fail-closed).
  const envWarning = nodeEnvMisconfiguredWarning(rawNodeEnv);
  if (envWarning) console.warn(envWarning);
  // 호스트 인자를 명시하지 않아 Node가 IPv4+IPv6 듀얼스택으로 listen하도록 한다 (Railway 호환).
  await app.listen(port);
  console.log(`[${runtimeEnvLabel(rawNodeEnv)}] Application is running on port ${port}`);
  console.log(
    swaggerEnabled ? 'Swagger UI: /api' : `Swagger: disabled (NODE_ENV=${rawNodeEnv ?? 'unset'})`,
  );

  // 운영 logging=['error','warn']이라 마이그레이션 성공 로그가 없으므로 마지막 적용분 1줄을 남긴다.
  // 조회 실패는 여기서 삼켜 서버를 계속 띄운다 (아래 bootstrap catch로 넘기지 않음).
  try {
    const rows = await app
      .get(DataSource)
      .query('SELECT name FROM typeorm_migrations ORDER BY timestamp DESC LIMIT 1');
    console.log(`[migrations] last=${rows[0]?.name ?? 'none'}`);
  } catch (err) {
    console.warn('[migrations] last=unknown', (err as Error)?.message);
  }
}
// DB 연결·마이그레이션 실패는 NestFactory.create 안(ExceptionsZone)에서 이미 exit 1로 끝난다.
// 여기서는 create 이후 실패(listen 포트 충돌, 라이프사이클 훅, Swagger(dev·test만) 등)를 잡는다.
// DB 풀·cron 핸들이 열려 있어 exitCode만으로는 끝나지 않을 수 있으므로 exit(1)로 종료한다.
bootstrap().catch((err) => {
  console.error('Error starting server', err);
  process.exit(1);
});
