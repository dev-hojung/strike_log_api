import { Controller, Get, Header } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';

import { Public } from '../auth/public.decorator';
import { AppConfigService } from './app-config.service';

@ApiTags('app-config')
@Controller('app-config')
export class AppConfigController {
  constructor(private readonly service: AppConfigService) {}

  @Public()
  @ApiOperation({
    summary: '최소 지원 앱 빌드 번호 (#174)',
    description:
      '로그인 전에도 호출 가능. 앱 빌드 번호(Android versionCode)가 minBuild보다 낮으면 앱이 강제 업데이트 화면을 띄운다. ' +
      '값은 환경변수 APP_MIN_BUILD_ANDROID / APP_MIN_BUILD_IOS (없거나 잘못되면 0 = 강제 안 함).',
  })
  @ApiOkResponse({
    schema: {
      example: { android: { minBuild: 0 }, ios: { minBuild: 0 } },
    },
  })
  @Header('Cache-Control', 'public, max-age=60')
  @Get('version')
  getVersion() {
    return this.service.getVersionPolicy();
  }
}
