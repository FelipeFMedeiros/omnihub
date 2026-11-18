import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  AdapterError,
  classifyMeliItemLifecycleState,
  classifyMeliValidationResponse,
  createMeliAuthorization,
  evaluateMeliPublishReadiness,
  extractPersistedJobDiagnostics,
  inspectRawSnapshot,
  MeliClient,
  parseImageDimensions,
  sanitizeMeliDiagnosticText,
  validateMeliCallback,
  validateRedirectUri,
  verifyTestPictureAsset,
  type AdapterErrorCode,
  type MeliClientOptions,
  type MeliTokens,
} from '../src';
import enriched from './fixtures/meli-order-enriched.json';
import legacy from './fixtures/meli-order-legacy.json';
import noShipping403 from './fixtures/meli-order-no-shipping-403.json';

const now = 1_800_000_000_000;
const identity = { id: 900000001, site_id: 'MLB', tags: ['test_user'] };
const tokens: MeliTokens = { accessToken: 'fake-access', refreshToken: 'fake-refresh', userId: '900000001', expiresAt: now + 3600_000 };
const grant = { access_token: 'fake-new-access', refresh_token: 'fake-new-refresh', user_id: 900000001, expires_in: 21600, token_type: 'Bearer' };
const defaults = { clientId: '123456', clientSecret: 'fake-client-secret', expectedSellerId: '900000001', now: () => now, initialTokens: tokens, random: () => 0, sleep: async () => {} } satisfies MeliClientOptions;
function json(value: unknown, status = 200, headers?: Record<string, string>) { return new Response(JSON.stringify(value), { status, headers }); }
async function rejected(promise: Promise<unknown>, code: AdapterErrorCode) {
  try { await promise; throw new Error('Era esperada uma rejeição.'); }
  catch (error) { expect(error).toBeInstanceOf(AdapterError); expect((error as AdapterError).code).toBe(code); return error as AdapterError; }
}
const auth = () => createMeliAuthorization({ clientId: defaults.clientId, redirectUri: 'https://callback.example.invalid/oauth?flow=meli', now });
function callback(attempt: ReturnType<typeof auth>['attempt']) {
  const url = new URL(attempt.redirectUri); url.searchParams.set('code', 'fake-code'); url.searchParams.set('state', attempt.state); return url;
}

describe('OAuth Mercado Livre', () => {
  test('gera state único e PKCE S256 sem enviar o verifier na URL', () => {
    const a = auth(), b = auth(); const url = new URL(a.url);
    expect(a.attempt.state).not.toBe(b.attempt.state);
    expect(url.origin).toBe('https://auth.mercadolivre.com.br');
    expect(url.searchParams.get('redirect_uri')).toBe(a.attempt.redirectUri);
    expect(url.searchParams.get('code_challenge')).toBe(createHash('sha256').update(a.attempt.codeVerifier!).digest('base64url'));
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(a.url).not.toContain(a.attempt.codeVerifier!);
    expect(validateMeliCallback(callback(a.attempt).toString(), a.attempt, now)).toBe('fake-code');
  });
  test('permite desabilitar PKCE conforme configuração da aplicação', () => {
    const result = createMeliAuthorization({ clientId: '123456', redirectUri: 'http://127.0.0.1:3001/callback', pkce: false, now });
    expect(result.attempt.codeVerifier).toBeUndefined();
    expect(new URL(result.url).searchParams.has('code_challenge')).toBe(false);
  });
  test.each(['http://external.example.invalid/callback', 'https://u:p@example.invalid', 'https://example.invalid/#fragment', 'https://example.invalid/?state=x', 'invalid'])('rejeita redirect inseguro %s', redirect => {
    expect(() => validateRedirectUri(redirect)).toThrow(AdapterError);
  });
  test('recusa state, redirect, query registrada, duplicação, erro e expiração', () => {
    const { attempt } = auth(); const valid = callback(attempt);
    const badState = new URL(valid); badState.searchParams.set('state', 'x');
    const duplicate = new URL(valid); duplicate.searchParams.append('state', attempt.state);
    const duplicateCode = new URL(valid); duplicateCode.searchParams.append('code', 'other');
    const error = new URL(valid); error.searchParams.set('error', 'access_denied');
    const query = new URL(valid); query.searchParams.set('flow', 'changed');
    const foreign = new URL(valid); foreign.hostname = 'other.example.invalid';
    const path = new URL(valid); path.pathname = '/other';
    for (const invalid of [badState, duplicate, duplicateCode, error, query, foreign, path]) {
      expect(() => validateMeliCallback(invalid.toString(), attempt, now)).toThrow(AdapterError);
    }
    expect(() => validateMeliCallback(valid.toString(), attempt, attempt.expiresAt)).toThrow(AdapterError);
  });
  test('valida callback antes de qualquer HTTP e troca código sem reenvio automático', async () => {
    let calls = 0; const { attempt } = auth();
    const client = new MeliClient({ ...defaults, transport: async request => {
      calls++; expect(request.url).toBe('https://api.mercadolibre.com/oauth/token');
      expect(request.method).toBe('POST'); expect(request.redirect).toBe('error');
      const form = new URLSearchParams(await request.text());
      expect(form.get('code')).toBe('fake-code'); expect(form.get('code_verifier')).toBe(attempt.codeVerifier!);
      expect(form.get('redirect_uri')).toBe(attempt.redirectUri); expect(form.get('client_secret')).toBe(defaults.clientSecret);
      return json({ ...grant, token_type: 'bearer' });
    } });
    await rejected(client.exchangeAuthorizationCode('https://callback.example.invalid/?state=bad&code=x', attempt), 'MELI_OAUTH_CALLBACK_REJECTED');
    expect(calls).toBe(0);
    expect((await client.exchangeAuthorizationCode(callback(attempt).toString(), attempt)).refreshToken).toBe(grant.refresh_token);
    expect(calls).toBe(1);
  });
});

describe('cliente de leitura com transporte simulado', () => {
  test('obtém identidade e esconde credenciais da serialização', async () => {
    const client = new MeliClient({ ...defaults, transport: async request => {
      expect(request.url).toBe('https://api.mercadolibre.com/users/me');
      expect(request.headers.get('Authorization')).toBe('Bearer fake-access'); return json(identity);
    } });
    expect(await client.getCurrentUser()).toEqual({ id: '900000001', siteId: 'MLB', isTestUser: true });
    expect(JSON.stringify(client)).toBe('{}');
  });
  test('compartilha refresh concorrente e persiste rotação antes de usar token', async () => {
    let refreshes = 0, persisted = false, reads = 0;
    const client = new MeliClient({ ...defaults, initialTokens: undefined, refreshToken: 'fake-refresh',
      onTokens: async saved => { expect(saved.refreshToken).toBe(grant.refresh_token); persisted = true; },
      transport: async request => {
        if (request.method === 'POST') { refreshes++; expect(new URLSearchParams(await request.text()).get('refresh_token')).toBe('fake-refresh'); return json(grant); }
        reads++; expect(persisted).toBe(true); expect(request.headers.get('Authorization')).toBe('Bearer fake-new-access'); return json(identity);
      },
    });
    await Promise.all([client.getCurrentUser(), client.getCurrentUser()]);
    expect(refreshes).toBe(1); expect(reads).toBe(2);
  });
  test('401 renova uma vez e reutiliza o refresh rotacionado', async () => {
    const refreshes: string[] = []; let oldFailed = false, newFailed = false;
    const client = new MeliClient({ ...defaults, transport: async request => {
      if (request.method === 'POST') {
        refreshes.push(new URLSearchParams(await request.text()).get('refresh_token')!);
        return json(refreshes.length === 1 ? grant : { ...grant, access_token: 'fake-third-access', refresh_token: 'fake-third-refresh' });
      }
      if (!oldFailed) { oldFailed = true; return json({}, 401); }
      if (refreshes.length === 1 && newFailed) return json({}, 401);
      if (refreshes.length === 1) newFailed = true;
      return json(identity);
    } });
    await client.getCurrentUser(); await client.getCurrentUser();
    expect(refreshes).toEqual(['fake-refresh', 'fake-new-refresh']);
  });
  test('refresh no limiar de expiração e não entra em loop de 401', async () => {
    let grants = 0, gets = 0;
    const client = new MeliClient({ ...defaults, initialTokens: { ...tokens, expiresAt: now + 1000 }, transport: async request => {
      if (request.method === 'POST') { grants++; return json(grant); } gets++; return json({}, 401);
    } });
    await rejected(client.getCurrentUser(), 'MELI_HTTP_ERROR');
    expect(grants).toBe(2); expect(gets).toBe(2);
  });
  test('falha de persistência impede leitura com o token novo', async () => {
    let reads = 0;
    const client = new MeliClient({ ...defaults, initialTokens: undefined, refreshToken: 'fake-refresh',
      onTokens: async () => { throw new Error('fake-secret-inside-cause'); }, transport: async request => {
        if (request.method !== 'POST') reads++; return json(grant);
      },
    });
    const error = await rejected(client.getCurrentUser(), 'MELI_TOKEN_PERSISTENCE_FAILED');
    expect(reads).toBe(0); expect(JSON.stringify(error)).not.toContain('fake-secret');
  });
  test('GET aplica backoff limitado e respeita Retry-After', async () => {
    let calls = 0; const waits: number[] = [];
    const client = new MeliClient({ ...defaults, sleep: async ms => { waits.push(ms); }, transport: async () => {
      calls++; return calls === 1 ? json({}, 503) : calls === 2 ? json({}, 429, { 'Retry-After': '2' }) : json(identity);
    } });
    await client.getCurrentUser(); expect(calls).toBe(3); expect(waits).toEqual([200, 2000]);
  });
  test('não retenta cedo quando Retry-After excede orçamento', async () => {
    let calls = 0; const waits: number[] = [];
    const client = new MeliClient({ ...defaults, sleep: async ms => { waits.push(ms); }, transport: async () => { calls++; return json({}, 429, { 'Retry-After': '60' }); } });
    expect((await rejected(client.getCurrentUser(), 'MELI_HTTP_ERROR')).status).toBe(429);
    expect(calls).toBe(1); expect(waits).toEqual([]);
  });
  test('rede indisponível: três GETs, sem vazar causa sensível', async () => {
    let calls = 0;
    const client = new MeliClient({ ...defaults, transport: async () => { calls++; throw new Error('fake-secret-in-url'); } });
    const error = await rejected(client.getCurrentUser(), 'MELI_NETWORK_ERROR');
    expect(calls).toBe(3); expect(error.message).not.toContain('fake-secret');
  });
  test('timeout aborta cada tentativa', async () => {
    let aborted = 0;
    const client = new MeliClient({ ...defaults, timeoutMs: 5, transport: async request => new Promise<Response>((_resolve, reject) => {
      request.signal.addEventListener('abort', () => { aborted++; reject(new Error('aborted')); }, { once: true });
    }) });
    await rejected(client.getCurrentUser(), 'MELI_NETWORK_ERROR'); expect(aborted).toBe(3);
  });
  test.each([503, 429])('POST de refresh não é repetido no status %s', async status => {
    let calls = 0;
    const client = new MeliClient({ ...defaults, initialTokens: undefined, refreshToken: 'fake-refresh', transport: async () => { calls++; return json({ secret: 'fake-secret-body' }, status); } });
    const error = await rejected(client.getCurrentUser(), 'MELI_HTTP_ERROR');
    expect(calls).toBe(1); expect(error.message).not.toContain('fake-secret');
  });
  test.each(['invalid', '{}', JSON.stringify({ ...identity, id: Number.MAX_SAFE_INTEGER + 1 }), 'x'.repeat(2 * 1024 * 1024 + 1)])('rejeita resposta inválida ou excessiva', async body => {
    const client = new MeliClient({ ...defaults, transport: async () => new Response(body) });
    await rejected(client.getCurrentUser(), 'MELI_INVALID_RESPONSE');
  });
  test('recusa credencial de outro vendedor e resposta de pedido trocado', async () => {
    expect(() => new MeliClient({ ...defaults, initialTokens: { ...tokens, userId: '900000003' } })).toThrow(AdapterError);
    const client = new MeliClient({ ...defaults, transport: async () => json({ ...enriched.order, seller: { id: 900000003 } }) });
    await rejected(client.getOrder(enriched.order.id), 'ADAPTER_RESOURCE_MISMATCH');
  });
  test('lê recursos relacionados pelo host fixo e com formato novo de envio', async () => {
    const paths: string[] = [];
    const client = new MeliClient({ ...defaults, transport: async request => {
      const url = new URL(request.url); expect(url.origin).toBe('https://api.mercadolibre.com'); paths.push(url.pathname);
      if (url.pathname.startsWith('/shipments/')) { expect(request.headers.get('x-format-new')).toBe('true'); return json(enriched.shipment); }
      if (url.pathname.startsWith('/orders/billing-info/')) return json(enriched.billingInfo);
      return json(enriched.order);
    } });
    const result = await client.loadOrderInput(enriched.order.id);
    expect(result.order).toEqual(enriched.order); expect(result.shipment).toEqual(enriched.shipment);
    expect(paths).toEqual(['/orders/2000000000000002', '/shipments/800000001', '/orders/billing-info/MLB/700000001']);
  });
  test('rejeita enriquecimento de outro comprador', async () => {
    const client = new MeliClient({ ...defaults, transport: async request => {
      const path = new URL(request.url).pathname;
      if (path.startsWith('/shipments/')) return json({ ...enriched.shipment, destination: { ...enriched.shipment.destination, receiver_id: 900000003 } });
      if (path.startsWith('/orders/billing-info/')) return json(enriched.billingInfo);
      return json(enriched.order);
    } });
    await rejected(client.loadOrderInput(enriched.order.id), 'ADAPTER_RESOURCE_MISMATCH');
  });
  test('rejeita URL arbitrária e notificação de outro app antes do HTTP', async () => {
    let calls = 0; const client = new MeliClient({ ...defaults, transport: async () => { calls++; return json({}); } });
    await rejected(client.getOrder('https://example.invalid'), 'ADAPTER_INVALID_PAYLOAD');
    await rejected(client.loadOrderNotification({ topic: 'orders_v2', resource: '/orders/123', user_id: 900000001, application_id: 123457 }), 'ADAPTER_RESOURCE_MISMATCH');
    expect(calls).toBe(0);
  });

  test('TASK-018: updateStock suporta User Products (selling_address + x-version) e rejeita multi-origem ou outro dono', async () => {
    const calls: { method: string; path: string; version: string | null; body: unknown }[] = [];
    const client = new MeliClient({
      ...defaults,
      transport: async (request) => {
        const url = new URL(request.url);
        const bodyText = request.method === 'PUT' ? await request.text() : '';
        calls.push({ method: request.method, path: url.pathname, version: request.headers.get('x-version'), body: bodyText ? JSON.parse(bodyText) : null });
        if (url.pathname === '/users/me') return json({ id: 900000001, site_id: 'MLB', tags: ['test_user', 'user_product_seller', 'scalable_stock'] });
        if (url.pathname === '/items/MLB99887766' && request.method === 'GET') return json({ id: 'MLB99887766', seller_id: 900000001, user_product_id: 'MLBU55443322' });
        if (url.pathname === '/items/MLB99887766' && request.method === 'PUT') return json({ message: 'available_quantity is not modifiable' }, 400);
        if (url.pathname === '/user-products/MLBU55443322/stock' && request.method === 'GET') {
          return json({ id: 'MLBU55443322', user_id: 900000001, locations: [{ type: 'selling_address', quantity: 5 }] }, 200, { 'x-version': '42' });
        }
        if (url.pathname === '/user-products/MLBU55443322/stock/type/selling_address' && request.method === 'PUT') {
          expect(request.headers.get('x-version')).toBe('42');
          return json({}, 200);
        }
        return json({}, 400);
      },
    });
    await client.updateStock('MLB99887766', '', 4);
    expect(calls.find(c => c.path === '/user-products/MLBU55443322/stock/type/selling_address')).toEqual({
      method: 'PUT',
      path: '/user-products/MLBU55443322/stock/type/selling_address',
      version: '42',
      body: { quantity: 4 },
    });

    // Rejeita estoque multi-origem Full/seller_warehouse sem adivinhar depósito
    const multiOrigin = new MeliClient({
      ...defaults,
      transport: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === '/users/me') return json({ id: 900000001, site_id: 'MLB', tags: ['test_user', 'user_product_seller'] });
        if (url.pathname === '/items/MLB99887766' && request.method === 'GET') return json({ id: 'MLB99887766', seller_id: 900000001, user_product_id: 'MLBU55443322' });
        if (url.pathname === '/items/MLB99887766' && request.method === 'PUT') return json({}, 400);
        return json({ id: 'MLBU55443322', user_id: 900000001, locations: [{ type: 'meli_facility', quantity: 5 }] }, 200, { 'x-version': '7' });
      },
    });
    await rejected(multiOrigin.updateStock('MLB99887766', '', 4), 'ADAPTER_UNSUPPORTED_ORDER');
  });

  test('TASK-018: inspeção de capacidades/categoria e publicação explícita de item de teste (family_name vs title, sem retry de POST)', async () => {
    let postCalls = 0;
    let postedBody: Record<string, unknown> | undefined;
    const upSellerClient = new MeliClient({
      ...defaults,
      transport: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === '/users/me') return json({ id: 900000001, site_id: 'MLB', tags: ['test_user', 'user_product_seller', 'private_internal_tag'] });
        if (url.pathname === '/categories/MLB3530') return json({ id: 'MLB3530', name: 'Outros', settings: { listing_allowed: true, buying_modes: ['buy_it_now'], shipping_options: ['carrier', 'custom'] } });
        if (url.pathname === '/categories/MLB3530/attributes') return json([{ id: 'BRAND', name: 'Marca', value_type: 'string', tags: { required: true } }, { id: 'OPTIONAL_COLOR', name: 'Cor', tags: {} }]);
        if (url.pathname === '/items' && request.method === 'POST') {
          postCalls++;
          postedBody = await request.json() as Record<string, unknown>;
          return json({ id: 'MLB7766554433', seller_id: 900000001, status: 'active', category_id: 'MLB3530', price: 10, currency_id: 'BRL', available_quantity: 5, user_product_id: 'MLBU112233' }, 201);
        }
        return json({}, 404);
      },
    });

    const caps = await upSellerClient.inspectSellerCapabilities();
    expect(caps).toEqual({
      id: '900000001',
      siteId: 'MLB',
      isTestUser: true,
      userProductSeller: true,
      scalableStock: false,
      capabilityTags: ['test_user', 'user_product_seller'],
    });
    const cat = await upSellerClient.inspectCategory('MLB3530');
    expect(cat.requiredAttributes.map(a => a.id)).toEqual(['BRAND']);
    expect(cat.shippingModes).toEqual(['carrier', 'custom']);

    // Título comercial comum deve ser bloqueado antes de qualquer POST externo.
    await rejected(upSellerClient.publishTestItem({ title: 'Fonte Real ATX 600W Oferta', categoryId: 'MLB3530', price: 10, availableQuantity: 5 }), 'ADAPTER_INVALID_PAYLOAD');
    expect(postCalls).toBe(0);

    const published = await upSellerClient.publishTestItem({
      title: 'Item de Teste - Por Favor, Não Ofertar',
      categoryId: 'MLB3530',
      price: 10,
      availableQuantity: 5,
      attributes: [{ id: 'BRAND', value_name: 'Genérica' }],
    });
    expect(postCalls).toBe(1);
    expect(published.modelUsed).toBe('user_products_family_name');
    expect(postedBody?.family_name).toBe('Item de Teste - Por Favor, Não Ofertar');
    expect(postedBody?.title).toBeUndefined();

    // Falha 503 em POST /items NÃO faz retry automático para não duplicar anúncio.
    let failPosts = 0;
    const failingPost = new MeliClient({
      ...defaults,
      transport: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === '/users/me') return json({ id: 900000001, site_id: 'MLB', tags: ['test_user'] });
        if (url.pathname === '/items' && request.method === 'POST') { failPosts++; return json({}, 503); }
        return json({});
      },
    });
    await rejected(failingPost.publishTestItem({ title: 'Item de Teste - Por Favor, Não Ofertar', categoryId: 'MLB3530', price: 10, availableQuantity: 5 }), 'MELI_HTTP_ERROR');
    expect(failPosts).toBe(1);
  });

  test('TASK-018: diagnóstico estruturado preserva status 400 e causes sanitizados sem vazar tokens/PII em 400/401/403 e sem retry em 5xx/timeout de POST', async () => {
    const client400 = new MeliClient({
      ...defaults,
      transport: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === '/users/me') return json({ id: 900000001, site_id: 'MLB', tags: ['test_user', 'user_product_seller'] });
        if (url.pathname === '/items' && request.method === 'POST') {
          return json({
            message: 'body.invalid_fields para token APP_USR-123456789-abcdef-secret e email comprador@teste.com CPF 12345678909',
            error: 'validation_error',
            status: 400,
            secret_internal_dump: 'must-never-appear-in-diagnostics',
            cause: [
              {
                department: 'items',
                cause_id: 145,
                type: 'error',
                code: 'item.pictures.without_main',
                references: ['item.pictures', 'APP_USR-leaked-in-ref'],
                message: 'The pictures field is required at https://api.mercadolibre.com/items?access_token=my-secret-token',
              },
              {
                department: 'structured-data',
                cause_id: 210,
                type: 'warning',
                code: 'item.attributes.missing_conditional',
                references: ['attributes[EMPTY_GTIN_REASON]'],
                message: 'Conditional attribute recommended for new items',
              },
            ],
          }, 400);
        }
        return json({}, 404);
      },
    });

    const err400 = await rejected(
      client400.publishTestItem({
        title: 'Item de Teste - Por Favor, Não Ofertar',
        categoryId: 'MLB9198',
        price: 10,
        availableQuantity: 5,
      }),
      'MELI_HTTP_ERROR',
    );
    expect(err400.status).toBe(400);
    // Mensagem pública permanece genérica
    expect(err400.message).toBe('Não foi possível concluir a chamada Mercado Livre; confira status e permissões.');
    expect(err400.diagnostics?.httpStatus).toBe(400);
    expect(err400.diagnostics?.externalError).toBe('validation_error');
    expect(err400.diagnostics?.causes).toEqual([
      {
        department: 'items',
        causeId: 145,
        type: 'error',
        code: 'item.pictures.without_main',
        references: ['item.pictures'],
        message: 'The pictures field is required at [REDACTED_URL]',
      },
      {
        department: 'structured-data',
        causeId: 210,
        type: 'warning',
        code: 'item.attributes.missing_conditional',
        references: ['attributes[EMPTY_GTIN_REASON]'],
        message: 'Conditional attribute recommended for new items',
      },
    ]);
    const serialized400 = JSON.stringify({ message: err400.message, diagnostics: err400.diagnostics });
    expect(serialized400).not.toContain('APP_USR');
    expect(serialized400).not.toContain('my-secret-token');
    expect(serialized400).not.toContain('comprador@teste.com');
    expect(serialized400).not.toContain('12345678909');
    expect(serialized400).not.toContain('must-never-appear-in-diagnostics');

    // 401 e 403 sanitizam mensagens upstream e descartam texto livre de cause
    for (const authStatus of [401, 403] as const) {
      const authClient = new MeliClient({
        ...defaults,
        transport: async (request) => {
          const url = new URL(request.url);
          if (url.pathname === '/oauth/token') return json(grant, 200);
          if (url.pathname === '/users/me') return json({ id: 900000001, site_id: 'MLB', tags: ['test_user', 'user_product_seller'] });
          if (url.pathname === '/items' && request.method === 'POST') {
            return json({
              error: authStatus === 401 ? 'not_authenticated' : 'forbidden',
              code: 'PA_UNAUTHORIZED_RESULT_FROM_POLICIES',
              message: 'Rejected header Authorization: Bearer APP_USR-999999-top-secret client_secret= raw-secret-val',
              cause: [{ department: 'auth', code: 'unauthorized_scopes', message: 'Token TG-654321-secret lacks write scope' }],
            }, authStatus);
          }
          return json({}, 404);
        },
      });
      const authErr = await rejected(
        authClient.publishTestItem({ title: 'Item de Teste - Por Favor, Não Ofertar', categoryId: 'MLB9198', price: 10, availableQuantity: 5 }),
        'MELI_HTTP_ERROR',
      );
      expect(authErr.status).toBe(authStatus);
      expect(authErr.message).toBe('Não foi possível concluir a chamada Mercado Livre; confira status e permissões.');
      expect(authErr.diagnostics?.httpStatus).toBe(authStatus);
      expect(authErr.diagnostics?.externalCode).toBe('PA_UNAUTHORIZED_RESULT_FROM_POLICIES');
      expect(authErr.diagnostics?.externalMessage).toBe(
        authStatus === 401 ? 'Autenticação recusada pelo Mercado Livre (401).' : 'Acesso negado pela política do Mercado Livre (403).',
      );
      expect(authErr.diagnostics?.causes[0]?.code).toBe('unauthorized_scopes');
      expect(authErr.diagnostics?.causes[0]?.message).toBeUndefined();
      const dumped = JSON.stringify({ message: authErr.message, diagnostics: authErr.diagnostics });
      expect(dumped).not.toContain('APP_USR');
      expect(dumped).not.toContain('TG-654321');
      expect(dumped).not.toContain('raw-secret-val');
    }

    // Timeout em POST /items e POST /items/validate aborta na 1ª tentativa sem repetir o POST
    let postTimeoutAttempts = 0;
    let validateTimeoutAttempts = 0;
    const timeoutPostClient = new MeliClient({
      ...defaults,
      timeoutMs: 10,
      transport: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === '/users/me') return json({ id: 900000001, site_id: 'MLB', tags: ['test_user', 'user_product_seller'] });
        return new Promise<Response>((_resolve, reject) => {
          if (url.pathname === '/items/validate') validateTimeoutAttempts++;
          if (url.pathname === '/items') postTimeoutAttempts++;
          request.signal.addEventListener('abort', () => reject(new Error('POST timed out with secret=xyz')), { once: true });
        });
      },
    });
    const timeoutValidateErr = await rejected(
      timeoutPostClient.validateTestItem({ title: 'Item de Teste - Por Favor, Não Ofertar', categoryId: 'MLB9198', price: 10, availableQuantity: 5 }),
      'MELI_NETWORK_ERROR',
    );
    expect(validateTimeoutAttempts).toBe(1);
    expect(timeoutValidateErr.status).toBe(503);
    expect(timeoutValidateErr.message).not.toContain('secret=xyz');

    await rejected(
      timeoutPostClient.publishTestItem({ title: 'Item de Teste - Por Favor, Não Ofertar', categoryId: 'MLB9198', price: 10, availableQuantity: 5 }),
      'MELI_NETWORK_ERROR',
    );
    expect(postTimeoutAttempts).toBe(1);
  });

  test('TASK-018: listSellerItems, validateTestItem, evaluateMeliPublishReadiness e bloqueio de duplicata / outro vendedor', async () => {
    // 1. Recusa lista quando search envelope ou item retornado pertence a outro vendedor
    const foreignItemClient = new MeliClient({
      ...defaults,
      transport: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === '/users/me') return json({ id: 900000001, site_id: 'MLB', tags: ['test_user', 'user_product_seller'] });
        if (url.pathname === '/users/900000001/items/search') {
          return json({ seller_id: '900000001', results: ['MLB555000111'], paging: { total: 1, limit: 10, offset: 0 } });
        }
        if (url.pathname === '/items/MLB555000111') {
          return json({ id: 'MLB555000111', seller_id: 900000999, status: 'active', price: 10, available_quantity: 5 });
        }
        return json({}, 404);
      },
    });
    const mismatchErr = await rejected(foreignItemClient.listSellerItems({ sellerSku: 'SKU-MELI-TESTE-01' }), 'ADAPTER_RESOURCE_MISMATCH');
    expect(mismatchErr.status).toBe(403);
    await rejected(foreignItemClient.inspectItem('MLB555000111'), 'ADAPTER_RESOURCE_MISMATCH');

    // Paginação fora dos limites seguros é recusada antes de HTTP
    await rejected(foreignItemClient.listSellerItems({ limit: 0 }), 'ADAPTER_INVALID_PAYLOAD');
    await rejected(foreignItemClient.listSellerItems({ limit: 25 }), 'ADAPTER_INVALID_PAYLOAD');
    await rejected(foreignItemClient.listSellerItems({ offset: 101 }), 'ADAPTER_INVALID_PAYLOAD');

    // 2. Caso sem anúncios vs caso com mesmo SKU já existente bloqueando repetição de POST /items
    let existingItems: string[] = [];
    let validateCalls = 0;
    let publishCalls = 0;
    let failValidationWithoutPic = true;

    const lifecycleClient = new MeliClient({
      ...defaults,
      transport: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === '/users/me') return json({ id: 900000001, site_id: 'MLB', tags: ['test_user', 'user_product_seller'] });
        if (url.pathname === '/categories/MLB9198') {
          return json({
            id: 'MLB9198',
            name: 'Outros',
            settings: {
              listing_allowed: true,
              buying_modes: ['auction', 'buy_it_now'],
              shipping_options: ['carrier', 'custom'],
              item_conditions: ['new', 'used'],
              max_pictures_per_item: 12,
              max_title_length: 60,
              minimum_price: 0,
              catalog_domain: 'MLB-TOOL_AND_CONSTRUCTION_SUPPLIES',
            },
          });
        }
        if (url.pathname === '/categories/MLB9198/attributes') {
          return json([
            { id: 'BRAND', name: 'Marca', value_type: 'string', tags: { required: true, catalog_required: true } },
            { id: 'MODEL', name: 'Modelo', value_type: 'string', tags: { required: true, catalog_required: true } },
            { id: 'EMPTY_GTIN_REASON', name: 'Motivo de GTIN vazio', value_type: 'list', tags: { conditional_required: true } },
          ]);
        }
        if (url.pathname === '/users/900000001/items/search') {
          return json({ seller_id: '900000001', results: existingItems, paging: { total: existingItems.length, limit: 20, offset: 0 } });
        }
        if (url.pathname === '/items/MLB1122334455') {
          return json({
            id: 'MLB1122334455',
            seller_id: 900000001,
            family_name: 'Item de Teste - Por Favor, Não Ofertar',
            category_id: 'MLB9198',
            status: 'active',
            price: 10,
            currency_id: 'BRL',
            available_quantity: 5,
            user_product_id: 'MLBU99887766',
            pictures: [{ id: 'PIC1' }],
            attributes: [{ id: 'SELLER_SKU', value_name: 'SKU-MELI-TESTE-01' }],
          });
        }
        if (url.pathname === '/user-products/MLBU99887766/stock') {
          return json({ id: 'MLBU99887766', user_id: 900000001, locations: [{ type: 'selling_address', quantity: 5 }] }, 200, { 'x-version': '1' });
        }
        if (url.pathname === '/items/validate' && request.method === 'POST') {
          validateCalls++;
          const body = await request.json() as Record<string, unknown>;
          if (failValidationWithoutPic && !Array.isArray(body.pictures)) {
            return json({
              message: 'body.invalid_fields',
              error: 'validation_error',
              status: 400,
              cause: [{ department: 'items', cause_id: 145, type: 'error', code: 'item.pictures.without_main', references: ['item.pictures'], message: 'The pictures field is required' }],
            }, 400);
          }
          return new Response(null, { status: 204 });
        }
        if (url.pathname === '/items' && request.method === 'POST') {
          publishCalls++;
          existingItems = ['MLB1122334455'];
          return json({
            id: 'MLB1122334455',
            seller_id: 900000001,
            status: 'active',
            category_id: 'MLB9198',
            price: 10,
            currency_id: 'BRL',
            available_quantity: 5,
            user_product_id: 'MLBU99887766',
          }, 201);
        }
        return json({}, 404);
      },
    });

    // Lista vazia inicialmente
    const emptySearch = await lifecycleClient.listSellerItems({ sellerSku: 'SKU-MELI-TESTE-01' });
    expect(emptySearch.items).toEqual([]);
    expect(emptySearch.matchingItems).toEqual([]);
    expect(emptySearch.selectedItem).toBeNull();

    // Readiness local distingue missingRequiredAttributes=[] de falta de pictures / GTIN condicional
    const [caps, cat] = await Promise.all([
      lifecycleClient.inspectSellerCapabilities(),
      lifecycleClient.inspectCategory('MLB9198'),
    ]);
    const readinessWithoutPic = evaluateMeliPublishReadiness({
      title: 'Item de Teste - Por Favor, Não Ofertar',
      categoryId: 'MLB9198',
      price: 10,
      availableQuantity: 5,
      attributes: [
        { id: 'BRAND', value_name: 'Genérica' },
        { id: 'MODEL', value_name: 'Item de Teste' },
        { id: 'EMPTY_GTIN_REASON', value_id: '17055160', value_name: 'O produto não tem código cadastrado' },
        { id: 'SELLER_SKU', value_name: 'SKU-MELI-TESTE-01' },
      ],
    }, caps, cat);
    expect(readinessWithoutPic.provesOfficialAcceptance).toBe(false);
    expect(readinessWithoutPic.missingRequiredAttributes).toEqual([]);
    expect(readinessWithoutPic.missingConditionalGtinOrReason).toBe(false);
    expect(readinessWithoutPic.missingPictures).toBe(true);
    expect(readinessWithoutPic.readyForOfficialValidate).toBe(false);

    // POST /items/validate sem foto retorna valid=false com cause item.pictures.without_main (sem criar anúncio)
    const invalidRes = await lifecycleClient.validateTestItem({
      title: 'Item de Teste - Por Favor, Não Ofertar',
      categoryId: 'MLB9198',
      price: 10,
      availableQuantity: 5,
      attributes: [{ id: 'BRAND', value_name: 'Genérica' }, { id: 'MODEL', value_name: 'Item de Teste' }],
    });
    expect(invalidRes.valid).toBe(false);
    expect(invalidRes.httpStatus).toBe(400);
    expect(invalidRes.diagnostics?.causes[0]?.code).toBe('item.pictures.without_main');
    expect(publishCalls).toBe(0);

    // Com foto HTTPS válida, POST /items/validate (204 No Content) aprova e publishTestItem publica 1 anúncio
    const validRes = await lifecycleClient.validateTestItem({
      title: 'Item de Teste - Por Favor, Não Ofertar',
      categoryId: 'MLB9198',
      price: 10,
      availableQuantity: 5,
      pictureUrls: ['https://hub.example.com/assets/omnihub-logo-CX7a0rgN.png'],
      attributes: [
        { id: 'BRAND', value_name: 'Genérica' },
        { id: 'MODEL', value_name: 'Item de Teste' },
        { id: 'EMPTY_GTIN_REASON', value_id: '17055160' },
        { id: 'SELLER_SKU', value_name: 'SKU-MELI-TESTE-01' },
      ],
    });
    expect(validRes.valid).toBe(true);
    expect(validRes.httpStatus).toBe(204);

    const createdItem = await lifecycleClient.publishTestItem({
      title: 'Item de Teste - Por Favor, Não Ofertar',
      categoryId: 'MLB9198',
      price: 10,
      availableQuantity: 5,
      pictureUrls: ['https://hub.example.com/assets/omnihub-logo-CX7a0rgN.png'],
      attributes: [
        { id: 'BRAND', value_name: 'Genérica' },
        { id: 'MODEL', value_name: 'Item de Teste' },
        { id: 'EMPTY_GTIN_REASON', value_id: '17055160' },
        { id: 'SELLER_SKU', value_name: 'SKU-MELI-TESTE-01' },
      ],
      checkExistingBeforePublish: true,
      expectedSku: 'SKU-MELI-TESTE-01',
      validateBeforePost: true,
    });
    expect(createdItem.id).toBe('MLB1122334455');
    expect(publishCalls).toBe(1);

    // Nova consulta encontra o anúncio existente pelo SKU e impede segunda publicação (publishCalls permanece 1)
    const foundSearch = await lifecycleClient.listSellerItems({ sellerSku: 'SKU-MELI-TESTE-01' });
    expect(foundSearch.matchingItems.length).toBe(1);
    expect(foundSearch.selectedItem?.id).toBe('MLB1122334455');
    expect(foundSearch.selectedItem?.sellerSku).toBe('SKU-MELI-TESTE-01');
    expect(foundSearch.selectedItem?.stockModel).toBe('user_product_selling_address');

    const dupErr = await rejected(
      lifecycleClient.publishTestItem({
        title: 'Item de Teste - Por Favor, Não Ofertar',
        categoryId: 'MLB9198',
        price: 10,
        availableQuantity: 5,
        pictureUrls: ['https://hub.example.com/assets/omnihub-logo-CX7a0rgN.png'],
        checkExistingBeforePublish: true,
        expectedSku: 'SKU-MELI-TESTE-01',
      }),
      'ADAPTER_INVALID_CONTEXT',
    );
    expect(dupErr.status).toBe(409);
    expect(publishCalls).toBe(1);
  });

  test('TASK-018: parseImageDimensions e verifyTestPictureAsset exigem HTTPS e dimensões mínimas 500x500 px', async () => {
    function makePngHeader(width: number, height: number): Uint8Array {
      const buf = new Uint8Array(32);
      buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
      buf.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8);
      const view = new DataView(buf.buffer);
      view.setUint32(16, width, false);
      view.setUint32(20, height, false);
      buf[24] = 8;
      buf[25] = 2;
      return buf;
    }

    expect(parseImageDimensions(makePngHeader(1254, 1254))).toEqual({
      format: 'png',
      width: 1254,
      height: 1254,
      colorType: 2,
    });

    await rejected(verifyTestPictureAsset('http://insecure.example.com/pic.png'), 'ADAPTER_INVALID_PAYLOAD');
    await rejected(verifyTestPictureAsset('https://user:pass@example.com/pic.png'), 'ADAPTER_INVALID_PAYLOAD');

    await rejected(
      verifyTestPictureAsset('https://hub.example.com/small.png', async () => new Response(makePngHeader(400, 400), { status: 200, headers: { 'Content-Type': 'image/png' } })),
      'ADAPTER_INVALID_PAYLOAD',
    );

    const verified = await verifyTestPictureAsset(
      'https://hub.example.com/assets/omnihub-logo-CX7a0rgN.png',
      async () => new Response(makePngHeader(1254, 1254), { status: 200, headers: { 'Content-Type': 'image/png' } }),
    );
    expect(verified.width).toBe(1254);
    expect(verified.height).toBe(1254);
    expect(verified.meetsMinimum500x500).toBe(true);
    expect(verified.meetsRecommended1200x1200).toBe(true);
  });

  test('TASK-018: /items/validate preserva HTTP 400 e distingue warnings-only (4053/4029) de mistura error/warning, 400 vazio e tipo unknown sem exigir SkipValidate', async () => {
    const shippingWarningsBody = {
      message: 'Validation error',
      error: 'validation_error',
      status: 400,
      cause: [
        {
          department: 'shipping',
          cause_id: 4053,
          type: 'warning',
          code: 'shipping.lost_me1_by_user',
          references: ['user.shipping_preferences.modes'],
          message: 'User has not mode me1',
        },
        {
          department: 'shipping',
          cause_id: 4029,
          type: 'warning',
          code: 'shipping.me2_adoption_mandatory',
          references: ['shipping.modes', 'user.shipping_preferences.option'],
          message: 'ME2 adoption is mandatory for the user',
        },
      ],
    };

    // 1. Somente warnings em validation_error HTTP 400 -> VALID_WITH_WARNINGS (preserva 400 e causes, nunca declara 204)
    const warningsOnlyClassified = classifyMeliValidationResponse(400, shippingWarningsBody);
    expect(warningsOnlyClassified.httpStatus).toBe(400);
    expect(warningsOnlyClassified.outcome).toBe('VALID_WITH_WARNINGS');
    expect(warningsOnlyClassified.valid).toBe(true);
    expect(warningsOnlyClassified.canProceedToPublish).toBe(true);
    expect(warningsOnlyClassified.warningsOnly).toBe(true);
    expect(warningsOnlyClassified.hasWarnings).toBe(true);
    expect(warningsOnlyClassified.warningsCount).toBe(2);
    expect(warningsOnlyClassified.blockingErrorsCount).toBe(0);
    expect(warningsOnlyClassified.unknownCausesCount).toBe(0);
    expect(warningsOnlyClassified.warnings.map(w => w.code)).toEqual([
      'shipping.lost_me1_by_user',
      'shipping.me2_adoption_mandatory',
    ]);
    expect(warningsOnlyClassified.diagnostics?.httpStatus).toBe(400);
    expect(warningsOnlyClassified.diagnostics?.externalError).toBe('validation_error');
    expect(warningsOnlyClassified.diagnostics?.causes).toHaveLength(2);

    // 2. Mistura error + warning -> INVALID_BLOCKED (bloqueia publicação)
    const mixedClassified = classifyMeliValidationResponse(400, {
      message: 'Validation error',
      error: 'validation_error',
      status: 400,
      cause: [
        ...shippingWarningsBody.cause,
        {
          department: 'items',
          cause_id: 145,
          type: 'error',
          code: 'item.pictures.without_main',
          references: ['item.pictures'],
          message: 'The pictures field is required',
        },
      ],
    });
    expect(mixedClassified.httpStatus).toBe(400);
    expect(mixedClassified.outcome).toBe('INVALID_BLOCKED');
    expect(mixedClassified.valid).toBe(false);
    expect(mixedClassified.canProceedToPublish).toBe(false);
    expect(mixedClassified.warningsOnly).toBe(false);
    expect(mixedClassified.warningsCount).toBe(2);
    expect(mixedClassified.blockingErrorsCount).toBe(1);
    expect(mixedClassified.blockingCauses.map(c => c.code)).toEqual(['item.pictures.without_main']);

    // 3. HTTP 400 com causes vazias -> INVALID_BLOCKED (bloqueia publicação)
    const empty400Classified = classifyMeliValidationResponse(400, {
      message: 'Validation error',
      error: 'validation_error',
      status: 400,
      cause: [],
    });
    expect(empty400Classified.httpStatus).toBe(400);
    expect(empty400Classified.outcome).toBe('INVALID_BLOCKED');
    expect(empty400Classified.valid).toBe(false);
    expect(empty400Classified.canProceedToPublish).toBe(false);
    expect(empty400Classified.warningsOnly).toBe(false);
    expect(empty400Classified.diagnostics?.causes).toEqual([]);

    // 4. Causa com tipo desconhecido ou sem type explícito -> INVALID_BLOCKED (bloqueia publicação)
    const unknownTypeClassified = classifyMeliValidationResponse(400, {
      message: 'Validation error',
      error: 'validation_error',
      status: 400,
      cause: [
        {
          department: 'shipping',
          cause_id: 4029,
          type: 'warning',
          code: 'shipping.me2_adoption_mandatory',
          references: ['shipping.modes'],
        },
        {
          department: 'items',
          cause_id: 999,
          type: 'mystery_severity',
          code: 'item.mystery_check',
          references: ['item'],
        },
      ],
    });
    expect(unknownTypeClassified.outcome).toBe('INVALID_BLOCKED');
    expect(unknownTypeClassified.valid).toBe(false);
    expect(unknownTypeClassified.canProceedToPublish).toBe(false);
    expect(unknownTypeClassified.warningsOnly).toBe(false);
    expect(unknownTypeClassified.unknownCausesCount).toBe(1);
    expect(unknownTypeClassified.blockingCauses[0]).toMatchObject({
      type: 'unknown',
      code: 'item.mystery_check',
    });

    // 5. E2E no MeliClient: validateTestItem + publishTestItem(validateBeforePost=true) permite publicar quando /items/validate retorna somente warnings (sem SkipValidate) e bloqueia quando há mistura
    let validateMode: 'warnings_only' | 'mixed_error' | 'empty_400' | 'unknown_type' = 'warnings_only';
    let postItemsCalls = 0;
    const validateClient = new MeliClient({
      ...defaults,
      transport: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === '/users/me') {
          return json({ id: 900000001, site_id: 'MLB', tags: ['test_user', 'user_product_seller'] });
        }
        if (url.pathname === '/items/validate' && request.method === 'POST') {
          if (validateMode === 'warnings_only') return json(shippingWarningsBody, 400);
          if (validateMode === 'mixed_error') {
            return json({
              error: 'validation_error',
              message: 'Validation error',
              cause: [
                ...shippingWarningsBody.cause,
                { department: 'items', cause_id: 145, type: 'error', code: 'item.pictures.without_main', references: ['item.pictures'] },
              ],
            }, 400);
          }
          if (validateMode === 'empty_400') {
            return json({ error: 'validation_error', message: 'Empty causes', cause: [] }, 400);
          }
          return json({
            error: 'validation_error',
            message: 'Unknown cause type',
            cause: [{ department: 'items', code: 'item.untyped_cause' }],
          }, 400);
        }
        if (url.pathname === '/items' && request.method === 'POST') {
          postItemsCalls++;
          return json({
            id: 'MLB6655443322',
            seller_id: 900000001,
            status: 'paused',
            category_id: 'MLB9198',
            price: 10,
            currency_id: 'BRL',
            available_quantity: 5,
            user_product_id: 'MLBU66554433',
          }, 201);
        }
        return json({}, 404);
      },
    });

    const pubInput = {
      title: 'Item de Teste - Por Favor, Não Ofertar',
      categoryId: 'MLB9198',
      price: 10,
      availableQuantity: 5,
      shippingMode: 'me2' as const,
      pictureUrls: ['https://hub.example.com/assets/omnihub-logo-CX7a0rgN.png'],
      validateBeforePost: true,
    };

    const valWarningsRes = await validateClient.validateTestItem(pubInput);
    expect(valWarningsRes.httpStatus).toBe(400);
    expect(valWarningsRes.outcome).toBe('VALID_WITH_WARNINGS');
    expect(valWarningsRes.warningsOnly).toBe(true);
    expect(valWarningsRes.canProceedToPublish).toBe(true);

    const publishedWithWarnings = await validateClient.publishTestItem(pubInput);
    expect(postItemsCalls).toBe(1);
    expect(publishedWithWarnings.id).toBe('MLB6655443322');
    expect(publishedWithWarnings.validationOutcome).toBe('VALID_WITH_WARNINGS');
    expect(publishedWithWarnings.validationHttpStatus).toBe(400);
    expect(publishedWithWarnings.validationWarnings?.map(w => w.code)).toEqual([
      'shipping.lost_me1_by_user',
      'shipping.me2_adoption_mandatory',
    ]);

    for (const blockedMode of ['mixed_error', 'empty_400', 'unknown_type'] as const) {
      validateMode = blockedMode;
      const err = await rejected(validateClient.publishTestItem(pubInput), 'MELI_HTTP_ERROR');
      expect(err.status).toBe(400);
      expect(postItemsCalls).toBe(1);
    }
  });

  test('TASK-018: inspectItem e activateTestItem diagnosticam sub_status/shipping/conta, ativam paused voluntário sem retry cego, são idempotentes em active e bloqueiam under_review/moderação/sem saldo/outro dono', async () => {
    let currentItemState: Record<string, unknown> = {
      id: 'MLB4433221100',
      seller_id: 900000001,
      family_name: 'Item de Teste - Por Favor, Não Ofertar',
      category_id: 'MLB9198',
      status: 'paused',
      sub_status: [],
      tags: ['test_item', 'user_product_listing', 'good_quality_thumbnail', 'APP_USR-leaked-tag-must-drop'],
      channels: ['marketplace'],
      buying_mode: 'buy_it_now',
      listing_type_id: 'gold_special',
      condition: 'new',
      domain_id: 'MLB-TOOL_AND_CONSTRUCTION_SUPPLIES',
      price: 10,
      currency_id: 'BRL',
      available_quantity: 5,
      sold_quantity: 0,
      user_product_id: 'MLBU44332211',
      pictures: [{ id: 'PIC1' }],
      attributes: [{ id: 'SELLER_SKU', value_name: 'SKU-MELI-TESTE-01' }],
      shipping: {
        mode: 'not_specified',
        logistic_type: 'not_specified',
        local_pick_up: false,
        free_shipping: false,
        store_pick_up: false,
        tags: ['adoption_required'],
      },
    };
    let sellerAccountStatus: Record<string, unknown> = {
      site_status: 'active',
      mercadoenvios: 'not_accepted',
      required_action: '',
      sell: { allow: true, codes: [] },
    };
    let putCalls = 0;
    let putResponseOverride: (() => Response) | null = null;

    const client = new MeliClient({
      ...defaults,
      transport: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === '/users/me') {
          return json({
            id: 900000001,
            site_id: 'MLB',
            tags: ['test_user', 'user_product_seller', 'normal'],
            status: sellerAccountStatus,
          });
        }
        if (url.pathname === '/items/MLB4433221100' && request.method === 'GET') {
          return json(currentItemState);
        }
        if (url.pathname === '/user-products/MLBU44332211/stock' && request.method === 'GET') {
          return json(
            { id: 'MLBU44332211', user_id: 900000001, locations: [{ type: 'selling_address', quantity: Number(currentItemState.available_quantity ?? 5) }] },
            200,
            { 'x-version': '2' },
          );
        }
        if (url.pathname === '/items/MLB4433221100' && request.method === 'PUT') {
          putCalls++;
          const body = await request.json() as Record<string, unknown>;
          expect(body).toEqual({ status: 'active' });
          if (putResponseOverride) return putResponseOverride();
          currentItemState = { ...currentItemState, status: 'active', sub_status: [] };
          return json(currentItemState, 200);
        }
        return json({}, 404);
      },
    });

    // 1. Inspeção de item em paused voluntário (sub_status=[]) com shipping.mode=not_specified e mercadoenvios=not_accepted
    const inspectedPaused = await client.inspectItem('MLB4433221100');
    expect(inspectedPaused.status).toBe('paused');
    expect(inspectedPaused.subStatus).toEqual([]);
    expect(inspectedPaused.itemTags).toEqual(['test_item', 'user_product_listing', 'good_quality_thumbnail']);
    expect(inspectedPaused.shippingMode).toBe('not_specified');
    expect(inspectedPaused.shippingLogisticType).toBe('not_specified');
    expect(inspectedPaused.shippingTags).toEqual(['adoption_required']);
    expect(inspectedPaused.sellerAccountStatus.mercadoEnviosStatus).toBe('not_accepted');
    expect(inspectedPaused.stateDiagnosis).toMatchObject({
      category: 'PAUSED_VOLUNTARY',
      canActivate: true,
      isAlreadyActive: false,
      reasonCode: 'PAUSED_VOLUNTARY',
      irAddressReadiness: 'NOT_SPECIFIED_RISK_NO_RECEIVER_ADDRESS',
      shippingAdvisoryCodes: [
        'shipping.mode_not_specified',
        'shipping.adoption_required',
        'seller.mercadoenvios_not_accepted',
      ],
    });

    // 2. Bloqueia under_review / picture_downloading_pending sem chamar PUT
    currentItemState = { ...currentItemState, status: 'paused', sub_status: ['picture_downloading_pending'] };
    await rejected(client.activateTestItem('MLB4433221100', { expectedSku: 'SKU-MELI-TESTE-01', expectedAvailableQuantity: 5 }), 'MELI_ITEM_UNDER_REVIEW');
    expect(putCalls).toBe(0);

    currentItemState = { ...currentItemState, status: 'under_review', sub_status: ['waiting_for_patch'] };
    await rejected(client.activateTestItem('MLB4433221100', { expectedSku: 'SKU-MELI-TESTE-01', expectedAvailableQuantity: 5 }), 'MELI_ITEM_UNDER_REVIEW');
    expect(putCalls).toBe(0);

    // 3. Bloqueia moderação / forbidden / conta restrita sem chamar PUT
    currentItemState = { ...currentItemState, status: 'paused', sub_status: ['forbidden'] };
    await rejected(client.activateTestItem('MLB4433221100', { expectedSku: 'SKU-MELI-TESTE-01', expectedAvailableQuantity: 5 }), 'MELI_ITEM_BLOCKED_OR_MODERATED');
    expect(putCalls).toBe(0);

    currentItemState = { ...currentItemState, status: 'paused', sub_status: [] };
    sellerAccountStatus = { ...sellerAccountStatus, sell: { allow: false, codes: ['pending_identity'] } };
    await rejected(client.activateTestItem('MLB4433221100', { expectedSku: 'SKU-MELI-TESTE-01', expectedAvailableQuantity: 5 }), 'MELI_ITEM_BLOCKED_OR_MODERATED');
    expect(putCalls).toBe(0);
    sellerAccountStatus = { ...sellerAccountStatus, sell: { allow: true, codes: [] } };

    // 4. Bloqueia falta de saldo ou item closed sem chamar PUT
    currentItemState = { ...currentItemState, status: 'paused', sub_status: ['out_of_stock'], available_quantity: 0 };
    await rejected(client.activateTestItem('MLB4433221100', { expectedSku: 'SKU-MELI-TESTE-01', expectedAvailableQuantity: 5 }), 'MELI_ITEM_OUT_OF_STOCK');
    expect(putCalls).toBe(0);

    currentItemState = { ...currentItemState, status: 'closed', sub_status: [], available_quantity: 5 };
    await rejected(client.activateTestItem('MLB4433221100', { expectedSku: 'SKU-MELI-TESTE-01', expectedAvailableQuantity: 5 }), 'MELI_ITEM_CLOSED');
    expect(putCalls).toBe(0);

    // 5. Falha 503 no PUT /items/:id NÃO faz retry cego (putCalls incrementa exatamente 1 vez)
    currentItemState = { ...currentItemState, status: 'paused', sub_status: [], available_quantity: 5 };
    putResponseOverride = () => json({ message: 'service unavailable', error: 'internal_error' }, 503);
    await rejected(client.activateTestItem('MLB4433221100', { expectedSku: 'SKU-MELI-TESTE-01', expectedAvailableQuantity: 5 }), 'MELI_HTTP_ERROR');
    expect(putCalls).toBe(1);

    // 6. Se o PUT retornar 200 mas a releitura mostrar que o anúncio permaneceu paused/under_review, falha fechado com MELI_ITEM_ACTIVATION_FAILED
    putResponseOverride = () => {
      currentItemState = { ...currentItemState, status: 'paused', sub_status: ['waiting_for_patch'] };
      return json({ ...currentItemState, status: 'active', sub_status: [] }, 200);
    };
    await rejected(client.activateTestItem('MLB4433221100', { expectedSku: 'SKU-MELI-TESTE-01', expectedAvailableQuantity: 5 }), 'MELI_ITEM_ACTIVATION_FAILED');
    expect(putCalls).toBe(2);

    // 7. Ativação bem-sucedida a partir de paused voluntário executa 1 PUT e confirma active na releitura
    putResponseOverride = null;
    currentItemState = { ...currentItemState, status: 'paused', sub_status: [], available_quantity: 5 };
    const activated = await client.activateTestItem('MLB4433221100', {
      expectedSku: 'SKU-MELI-TESTE-01',
      expectedAvailableQuantity: 5,
    });
    expect(putCalls).toBe(3);
    expect(activated.action).toBe('ACTIVATED');
    expect(activated.putExecuted).toBe(true);
    expect(activated.previousStatus).toBe('paused');
    expect(activated.currentStatus).toBe('active');
    expect(activated.after.status).toBe('active');
    expect(activated.after.stateDiagnosis.category).toBe('ACTIVE');

    // 8. Chamada subsequente com item já active é idempotente (ALREADY_ACTIVE, putExecuted=false, sem novo PUT)
    const idempotent = await client.activateTestItem('MLB4433221100', {
      expectedSku: 'SKU-MELI-TESTE-01',
      expectedAvailableQuantity: 5,
    });
    expect(putCalls).toBe(3);
    expect(idempotent.action).toBe('ALREADY_ACTIVE');
    expect(idempotent.putExecuted).toBe(false);
    expect(idempotent.currentStatus).toBe('active');
  });

  test('TASK-018: loadOrderInput falha honestamente com MELI_HTTP_ERROR (403) em billing_info, sem bypass mesmo com campos presentes, e preserva partialRaw + diagnostics sanitizados', async () => {
    const clientNoShip403 = new MeliClient({
      ...defaults,
      transport: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === `/orders/${noShipping403.order.id}`) return json(noShipping403.order);
        if (url.pathname === `/orders/billing-info/MLB/${noShipping403.order.buyer.billing_info.id}`) {
          return json(noShipping403.billingInfoForbidden.body, 403);
        }
        return json({}, 404);
      },
    });

    const err = await rejected(clientNoShip403.loadOrderInput(String(noShipping403.order.id)), 'MELI_HTTP_ERROR');
    expect(err.status).toBe(403);
    expect(err.diagnostics?.httpStatus).toBe(403);
    expect(err.diagnostics?.logicalEndpoint).toBe('/orders/billing-info/MLB/:id');
    expect(err.diagnostics?.externalCode).toBe('PA_UNAUTHORIZED_RESULT_FROM_POLICIES');
    expect(err.diagnostics?.blockedBy).toBe('PolicyAgent');
    expect(err.diagnostics?.externalMessage).toBe('Acesso negado pela política do Mercado Livre (403).');
    expect(err.diagnostics?.causes.map(c => c.code)).toEqual([
      'billing_info.http_403_forbidden',
      'shipping.no_shipping_address_in_order',
      'customer.document_number_missing',
      'customer.email_missing',
    ]);
    expect((err.partialRaw as { order?: { id: unknown } })?.order?.id).toBe(noShipping403.order.id);

    const masked = inspectRawSnapshot('MERCADO_LIVRE', {
      ...(err.partialRaw as Record<string, unknown>),
      diagnostics: err.diagnostics,
    }) as { order: { id: unknown; buyer: { redacted: boolean }; seller: { redacted: boolean }; shipping: { redacted: boolean } }; diagnostics: { httpStatus: number; externalCode: string } };
    expect(masked.order.id).toBe(noShipping403.order.id);
    expect(masked.order.buyer).toEqual({ redacted: true });
    expect(masked.order.seller).toEqual({ redacted: true });
    expect(masked.order.shipping).toEqual({ redacted: true });
    expect(masked.diagnostics.httpStatus).toBe(403);
    expect(masked.diagnostics.externalCode).toBe('PA_UNAUTHORIZED_RESULT_FROM_POLICIES');

    // Anti-bypass: mesmo que /orders/:id + /shipments/:id já contenham TODOS os campos da IR,
    // 403 em /orders/billing-info/MLB/:id DEVE continuar falhando honestamente com MELI_HTTP_ERROR (403)!
    const fullOrderWithBillingRef = {
      ...legacy,
      id: '2000000000000099',
      buyer: {
        ...legacy.buyer,
        billing_info: { ...legacy.buyer.billing_info, id: '700000099' },
      },
      shipping: { id: '800000001', receiver_address: legacy.shipping.receiver_address },
    };
    const clientAllFieldsBut403 = new MeliClient({
      ...defaults,
      transport: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === '/orders/2000000000000099') return json(fullOrderWithBillingRef);
        if (url.pathname === '/shipments/800000001') return json(enriched.shipment);
        if (url.pathname === '/orders/billing-info/MLB/700000099') return json(noShipping403.billingInfoForbidden.body, 403);
        return json({}, 404);
      },
    });
    const antiBypassErr = await rejected(clientAllFieldsBut403.loadOrderInput('2000000000000099'), 'MELI_HTTP_ERROR');
    expect(antiBypassErr.status).toBe(403);
    expect(antiBypassErr.diagnostics?.logicalEndpoint).toBe('/orders/billing-info/MLB/:id');
    expect(antiBypassErr.diagnostics?.externalCode).toBe('PA_UNAUTHORIZED_RESULT_FROM_POLICIES');
    expect(antiBypassErr.diagnostics?.causes.map(c => c.code)).toEqual(['billing_info.http_403_forbidden']);

    // Erro de recurso pertencente a outro vendedor NÃO grava partialRaw
    const foreignOrderClient = new MeliClient({
      ...defaults,
      transport: async () => json({ ...noShipping403.order, seller: { id: 900000999 } }),
    });
    const foreignErr = await rejected(foreignOrderClient.loadOrderInput(String(noShipping403.order.id)), 'ADAPTER_RESOURCE_MISMATCH');
    expect(foreignErr.partialRaw).toBeUndefined();
  });

  test('TASK-018: inspectOrderResources diagnostica /orders, /billing-info 403, /shipments skip, escopos urn:ml:*/read-only, propaga 401 e bloqueia sintéticos/outro vendedor', async () => {
    let billingMode: '403' | '200' | '401' = '403';
    const client = new MeliClient({
      ...defaults,
      transport: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === '/oauth/token') return json(grant);
        if (url.pathname === '/users/me') return json(identity);
        if (url.pathname === `/orders/${noShipping403.order.id}`) return json(noShipping403.order);
        if (url.pathname === '/orders/2000000000000088') {
          return json({ ...noShipping403.order, id: '2000000000000088', seller: { id: 900000999 } });
        }
        if (url.pathname === `/orders/billing-info/MLB/${noShipping403.order.buyer.billing_info.id}`) {
          if (billingMode === '401') return json({ error: 'unauthorized' }, 401);
          if (billingMode === '403') return json(noShipping403.billingInfoForbidden.body, 403);
          return json(noShipping403.billingInfoAuthorized);
        }
        if (url.pathname === `/users/${identity.id}/applications/${defaults.clientId}`) {
          return json({
            user_id: identity.id,
            app_id: Number(defaults.clientId),
            scopes: [
              'read',
              'write',
              'offline_access',
              'urn:ml:mktp:orders-shipments:/read-only',
              'urn:ml:mktp:publish-sync:/read-write',
              'https://evil.example/leak?token=APP_USR-123',
            ],
          });
        }
        return json({}, 404);
      },
    });

    await rejected(client.inspectOrderResources('2000000000000001'), 'ADAPTER_INVALID_PAYLOAD');
    await rejected(client.inspectOrderResources('2000000000000088'), 'ADAPTER_RESOURCE_MISMATCH');

    const insp403 = await client.inspectOrderResources(String(noShipping403.order.id));
    expect(insp403.orderProbe).toMatchObject({ logicalEndpoint: '/orders/:id', httpStatus: 200, ok: true });
    expect(insp403.shipmentProbe).toMatchObject({ logicalEndpoint: '/shipments/:id', called: false, skipReason: 'NO_SHIPPING_ID_IN_ORDER' });
    expect(insp403.billingInfoProbe).toMatchObject({
      logicalEndpoint: '/orders/billing-info/MLB/:id',
      called: true,
      httpStatus: 403,
      ok: false,
      diagnostics: {
        httpStatus: 403,
        externalCode: 'PA_UNAUTHORIZED_RESULT_FROM_POLICIES',
        blockedBy: 'PolicyAgent',
      },
    });
    expect(insp403.applicationScopes).toEqual([
      'read',
      'write',
      'offline_access',
      'urn:ml:mktp:orders-shipments:/read-only',
      'urn:ml:mktp:publish-sync:/read-write',
    ]);
    expect(insp403.irReadiness.readyForDirectCanonicalIr).toBe(false);
    expect(insp403.irReadiness.missingCanonicalFields).toEqual([
      'shippingAddress',
      'customer.documentNumber',
      'customer.email',
    ]);
    expect(insp403.irReadiness.blockingReasons).toEqual([
      'shipping.id_null_no_shipping',
      'billing_info.http_403_PA_UNAUTHORIZED_RESULT_FROM_POLICIES',
      'buyer.email_omitted_by_orders_api',
    ]);

    billingMode = '200';
    const insp200 = await client.inspectOrderResources(String(noShipping403.order.id));
    expect(insp200.billingInfoProbe.ok).toBe(true);
    expect(insp200.irReadiness.missingCanonicalFields).toEqual(['shippingAddress', 'customer.email']);
    expect(JSON.stringify(insp200)).not.toContain('123.456.789-01');
    expect(JSON.stringify(insp200)).not.toContain('12345678901');

    // 401 deve propagar (não ser engolido como probe) para o custódio invalidar token revogado
    billingMode = '401';
    const err401 = await rejected(client.inspectOrderResources(String(noShipping403.order.id)), 'MELI_HTTP_ERROR');
    expect(err401.status).toBe(401);
  });

  test('TASK-018: sanitização de diagnósticos remove tokens, URLs, emails, CPF/CNPJ, CEP e caminhos numéricos concretos', () => {
    const dirty = 'Erro em https://api.mercadolibre.com/orders/2000000000000999?access_token=APP_USR-999-secret para CPF 123.456.789-01 CNPJ 12.345.678/0001-90 CEP 01001-000 e buyer@teste.com';
    const clean = sanitizeMeliDiagnosticText(dirty);
    expect(clean).not.toContain('2000000000000999');
    expect(clean).not.toContain('APP_USR-999-secret');
    expect(clean).not.toContain('123.456.789-01');
    expect(clean).not.toContain('12.345.678/0001-90');
    expect(clean).not.toContain('01001-000');
    expect(clean).not.toContain('buyer@teste.com');

    const persisted = extractPersistedJobDiagnostics({
      diagnostics: {
        httpStatus: 403,
        logicalEndpoint: '/orders/billing-info/MLB/:id',
        externalCode: 'PA_UNAUTHORIZED_RESULT_FROM_POLICIES',
        blockedBy: 'PolicyAgent',
        externalMessage: 'Bearer TG-secret-xyz',
        causes: [
          {
            department: 'billing-info',
            type: 'error',
            code: 'billing_info.http_403_forbidden',
            references: ['/orders/billing-info/MLB/:id', '/orders/2000000000000999', 'https://evil.invalid//path', 'APP_USR-leak'],
            message: 'Falha para 12345678901 CEP 59600000 email@example.com',
          },
        ],
      },
    });
    expect(persisted?.logicalEndpoint).toBe('/orders/billing-info/MLB/:id');
    expect(persisted?.causes[0]?.references).toEqual(['/orders/billing-info/MLB/:id']);
    const serialized = JSON.stringify(persisted);
    expect(serialized).not.toContain('TG-secret');
    expect(serialized).not.toContain('APP_USR');
    expect(serialized).not.toContain('2000000000000999');
    expect(serialized).not.toContain('12345678901');
    expect(serialized).not.toContain('59600000');
    expect(serialized).not.toContain('email@example.com');
  });
});
