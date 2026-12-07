import { QueryFailedError } from 'typeorm';
import { isDuplicateKeyError } from './db-errors';

const dup = (key: string) =>
  Object.assign(new Error(`Duplicate entry 'u-1' for key '${key}'`), {
    code: 'ER_DUP_ENTRY',
    errno: 1062,
    sqlMessage: `Duplicate entry 'u-1' for key '${key}'`,
  });

describe('isDuplicateKeyError (#173)', () => {
  it('ER_DUP_ENTRY / errno 1062 / driverError.code 를 모두 중복 키로 본다', () => {
    expect(isDuplicateKeyError({ code: 'ER_DUP_ENTRY' })).toBe(true);
    expect(isDuplicateKeyError({ errno: 1062 })).toBe(true);
    expect(isDuplicateKeyError({ driverError: { code: 'ER_DUP_ENTRY' } })).toBe(true);
    expect(isDuplicateKeyError(new Error('connection lost'))).toBe(false);
    expect(isDuplicateKeyError(null)).toBe(false);
    expect(isDuplicateKeyError('ER_DUP_ENTRY')).toBe(false);
  });

  it('키 이름: MySQL 8 테이블 접두어 형식과 구버전 형식 모두 판별', () => {
    expect(
      isDuplicateKeyError(
        dup('group_members.UQ_group_members_user_id'),
        'UQ_group_members_user_id',
      ),
    ).toBe(true);
    expect(isDuplicateKeyError(dup('UQ_group_members_user_id'), 'UQ_group_members_user_id')).toBe(
      true,
    );
    expect(isDuplicateKeyError(dup('group_members.PRIMARY'), 'PRIMARY')).toBe(true);
  });

  it('다른 키의 중복은 해당 키 이름으로 판별되지 않는다', () => {
    const other = dup('group_join_requests.IDX_abc');
    expect(isDuplicateKeyError(other)).toBe(true);
    expect(isDuplicateKeyError(other, 'UQ_group_members_user_id')).toBe(false);
    expect(isDuplicateKeyError(other, 'PRIMARY')).toBe(false);
    // 접미어만 같은 다른 키 이름에 걸리지 않는다
    expect(
      isDuplicateKeyError(dup('t.X_UQ_group_members_user_id'), 'UQ_group_members_user_id'),
    ).toBe(false);
  });

  it('메시지에 키 정보가 없으면 키 이름 판별은 false', () => {
    expect(isDuplicateKeyError({ code: 'ER_DUP_ENTRY' }, 'PRIMARY')).toBe(false);
  });

  it('TypeORM QueryFailedError(driverError 포함)도 판별한다', () => {
    const qfe = new QueryFailedError(
      'INSERT INTO group_members ...',
      [],
      dup('group_members.UQ_group_members_user_id'),
    );
    expect(isDuplicateKeyError(qfe, 'UQ_group_members_user_id')).toBe(true);
    expect(isDuplicateKeyError(qfe, 'PRIMARY')).toBe(false);
  });
});
