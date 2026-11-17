import { describe, expect, test } from 'bun:test';
import { ApiClient, ApiError, errorText, retryDeadline, sessionErrorTitle } from './client';

describe('dashboard HTTP client', () => {
  test('session errors preserve configuration, protection, permission, throttling and network distinctions', () => {
    expect(sessionErrorTitle(new ApiError(403, 'AUTH_HTTPS_REQUIRED', ''))).toBe('Endereço de acesso não configurado');
    expect(errorText(new ApiError(403, 'AUTH_HTTPS_REQUIRED', ''))).toContain('origem HTTPS');
    expect(sessionErrorTitle(new ApiError(403, 'CSRF_INVALID', ''))).toBe('Proteção da sessão');
    expect(sessionErrorTitle(new ApiError(403, 'FORBIDDEN', ''))).toBe('Acesso não autorizado');
    expect(sessionErrorTitle(new ApiError(429, 'RATE_LIMITED', ''))).toBe('Aguarde para tentar novamente');
    expect(sessionErrorTitle(new ApiError(0, 'NETWORK_ERROR', ''))).toBe('Hub indisponível');
    expect(sessionErrorTitle(new ApiError(401, 'UNAUTHENTICATED', ''))).not.toBe('Hub indisponível');
    expect(errorText(new ApiError(401, 'INVALID_CREDENTIALS', ''))).toContain('E-mail ou senha inválidos');
  });
  test('integrated client follows the opened origin through relative paths', async () => {
    let target: RequestInfo | URL | undefined;
    const client = new ApiClient('', async input => { target = input; return Response.json({ ok: true }); });
    await client.get('/api/auth/session');
    expect(target).toBe('/api/auth/session');
  });
  test('credentials and mutation protections use one transport; no bearer and GET has no challenge', async () => {
    const calls: RequestInit[] = [];
    const client = new ApiClient('http://localhost:3000', async (_input, init) => { calls.push(init!); return Response.json({ ok: true }); });
    client.setSession('session-csrf');
    await client.get('/api/v1/connections');
    await client.post('/api/v1/connections', { name: 'Shop' }, 'fresh-challenge');
    expect(calls[0]!.credentials).toBe('include');
    expect(calls[0]!.headers).toEqual({ Accept: 'application/json' });
    expect(calls[1]!.headers).toEqual({ Accept: 'application/json', 'Content-Type': 'application/json', 'X-CSRF-Token': 'session-csrf', 'X-Turnstile-Token': 'fresh-challenge' });
    expect(calls[1]!.redirect).toBe('error');
  });
  test('401 invalidates session and cancels outstanding reads, without retrying mutation', async () => {
    let count = 0, invalidations = 0;
    const client = new ApiClient('http://localhost:3000', async () => { count++; return Response.json({ error: { code: 'UNAUTHENTICATED', message: 'expired' } }, { status: 401 }); });
    client.onUnauthorized = () => { invalidations++; }; client.setSession('csrf');
    await expect(client.post('/api/v1/connections', {}, 'challenge')).rejects.toBeInstanceOf(ApiError);
    expect(count).toBe(1); expect(invalidations).toBe(1);
  });
  test('rate limit deadline supports seconds and HTTP date and prevents transport before deadline', async () => {
    expect(retryDeadline('30', 1000)).toBe(31000); expect(retryDeadline('Fri, 13 Nov 2026 12:00:00 GMT', 1)).toBe(Date.parse('2026-11-13T12:00:00Z')); expect(retryDeadline('invalid')).toBeNull();
    let calls = 0;
    const client = new ApiClient('http://localhost:3000', async () => { calls++; return Response.json({ error: { code: 'RATE_LIMITED', message: 'limit' } }, { status: 429, headers: { 'Retry-After': '30' } }); });
    await expect(client.get('/api/auth/session')).rejects.toMatchObject({ status: 429 });
    await expect(client.get('/api/auth/session')).rejects.toMatchObject({ status: 429 }); expect(calls).toBe(1);
  });
  test('403 separates challenge, CSRF and authorization; rejects unsafe API destinations', () => {
    expect(errorText(new ApiError(403, 'TURNSTILE_CHALLENGE_FAILED', ''))).toContain('novo desafio');
    expect(errorText(new ApiError(403, 'CSRF_INVALID', ''))).toContain('proteção da sessão');
    expect(errorText(new ApiError(403, 'FORBIDDEN', ''))).toContain('autorização');
    expect(() => new ApiClient('https://evil.invalid/path')).toThrow();
  });
  test('aborted GET cannot replace a response from a new session', async () => {
    let finish: (value: Response) => void = () => {};
    const client = new ApiClient('http://localhost:3000', () => new Promise(resolve => { finish = resolve; }));
    const old = client.get('/api/v1/connections'); client.setSession('new-session'); finish(Response.json({ privateOldAccount: true }));
    await expect(old).rejects.toMatchObject({ name: 'AbortError' });
  });
});
