import { ConfigService } from '@nestjs/config';
import { FindOperator, Repository } from 'typeorm';
import { EmailService, EMAIL_AUTH_RETENTION_MS } from './email.service';
import { EmailAuth } from './entities/email-auth.entity';

describe('EmailService.purgeOldAuthRecords', () => {
  const makeService = (repo: Partial<Repository<EmailAuth>>) =>
    new EmailService(
      { get: () => 'test-key' } as unknown as ConfigService,
      repo as Repository<EmailAuth>,
    );

  it('보관 기간보다 오래된 기록을 인증 여부와 관계없이 삭제한다', async () => {
    const del = jest.fn().mockResolvedValue({ affected: 3 });
    const service = makeService({ delete: del });

    const before = Date.now();
    const affected = await service.purgeOldAuthRecords();

    expect(affected).toBe(3);
    expect(del).toHaveBeenCalledTimes(1);
    const where = del.mock.calls[0][0] as { created_at: FindOperator<Date>; is_verified?: unknown };
    expect(where.is_verified).toBeUndefined();
    expect(where.created_at.type).toBe('lessThan');
    const cutoff = (where.created_at.value as Date).getTime();
    expect(cutoff).toBeLessThanOrEqual(before - EMAIL_AUTH_RETENTION_MS + 1000);
    expect(cutoff).toBeGreaterThanOrEqual(before - EMAIL_AUTH_RETENTION_MS - 1000);
  });

  it('보관 기간은 OTP 유효기간(5분)보다 길고 방침 고지(24시간)보다 짧다', () => {
    expect(EMAIL_AUTH_RETENTION_MS).toBeGreaterThan(5 * 60 * 1000);
    expect(EMAIL_AUTH_RETENTION_MS + 60 * 60 * 1000).toBeLessThan(24 * 60 * 60 * 1000);
  });

  it('DB 오류가 나도 예외를 던지지 않고 0을 반환한다', async () => {
    const service = makeService({ delete: jest.fn().mockRejectedValue(new Error('db down')) });
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(service.purgeOldAuthRecords()).resolves.toBe(0);
  });
});
