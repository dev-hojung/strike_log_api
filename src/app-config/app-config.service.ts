import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { AppVersionPolicy, parseMinBuild } from './app-version-policy';

/**
 * 최소 지원 앱 빌드 번호를 서버 시작 시 한 번 읽어 둔다.
 * 값을 바꾸려면 환경변수 변경 후 재시작(Railway는 변수 변경 시 재배포)이 필요하다.
 */
@Injectable()
export class AppConfigService {
  private readonly logger = new Logger(AppConfigService.name);
  private readonly policy: AppVersionPolicy;

  constructor(config: ConfigService) {
    this.policy = {
      android: { minBuild: this.read(config, 'APP_MIN_BUILD_ANDROID') },
      ios: { minBuild: this.read(config, 'APP_MIN_BUILD_IOS') },
    };
  }

  private read(config: ConfigService, key: string): number {
    const parsed = parseMinBuild(config.get<string>(key));
    if (parsed.invalid) {
      // 값 자체는 로그에 남기지 않는다(형식 오류 사실만).
      this.logger.warn(
        `${key} is not an integer in 0..1000000 — falling back to 0 (no forced update)`,
      );
    }
    return parsed.value;
  }

  /** 응답용 복사본. 정해진 키 외에는 내보내지 않는다. */
  getVersionPolicy(): AppVersionPolicy {
    return {
      android: { minBuild: this.policy.android.minBuild },
      ios: { minBuild: this.policy.ios.minBuild },
    };
  }
}
