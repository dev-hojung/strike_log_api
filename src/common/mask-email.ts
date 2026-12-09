/**
 * 외부(Discord)·운영 로그로 나가는 계정 이메일을 가린다. 예: "bowler@gmail.com" → "bo***@gmail.com".
 * 원본이 필요하면 운영자가 user_id로 DB에서 조회한다. (개인정보 최소화, 처리방침 고지 사항)
 * (#246) inquiries.service.ts에서 옮겼다. 기존 import 경로는 inquiries.service.ts의 재수출로 유지한다.
 */
export function maskEmail(email?: string | null): string {
  if (!email) return '(unknown)';
  const at = email.indexOf('@');
  if (at <= 0) return '***';
  const local = email.slice(0, at);
  const visible = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  return `${visible}***${email.slice(at)}`;
}
