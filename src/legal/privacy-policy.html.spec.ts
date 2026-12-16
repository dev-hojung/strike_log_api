import {
  PRIVACY_POLICY_EFFECTIVE_DATE,
  PRIVACY_POLICY_HTML,
} from './privacy-policy.html';

/** 과도기용 서버 방침 문구 회귀 방지 (#349, #390). */
describe('PRIVACY_POLICY_HTML', () => {
  const sdkDiagnostics =
    'Google 모바일 광고 SDK가 광고 운영·개선을 위해 진단 정보(충돌·성능 정보 등)를 수집할 수 있습니다.';

  const count = (needle: string) => PRIVACY_POLICY_HTML.split(needle).length - 1;

  it('광고 SDK 진단 정보 수집을 1항에 한 번 고지한다', () => {
    expect(count(sdkDiagnostics)).toBe(1);
  });

  it('AdMob 위탁 항목에 진단 정보 수집이 들어 있다', () => {
    expect(PRIVACY_POLICY_HTML).toContain(
      '<li>Google LLC (AdMob) — 광고 게재, 광고 식별자 처리 및 광고 SDK 진단 정보 수집</li>',
    );
  });

  it('삭제한 오류 진단 수탁사(Sentry)가 다시 나오지 않는다', () => {
    expect(PRIVACY_POLICY_HTML).not.toMatch(/sentry|Functional Software/i);
  });

  it('시행일 상수는 바꾸지 않는다', () => {
    expect(PRIVACY_POLICY_EFFECTIVE_DATE).toBe('2026-05-22');
  });
});
