import { Controller, Get, Header, Res } from '@nestjs/common';
import type { Response } from 'express';
import { AppService } from './app.service';
import { Public } from './auth/public.decorator';
import {
  isPrivacyRedirectEnabled,
  PRIVACY_POLICY_HTML,
  PRIVACY_POLICY_URL,
} from './legal/privacy-policy.html';

@Controller()
export class AppController {
  constructor(private readonly appService: AppService) {}

  @Public()
  @Get()
  getHello(): string {
    return this.appService.getHello();
  }

  /**
   * 개인정보처리방침 공개 URL (#132).
   * 기준 문서는 app-policies(`PRIVACY_POLICY_URL`)다. 스위치
   * `PRIVACY_POLICY_REDIRECT=true`면 302로 넘기고, 꺼져 있으면 과도기용 HTML을 반환한다.
   */
  @Public()
  @Get('privacy')
  privacy(@Res() res: Response): void {
    if (isPrivacyRedirectEnabled()) {
      res.redirect(302, PRIVACY_POLICY_URL);
      return;
    }
    res
      .status(200)
      .set('Content-Type', 'text/html; charset=utf-8')
      .send(PRIVACY_POLICY_HTML);
  }

  /**
   * AdMob app-ads.txt (광고 인벤토리 인증). 도메인 루트로 제공해야 한다.
   * AdMob이 스토어 등록정보의 개발자 웹사이트 도메인에서 이 파일을 크롤링한다.
   */
  @Public()
  @Get('app-ads.txt')
  @Header('Content-Type', 'text/plain; charset=utf-8')
  appAdsTxt(): string {
    return 'google.com, pub-2629679506425191, DIRECT, f08c47fec0942fa0\n';
  }

  @Public()
  @Get('health')
  health() {
    return { status: 'ok', timestamp: new Date().toISOString() };
  }
}
