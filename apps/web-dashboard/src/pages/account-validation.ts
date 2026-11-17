export interface AccountFields { name: string; email: string; password: string }

export function validateAccount(fields: AccountFields, register: boolean): Partial<Record<keyof AccountFields, string>> {
  const errors: Partial<Record<keyof AccountFields, string>> = {};
  const name = fields.name.trim().normalize('NFC');
  const email = fields.email.trim();

  if (register) {
    if (!name) errors.name = 'Informe seu nome.';
    else if (name.length > 120) errors.name = 'Use no máximo 120 caracteres.';
  }

  if (!email) errors.email = 'Informe seu e-mail.';
  else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.email = 'Informe um e-mail válido.';
  else if (email.length > 254) errors.email = 'Use no máximo 254 caracteres.';

  if (register) {
    if (!fields.password) errors.password = 'Informe uma senha de 12 a 128 caracteres.';
    else if (fields.password.length < 12) errors.password = 'Use pelo menos 12 caracteres.';
    else if (fields.password.length > 128) errors.password = 'Use no máximo 128 caracteres.';
  } else {
    if (!fields.password) errors.password = 'Informe sua senha.';
    else if (fields.password.length > 128) errors.password = 'Use no máximo 128 caracteres.';
  }

  return errors;
}
