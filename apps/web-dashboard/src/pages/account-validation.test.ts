import { expect, test } from 'bun:test';
import { validateAccount } from './account-validation';
const valid = { name: '  Nome sintético  ', email: 'example@example.invalid', password: 'twelve-chars' };
test('register matches trim, email and password bounds; login keeps existing short passwords', () => {
  expect(validateAccount(valid, true)).toEqual({});
  expect(validateAccount({ ...valid, name: ' '.repeat(10) }, true).name).toBeTruthy();
  expect(validateAccount({ ...valid, name: 'x'.repeat(121) }, true).name).toBeTruthy();
  expect(validateAccount({ ...valid, name: 'x'.repeat(120) }, true).name).toBeUndefined();
  for (const email of ['bad', 'a@b', 'a b@c.invalid', 'x'.repeat(245) + '@a.invalid']) expect(validateAccount({ ...valid, email }, true).email).toBeTruthy();
  for (const password of ['', 'short', 'x'.repeat(129)]) expect(validateAccount({ ...valid, password }, true).password).toBeTruthy();
  expect(validateAccount({ ...valid, password: 'x'.repeat(128) }, true).password).toBeUndefined();
  expect(validateAccount({ ...valid, name: '', password: 'x' }, false)).toEqual({});
  expect(validateAccount({ ...valid, password: '' }, false).password).toBeTruthy();
});
