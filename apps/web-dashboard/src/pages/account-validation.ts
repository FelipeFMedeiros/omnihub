export interface AccountFields { name: string; email: string; password: string }
export function validateAccount(fields: AccountFields, register: boolean): Partial<Record<keyof AccountFields, string>> {
  const errors: Partial<Record<keyof AccountFields, string>> = {};
  const name = fields.name.trim().normalize('NFC'), email = fields.email.trim();
  if (register && (!name || name.length > 120)) errors.name = 'Informe seu nome, com até 120 caracteres.';
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.email = 'Informe um e-mail válido, com até 254 caracteres.';
  if (!fields.password || fields.password.length > 128 || (register && fields.password.length < 12)) errors.password = register ? 'Use uma senha com 12 a 128 caracteres.' : 'Informe sua senha, com até 128 caracteres.';
  return errors;
}
