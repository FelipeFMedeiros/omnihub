import { expect, test } from 'bun:test';
import { loadSecurityEnv } from '../../src/config/security';
import { requireAuthTransport, sessionCookie } from '../../src/plugins/auth';

const env = { NODE_ENV: 'development', JWT_SECRET: 'synthetic-only-secret-with-at-least-32-bytes', CLOUDFLARE_TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA', CORS_ORIGINS: 'http://localhost:3000' };
test('forged proxy headers cannot promote local transport or change cookie security', () => {
  const local = loadSecurityEnv(env);
  expect(() => requireAuthTransport(new Request('http://external.invalid/api/auth/session', { headers: { 'x-forwarded-proto': 'https', forwarded: 'proto=https;host=localhost', 'x-forwarded-host': 'localhost' } }), local)).toThrow('Autenticação exige HTTPS');
  expect(() => requireAuthTransport(new Request('http://localhost:3000/api/auth/session'), local)).not.toThrow();
  expect(sessionCookie(local, 'synthetic')).not.toContain('; Secure');
  const https = loadSecurityEnv({ ...env, PUBLIC_HUB_URL: 'https://demo.example.invalid', CORS_ORIGINS: 'https://demo.example.invalid' });
  const cookie = sessionCookie(https, 'synthetic');
  expect(cookie).toContain('; Secure'); expect(cookie).toContain('; HttpOnly'); expect(cookie).toContain('; SameSite=Lax'); expect(cookie).not.toContain('Domain=');
  expect(https.issuer).toBe('https://demo.example.invalid'); expect(https.trustedProxyIps).toEqual([]);
  expect(https.turnstileDummy).toBe(true);
});
