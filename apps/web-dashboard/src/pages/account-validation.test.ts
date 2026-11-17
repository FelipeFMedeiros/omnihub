import { expect, test } from 'bun:test';
import { validateAccount } from './account-validation';

const valid = { name: '  Nome sintético  ', email: 'example@example.invalid', password: 'twelve-chars' };

test('register matches trim, email and password bounds; login keeps existing short passwords', () => {
  expect(validateAccount(valid, true)).toEqual({});
  expect(validateAccount({ ...valid, name: ' '.repeat(10) }, true).name).toBe('Informe seu nome.');
  expect(validateAccount({ ...valid, name: 'x'.repeat(121) }, true).name).toBe('Use no máximo 120 caracteres.');
  expect(validateAccount({ ...valid, name: 'x'.repeat(120) }, true).name).toBeUndefined();

  expect(validateAccount({ ...valid, email: '   ' }, true).email).toBe('Informe seu e-mail.');
  for (const email of ['bad', 'a@b', 'a b@c.invalid']) {
    expect(validateAccount({ ...valid, email }, true).email).toBe('Informe um e-mail válido.');
  }
  expect(validateAccount({ ...valid, email: 'x'.repeat(245) + '@a.invalid' }, true).email).toBe('Use no máximo 254 caracteres.');

  expect(validateAccount({ ...valid, password: '' }, true).password).toBe('Informe uma senha de 12 a 128 caracteres.');
  expect(validateAccount({ ...valid, password: 'short' }, true).password).toBe('Use pelo menos 12 caracteres.');
  expect(validateAccount({ ...valid, password: 'x'.repeat(129) }, true).password).toBe('Use no máximo 128 caracteres.');
  expect(validateAccount({ ...valid, password: 'x'.repeat(128) }, true).password).toBeUndefined();

  expect(validateAccount({ ...valid, name: '', password: 'x' }, false)).toEqual({});
  expect(validateAccount({ ...valid, password: '' }, false).password).toBe('Informe sua senha.');
  expect(validateAccount({ ...valid, password: 'x'.repeat(129) }, false).password).toBe('Use no máximo 128 caracteres.');
});
