import { maskEmail } from './inquiries.service';

describe('maskEmail', () => {
  it('로컬 파트 앞 2글자만 남기고 가린다', () => {
    expect(maskEmail('bowler@gmail.com')).toBe('bo***@gmail.com');
  });

  it('로컬 파트가 2글자 이하이면 1글자만 남긴다', () => {
    expect(maskEmail('ab@x.com')).toBe('a***@x.com');
    expect(maskEmail('a@x.com')).toBe('a***@x.com');
  });

  it('비어 있거나 형식이 아니면 원문을 내보내지 않는다', () => {
    expect(maskEmail(undefined)).toBe('(unknown)');
    expect(maskEmail(null)).toBe('(unknown)');
    expect(maskEmail('not-an-email')).toBe('***');
    expect(maskEmail('@x.com')).toBe('***');
  });
});
