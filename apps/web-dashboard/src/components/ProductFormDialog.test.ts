import { describe, expect, test } from 'bun:test';
import { formatCentsForInput, parseBrlToCents } from './ProductFormDialog';

describe('ProductFormDialog price helpers', () => {
  test('converte valores em reais para centavos inteiros com precisão', () => {
    expect(parseBrlToCents('0')).toBe(0);
    expect(parseBrlToCents('10')).toBe(1000);
    expect(parseBrlToCents('149,90')).toBe(14990);
    expect(parseBrlToCents('149.90')).toBe(14990);
    expect(parseBrlToCents('R$ 1.299,99')).toBe(129999);
    expect(parseBrlToCents('19,9')).toBe(1990);
  });

  test('rejeita valores monetários inválidos ou negativos', () => {
    expect(parseBrlToCents('')).toBeNull();
    expect(parseBrlToCents('-10,00')).toBeNull();
    expect(parseBrlToCents('10,999')).toBeNull();
    expect(parseBrlToCents('abc')).toBeNull();
  });

  test('formata centavos inteiros para entrada em reais', () => {
    expect(formatCentsForInput(0)).toBe('0,00');
    expect(formatCentsForInput(34990)).toBe('349,90');
  });
});
