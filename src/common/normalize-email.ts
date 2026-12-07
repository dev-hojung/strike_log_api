/**
 * 이메일 비교·저장용 정규화: 앞뒤 공백 제거 + 소문자. (#170)
 *
 * users.email 컬럼은 utf8mb4_0900_ai_ci(대소문자 무시, NO PAD)라서
 * 대소문자는 DB가 이미 같은 값으로 보지만, 끝 공백은 다른 값으로 본다.
 * 가입·로그인·OTP 경로가 모두 같은 형태로 조회·저장하도록 이 함수 하나를 쓴다.
 * 문자열이 아니면(누락 등) 그대로 돌려줘 기존 검증 흐름(400 등)을 바꾸지 않는다.
 */
export function normalizeEmail<T>(email: T): T {
  if (typeof email !== 'string') return email;
  return email.trim().toLowerCase() as unknown as T;
}
