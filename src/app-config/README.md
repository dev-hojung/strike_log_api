# app-config (#174)

최소 지원 앱 빌드 번호 공개 API. 상세 사용법·올리기/되돌리기 절차는 루트 `README.md`의 "최소 지원 앱 버전" 절 참고.

| 파일 | 역할 |
|---|---|
| `app-version-policy.ts` | 환경변수 → 최소 빌드 번호 파싱(순수 함수, 잘못된 값은 0) |
| `app-config.service.ts` | 시작 시 `APP_MIN_BUILD_ANDROID`·`APP_MIN_BUILD_IOS` 1회 읽기, 잘못된 값이면 경고 1회 |
| `app-config.controller.ts` | `GET /app-config/version` (`@Public`, `Cache-Control: public, max-age=60`) |
| `app-config.spec.ts` | 파싱·HTTP(전역 Throttler/JWT 가드 포함) 테스트 |

응답에는 `android.minBuild`, `ios.minBuild` 외의 값을 넣지 않는다.
