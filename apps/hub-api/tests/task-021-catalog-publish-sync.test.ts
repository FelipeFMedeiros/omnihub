import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  canonicalOrders,
  catalogDestinationConfigs,
  catalogSyncOperations,
  connectionCredentials,
  connections,
  createDatabase,
  erpDestinations,
  inventoryLedger,
  pipelineJobs,
  products,
  spokeMappings,
  users,
  workspaces,
} from '@omnihub/database';
import { requireTestDatabaseUrl } from '@omnihub/database/testing';
import {
  configureLocalFixtureFaultsForTesting,
  findLocalFixtureCatalogItemsBySku,
  inspectLocalFixtureCountersForTesting,
  mutateLocalFixtureItemForTesting,
  resetLocalFixtureStoreForTesting,
  type MeliTokens,
} from '@omnihub/marketplace-adapters';
import { and, eq, inArray } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app';
import type { ErpTargetBinding, PipelineRuntime } from '../src/config/runtime';
import { loadSecurityEnv } from '../src/config/security';
import { CatalogSyncService } from '../src/services/catalog-sync.service';
import { ConnectionCredentialStore } from '../src/services/connection-credentials';
import { ConnectionRuntime } from '../src/services/connection-runtime';
import { ConnectionsService } from '../src/services/connections.service';
import { CredentialCipher } from '../src/services/credential-cipher';
import { InventoryService } from '../src/services/inventory.service';
import { ManagedMockErpPool } from '../src/services/managed-mock-erp.service';
import { testDatabaseUrl } from './helpers';

const origin = 'http://localhost:5173';
const security = loadSecurityEnv({
  NODE_ENV: 'development',
  PUBLIC_HUB_URL: 'http://localhost:3000',
  CORS_ORIGINS: origin,
  JWT_SECRET: 'task021-jwt-secret-min-32-chars-isolated-test',
  CLOUDFLARE_TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA',
});
const adminToken = 'task021-operator-admin-token-min-32-chars!!';

interface BrowserSession {
  readonly cookie: string;
  readonly csrfToken: string;
  readonly userId: string;
  readonly workspaceId: string;
}

describe.skipIf(!testDatabaseUrl)('TASK-021 — Publicação e sincronização de catálogo e saldo por destino', () => {
  let connection: ReturnType<typeof createDatabase>;
  let app: ReturnType<typeof createApp>;
  let credentialStore: ConnectionCredentialStore;
  let managedPool: ManagedMockErpPool;
  let catalogSync: CatalogSyncService;
  let testRuntime: PipelineRuntime;
  const targets: ErpTargetBinding[] = [];
  const createdWorkspaceIds: string[] = [];
  const createdUserIds: string[] = [];
  let officialTransportHandler: (request: Request) => Promise<Response> = async () =>
    new Response('unmocked official transport', { status: 500 });

  async function registerBrowser(prefix: string): Promise<BrowserSession> {
    const email = `${prefix}-${Bun.randomUUIDv7()}@example.invalid`;
    const res = await app.handle(new Request('http://localhost:3000/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({
        name: `Lojista ${prefix}`,
        email,
        password: 'PasswordSeguro123!',
        turnstileToken: 'valid-turnstile',
      }),
    }));
    expect(res.status).toBe(201);
    const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const payload = await res.json() as {
      user: { id: string };
      workspace: { id: string };
      csrfToken: string;
    };
    createdUserIds.push(payload.user.id);
    createdWorkspaceIds.push(payload.workspace.id);
    return { cookie, csrfToken: payload.csrfToken, userId: payload.user.id, workspaceId: payload.workspace.id };
  }

  function browserRequest(
    session: BrowserSession,
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    body?: unknown,
    overrides?: { csrfToken?: string | null; turnstileToken?: string | null },
  ) {
    const headers: Record<string, string> = { Cookie: session.cookie };
    if (method !== 'GET') {
      headers.Origin = origin;
      if (overrides?.csrfToken !== null) headers['X-CSRF-Token'] = overrides?.csrfToken ?? session.csrfToken;
      if (overrides?.turnstileToken !== null) headers['X-Turnstile-Token'] = overrides?.turnstileToken ?? 'valid-turnstile';
    }
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return app.handle(new Request(`http://localhost:3000${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }));
  }

  async function createOfficialMeliShop(session: BrowserSession, sellerId: string, name: string): Promise<string> {
    const connId = Bun.randomUUIDv7();
    await connection.db.insert(connections).values({
      id: connId,
      workspaceId: session.workspaceId,
      name,
      platform: 'MERCADO_LIVRE',
      transportMode: 'OFFICIAL_TEST_USER',
      externalAccountId: sellerId,
      state: 'ACTIVE',
      credentialState: 'CONNECTED',
    });
    const tokens: MeliTokens = {
      accessToken: `APP_USR-secret-t21-${sellerId}`,
      refreshToken: `TG-secret-t21-${sellerId}`,
      expiresAt: Date.now() + 3_600_000,
      userId: sellerId,
    };
    const envelope = credentialStore.cipher.seal(tokens, credentialStore.scope(session.workspaceId, connId));
    await connection.db.insert(connectionCredentials).values({
      workspaceId: session.workspaceId,
      connectionId: connId,
      appId: credentialStore.settings.clientId,
      envelope,
      phase: 'READY',
    });
    return connId;
  }

  beforeAll(async () => {
    const dbUrl = requireTestDatabaseUrl(testDatabaseUrl!);
    connection = createDatabase(dbUrl, 10);
    await migrate(connection.db, {
      migrationsFolder: fileURLToPath(new URL('../../../packages/database/drizzle', import.meta.url)),
    });

    const cipher = new CredentialCipher('v1', new Map([['v1', randomBytes(32)]]));
    credentialStore = new ConnectionCredentialStore(connection.db, cipher, {
      clientId: '99990021',
      clientSecret: 'test-meli-client-secret-for-task021',
      redirectUri: 'https://hub.example.invalid/api/oauth/meli/callback',
      publicHubUrl: 'https://hub.example.invalid',
      returnUrl: 'https://hub.example.invalid/connections',
      transport: request => officialTransportHandler(request),
    });

    managedPool = new ManagedMockErpPool(connection.db, targets, { masterSecret: security.jwtSecret });
    const connRuntime = new ConnectionRuntime(
      connection.db,
      new ConnectionsService(connection.db, credentialStore),
      [],
      targets,
      managedPool,
    );
    const runtime: PipelineRuntime = {
      adminToken,
      webhookSecret: 'task021-webhook-secret-min-32-chars-unused!!',
      erpUrl: 'http://127.0.0.1:3002',
      mockAdminToken: 'task021-mock-admin-token-min-32-chars-unused',
      pipelines: [],
      erpTargets: targets,
      connectionRuntime: connRuntime,
      managedMockErp: managedPool,
    };
    testRuntime = runtime;
    catalogSync = new CatalogSyncService(connection.db, runtime);
    runtime.catalogSync = catalogSync;
    connRuntime.catalogSync = catalogSync;

    app = createApp({
      db: connection.db,
      corsOrigins: [origin],
      runtime,
      security,
      siteverifyFetch: async (_url, init) => {
        const body = init?.body ? String(init.body) : '';
        if (body.includes('INVALID_TOKEN')) {
          return Response.json({ success: false, 'error-codes': ['invalid-input-response'] });
        }
        return Response.json({ success: true, hostname: 'example.com' });
      },
    });
  });

  afterAll(async () => {
    resetLocalFixtureStoreForTesting();
    if (createdWorkspaceIds.length > 0) {
      await connection.db.delete(catalogSyncOperations).where(inArray(catalogSyncOperations.workspaceId, createdWorkspaceIds));
      await connection.db.delete(catalogDestinationConfigs).where(inArray(catalogDestinationConfigs.workspaceId, createdWorkspaceIds));
      await connection.db.delete(pipelineJobs).where(inArray(pipelineJobs.workspaceId, createdWorkspaceIds));
      await connection.db.delete(inventoryLedger).where(inArray(inventoryLedger.workspaceId, createdWorkspaceIds));
      await connection.db.delete(spokeMappings).where(inArray(spokeMappings.workspaceId, createdWorkspaceIds));
      await connection.db.delete(canonicalOrders).where(inArray(canonicalOrders.workspaceId, createdWorkspaceIds));
      await connection.db.delete(products).where(inArray(products.workspaceId, createdWorkspaceIds));
      await connection.db.delete(connections).where(inArray(connections.workspaceId, createdWorkspaceIds));
      await connection.db.delete(erpDestinations).where(inArray(erpDestinations.workspaceId, createdWorkspaceIds));
      await connection.db.delete(workspaces).where(inArray(workspaces.id, createdWorkspaceIds));
    }
    if (createdUserIds.length > 0) {
      await connection.db.delete(users).where(inArray(users.id, createdUserIds));
    }
    await connection.client.end();
  });

  test('1. Matriz de capacidades (Amazon/Shopee UNSUPPORTED, Mock ERP sem stock sync), consentimento obrigatório e segurança de borda', async () => {
    const session = await registerBrowser('t21-caps');

    const mlLocal = await (await browserRequest(session, 'POST', '/api/v1/connections', {
      name: 'ML Local 21',
      platform: 'MERCADO_LIVRE',
      transportMode: 'LOCAL_FIXTURE',
    })).json() as { id: string };
    const amz = await (await browserRequest(session, 'POST', '/api/v1/connections', {
      name: 'Amazon Sandbox 21',
      platform: 'AMAZON',
      transportMode: 'LOCAL_FIXTURE',
    })).json() as { id: string };
    const shp = await (await browserRequest(session, 'POST', '/api/v1/connections', {
      name: 'Shopee Simulada 21',
      platform: 'SHOPEE',
      transportMode: 'LOCAL_FIXTURE',
    })).json() as { id: string };
    const erp = await (await browserRequest(session, 'POST', '/api/v1/erp-destinations/provision-mock', {})).json() as {
      destination: { id: string };
    };

    const prod = await (await browserRequest(session, 'POST', '/api/v1/inventory', {
      sku: 'SKU-CAP-21',
      title: 'Teclado Compacto 65%',
      basePriceCents: 35000,
      initialStock: 8,
      safetyStock: 1,
      status: 'ACTIVE',
    })).json() as { id: string };

    // Matriz de capacidades
    const destRes = await browserRequest(session, 'GET', `/api/v1/catalog-sync/products/${prod.id}/destinations`);
    expect(destRes.status).toBe(200);
    const destBody = await destRes.json() as {
      destinations: Array<{
        destinationKind: string;
        destinationId: string;
        platform: string | null;
        capabilities: {
          canPublishNew: boolean;
          canSyncStock: boolean;
          unsupportedCode: string | null;
          modeLabel: string;
        };
      }>;
    };
    const rawText = JSON.stringify(destBody);
    expect(rawText).not.toContain('APP_USR');
    expect(rawText).not.toContain('adminToken');

    const mlDest = destBody.destinations.find(d => d.destinationId === mlLocal.id)!;
    const amzDest = destBody.destinations.find(d => d.destinationId === amz.id)!;
    const shpDest = destBody.destinations.find(d => d.destinationId === shp.id)!;
    const erpDest = destBody.destinations.find(d => d.destinationId === erp.destination.id)!;

    expect(mlDest.capabilities.canPublishNew).toBe(true);
    expect(mlDest.capabilities.canSyncStock).toBe(true);
    expect(erpDest.capabilities.canPublishNew).toBe(true);
    expect(erpDest.capabilities.canSyncStock).toBe(false);
    expect(amzDest.capabilities.canPublishNew).toBe(false);
    expect(amzDest.capabilities.unsupportedCode).toBe('CHANNEL_PUBLISH_NOT_SUPPORTED');
    expect(amzDest.capabilities.modeLabel).toBe('SANDBOX_NOT_IMPLEMENTED');
    expect(shpDest.capabilities.canPublishNew).toBe(false);
    expect(shpDest.capabilities.modeLabel).toBe('SIMULATION_NOT_IMPLEMENTED');

    // Sem consentimento -> 422 CONSENT_REQUIRED
    const noConsent = await browserRequest(session, 'POST', `/api/v1/catalog-sync/products/${prod.id}/publish`, {
      idempotencyKey: `no-consent-${Bun.randomUUIDv7()}`,
      consentConfirmed: false,
      targets: [{ destinationKind: 'ERP', destinationId: erp.destination.id, action: 'PUBLISH_NEW' }],
    });
    expect(noConsent.status).toBe(422);

    // Publicar simultaneamente em Amazon + Shopee + Mock ERP: Amazon e Shopee ficam UNSUPPORTED sem bloquear o Mock ERP!
    const multiRes = await browserRequest(session, 'POST', `/api/v1/catalog-sync/products/${prod.id}/publish`, {
      idempotencyKey: `multi-cap-${Bun.randomUUIDv7()}`,
      consentConfirmed: true,
      targets: [
        { destinationKind: 'CONNECTION', destinationId: amz.id, action: 'PUBLISH_NEW' },
        { destinationKind: 'CONNECTION', destinationId: shp.id, action: 'PUBLISH_NEW' },
        { destinationKind: 'ERP', destinationId: erp.destination.id, action: 'PUBLISH_NEW', autoSyncCatalog: true },
      ],
    });
    expect(multiRes.status).toBe(200);
    const multi = await multiRes.json() as {
      summary: { applied: number; unsupported: number };
      operations: Array<{ destinationId: string; status: string; errorCode: string | null }>;
    };
    expect(multi.summary.applied).toBe(1);
    expect(multi.summary.unsupported).toBe(2);
    expect(multi.operations.find(o => o.destinationId === amz.id)?.status).toBe('UNSUPPORTED');
    expect(multi.operations.find(o => o.destinationId === shp.id)?.status).toBe('UNSUPPORTED');
    expect(multi.operations.find(o => o.destinationId === erp.destination.id)?.status).toBe('APPLIED');

    // Segurança: bearer recusado (401 SESSION_REQUIRED), sem CSRF (403) e Turnstile inválido (403)
    const bearerRes = await app.handle(new Request(`http://localhost:3000/api/v1/catalog-sync/products/${prod.id}/destinations`, {
      headers: { Authorization: `Bearer ${adminToken}`, 'X-Workspace-Id': session.workspaceId },
    }));
    expect(bearerRes.status).toBe(401);
    expect((await browserRequest(session, 'POST', `/api/v1/catalog-sync/products/${prod.id}/publish`, {
      idempotencyKey: `csrf-${Bun.randomUUIDv7()}`,
      consentConfirmed: true,
      targets: [{ destinationKind: 'ERP', destinationId: erp.destination.id, action: 'UPDATE_CATALOG' }],
    }, { csrfToken: null })).status).toBe(403);
    expect((await browserRequest(session, 'POST', `/api/v1/catalog-sync/products/${prod.id}/publish`, {
      idempotencyKey: `ts-${Bun.randomUUIDv7()}`,
      consentConfirmed: true,
      targets: [{ destinationKind: 'ERP', destinationId: erp.destination.id, action: 'UPDATE_CATALOG' }],
    }, { turnstileToken: 'INVALID_TOKEN' })).status).toBe(403);
  });

  test('2. Campos obrigatórios ausentes mantêm REQUIRES_DATA/rascunho sem inventar dados; publicação oficial/local + descoberta prévia e duplo clique sem duplicar', async () => {
    const session = await registerBrowser('t21-publish');
    const sellerId = String(710_000_000 + Math.floor(Math.random() * 180_000_000));
    const officialConn = await createOfficialMeliShop(session, sellerId, 'ML Oficial T21');
    const erp = await (await browserRequest(session, 'POST', '/api/v1/erp-destinations/provision-mock', {})).json() as {
      destination: { id: string };
    };

    const remoteItems: Array<Record<string, unknown>> = [];
    let postItemsCalls = 0;
    let validateCalls = 0;

    officialTransportHandler = async (request) => {
      const url = new URL(request.url);
      if (url.pathname === '/users/me') {
        return Response.json({
          id: Number(sellerId),
          site_id: 'MLB',
          tags: ['test_user', 'user_product_seller'],
          status: { site_status: 'active', sell: { allow: true } },
        });
      }
      if (url.pathname === '/sites/MLB/domain_discovery/search') {
        return Response.json([{ category_id: 'MLB9198', category_name: 'Acessórios PC', domain_id: 'MLB-PC', domain_name: 'PC' }]);
      }
      if (url.pathname === '/categories/MLB9198') {
        return Response.json({
          id: 'MLB9198',
          name: 'Acessórios PC',
          settings: { listing_allowed: true, buying_modes: ['buy_it_now'], shipping_modes: ['me2'], minimum_price: 10, max_pictures_per_item: 12, max_title_length: 60, item_conditions: ['new'] },
        });
      }
      if (url.pathname === '/categories/MLB9198/attributes') {
        return Response.json([
          { id: 'BRAND', name: 'Marca', value_type: 'string', tags: { required: true }, values: [{ name: 'Genérica' }] },
          { id: 'MODEL', name: 'Modelo', value_type: 'string', tags: { required: true }, values: [] },
        ]);
      }
      if (url.pathname === `/users/${sellerId}/items/search`) {
        return Response.json({ seller_id: sellerId, results: remoteItems.map(i => i.id), paging: { total: remoteItems.length, limit: 50, offset: 0 } });
      }
      if (url.pathname === '/items/bulk') {
        const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
        return Response.json(ids.map(id => {
          const item = remoteItems.find(i => i.id === id);
          return item ? { id, status_code: 200, body: item } : { id, status_code: 404, body: { error: 'not_found' } };
        }));
      }
      if (url.pathname === '/items/validate' && request.method === 'POST') {
        validateCalls += 1;
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/items' && request.method === 'POST') {
        postItemsCalls += 1;
        const body = await request.json() as Record<string, unknown>;
        const created = {
          id: `MLB6000000${postItemsCalls}`,
          seller_id: Number(sellerId),
          family_name: body.family_name,
          title: body.title ?? body.family_name,
          category_id: body.category_id,
          price: body.price,
          currency_id: 'BRL',
          available_quantity: body.available_quantity,
          status: 'active',
          seller_custom_field: body.seller_custom_field,
          pictures: [{ id: 'p1', secure_url: 'https://cdn.example.com/item.png' }],
          variations: [],
          permalink: `https://produto.mercadolivre.com.br/MLB-6000000${postItemsCalls}`,
        };
        remoteItems.push(created);
        return Response.json(created, { status: 201 });
      }
      return new Response('not found', { status: 404 });
    };

    // 1) Produto rascunho incompleto (estoque 0, sem imagem, sem categoria/atributos): NUNCA inventa atributos nem envia POST /items!
    const draftProd = await (await browserRequest(session, 'POST', '/api/v1/inventory', {
      sku: 'SKU-OF-PUB-21',
      title: 'Cabo USB-C 2m',
      basePriceCents: 4990,
      initialStock: 0,
      safetyStock: 0,
      status: 'DRAFT',
    })).json() as { id: string; revision: number };

    const missingRes = await browserRequest(session, 'POST', `/api/v1/catalog-sync/products/${draftProd.id}/publish`, {
      idempotencyKey: `missing-${Bun.randomUUIDv7()}`,
      consentConfirmed: true,
      targets: [{
        destinationKind: 'CONNECTION',
        destinationId: officialConn,
        action: 'PUBLISH_NEW',
        channelMetadata: { categoryId: 'MLB9198' }, // faltam BRAND, MODEL, imagem, estoque>=1 e marcador de teste oficial!
      }],
    });
    expect(missingRes.status).toBe(200);
    const missingBody = await missingRes.json() as {
      summary: { requiresData: number };
      operations: Array<{ status: string; safeAction: string; resultSnapshot: { missingFields?: string[] } }>;
    };
    expect(missingBody.summary.requiresData).toBe(1);
    expect(missingBody.operations[0]?.status).toBe('REQUIRES_DATA');
    expect(missingBody.operations[0]?.safeAction).toBe('FIX_DATA');
    expect(missingBody.operations[0]?.resultSnapshot.missingFields).toContain('availableStock');
    expect(missingBody.operations[0]?.resultSnapshot.missingFields).toContain('imageUrl');
    expect(missingBody.operations[0]?.resultSnapshot.missingFields).toContain('attribute:BRAND');
    expect(missingBody.operations[0]?.resultSnapshot.missingFields).toContain('attribute:MODEL');
    expect(missingBody.operations[0]?.resultSnapshot.missingFields).toContain('title_safe_test_marker');
    expect(postItemsCalls).toBe(0);
    expect(validateCalls).toBe(0);

    // Produto continua DRAFT!
    const [stillDraft] = await connection.db.select().from(products).where(eq(products.id, draftProd.id));
    expect(stillDraft!.status).toBe('DRAFT');

    // 2) Consulta predição/categoria/capacidades da conta via BFF (sem credenciais no browser)
    const sellerCap = await (await browserRequest(session, 'GET', `/api/v1/catalog-sync/connections/${officialConn}/seller-capabilities`)).json() as {
      recommendedTitleField: string;
      requiresSafeTestTitle: boolean;
    };
    expect(sellerCap.recommendedTitleField).toBe('family_name');
    expect(sellerCap.requiresSafeTestTitle).toBe(true);

    // 3) Completa estoque (+5), imagem e ativa produto -> publica simultaneamente em ML Oficial (com título de teste em override!) e Mock ERP
    expect((await browserRequest(session, 'PATCH', `/api/v1/inventory/items/${draftProd.id}`, {
      expectedRevision: draftProd.revision,
      status: 'ACTIVE',
      imageUrl: 'https://cdn.example.com/item.png',
    })).status).toBe(200);
    expect((await browserRequest(session, 'POST', `/api/v1/inventory/items/${draftProd.id}/stock-adjustments`, {
      movementId: Bun.randomUUIDv7(),
      delta: 5,
      expectedRevision: 2,
      note: 'Entrada para publicação',
    })).status).toBe(201);

    const publishKey = `pub-both-${Bun.randomUUIDv7()}`;
    const pubPayload = {
      idempotencyKey: publishKey,
      consentConfirmed: true,
      targets: [
        {
          destinationKind: 'CONNECTION' as const,
          destinationId: officialConn,
          action: 'PUBLISH_NEW' as const,
          autoSyncCatalog: true,
          autoSyncStock: true,
          overrides: { title: 'Item de Teste - Não Ofertar Cabo USB-C' },
          channelMetadata: {
            categoryId: 'MLB9198',
            listingTypeId: 'gold_special' as const,
            condition: 'new' as const,
            attributes: [
              { id: 'BRAND', value_name: 'Omnihub' },
              { id: 'MODEL', value_name: 'USB-C-2M' },
            ],
          },
        },
        {
          destinationKind: 'ERP' as const,
          destinationId: erp.destination.id,
          action: 'PUBLISH_NEW' as const,
          autoSyncCatalog: true,
        },
      ],
    };

    const pub1 = await (await browserRequest(session, 'POST', `/api/v1/catalog-sync/products/${draftProd.id}/publish`, pubPayload)).json() as {
      summary: { applied: number };
      operations: Array<{ destinationKind: string; status: string; externalItemId: string | null }>;
    };
    expect(pub1.summary.applied).toBe(2);
    expect(postItemsCalls).toBe(1);
    expect(validateCalls).toBe(1);
    expect(pub1.operations.find(o => o.destinationKind === 'CONNECTION')?.externalItemId).toBe('MLB60000001');
    expect(pub1.operations.find(o => o.destinationKind === 'ERP')?.externalItemId).toBe('ERP-SKU-OF-PUB-21');

    // 4) Duplo clique (mesma idempotencyKey) E nova chamada PUBLISH_NEW com outra chave: NUNCA gera segundo anúncio!
    await browserRequest(session, 'POST', `/api/v1/catalog-sync/products/${draftProd.id}/publish`, pubPayload);
    await browserRequest(session, 'POST', `/api/v1/catalog-sync/products/${draftProd.id}/publish`, {
      ...pubPayload,
      idempotencyKey: `pub-second-${Bun.randomUUIDv7()}`,
    });
    expect(postItemsCalls).toBe(1);
    expect(remoteItems.length).toBe(1);
  });

  test('3. Edição no Hub propaga preservando overrides por canal, falha parcial isolada e detecção de conflito externo', async () => {
    const session = await registerBrowser('t21-overrides');
    const mlLocal = await (await browserRequest(session, 'POST', '/api/v1/connections', {
      name: 'ML Local Overrides',
      platform: 'MERCADO_LIVRE',
      transportMode: 'LOCAL_FIXTURE',
    })).json() as { id: string };
    const erp = await (await browserRequest(session, 'POST', '/api/v1/erp-destinations/provision-mock', {})).json() as {
      destination: { id: string };
    };

    const prod = await (await browserRequest(session, 'POST', '/api/v1/inventory', {
      sku: 'SKU-OVR-21',
      title: 'Headset Studio Base',
      basePriceCents: 25000,
      initialStock: 6,
      safetyStock: 0,
      status: 'ACTIVE',
      imageUrl: 'https://cdn.example.com/headset.png',
    })).json() as { id: string; revision: number };

    // Publica nos 2 destinos com override exclusivo de título e preço no Mercado Livre!
    const pub = await (await browserRequest(session, 'POST', `/api/v1/catalog-sync/products/${prod.id}/publish`, {
      idempotencyKey: `pub-ovr-${Bun.randomUUIDv7()}`,
      consentConfirmed: true,
      targets: [
        {
          destinationKind: 'CONNECTION',
          destinationId: mlLocal.id,
          action: 'PUBLISH_NEW',
          autoSyncCatalog: true,
          autoSyncStock: true,
          overrides: { title: 'Headset Exclusivo ML', priceCents: 28990 },
          channelMetadata: {
            categoryId: 'MLB9198',
            attributes: [{ id: 'BRAND', value_name: 'Studio' }, { id: 'MODEL', value_name: 'HS-21' }],
          },
        },
        {
          destinationKind: 'ERP',
          destinationId: erp.destination.id,
          action: 'PUBLISH_NEW',
          autoSyncCatalog: true,
        },
      ],
    })).json() as { summary: { applied: number }; operations: Array<{ destinationKind: string; externalItemId: string }> };
    expect(pub.summary.applied).toBe(2);
    const mlItemId = pub.operations.find(o => o.destinationKind === 'CONNECTION')!.externalItemId;

    // 1) Edita título e preço no Hub -> Mock ERP recebe novos valores; ML PRESERVA seus overrides!
    const patch1 = await browserRequest(session, 'PATCH', `/api/v1/inventory/items/${prod.id}`, {
      expectedRevision: 1,
      title: 'Headset Studio Pro v2',
      basePriceCents: 26000,
      description: 'Nova descrição compartilhada',
    });
    expect(patch1.status).toBe(200);

    const erpItem = await managedPool.getErpCatalogItemBySku({ workspaceId: session.workspaceId }, erp.destination.id, 'SKU-OVR-21');
    expect(erpItem?.title).toBe('Headset Studio Pro v2');
    expect(erpItem?.basePriceCents).toBe(26000);

    const mlListing = findLocalFixtureCatalogItemsBySku(mlLocal.id, 'SKU-OVR-21')[0]!;
    expect(mlListing.title).toBe('Headset Exclusivo ML'); // Override preservado!
    expect(mlListing.priceCents).toBe(28990); // Override preservado!
    expect(mlListing.description).toBe('Nova descrição compartilhada'); // Campo comum sem override propagado!

    // 2) Falha parcial: ML retorna 503 enquanto Mock ERP aplica v3; produto do Hub permanece salvo!
    configureLocalFixtureFaultsForTesting(mlLocal.id, 'HTTP_503_ONCE');
    expect((await browserRequest(session, 'PATCH', `/api/v1/inventory/items/${prod.id}`, {
      expectedRevision: 2,
      title: 'Headset Studio Pro v3',
    })).status).toBe(200);

    const destAfterPartial = await (await browserRequest(session, 'GET', `/api/v1/catalog-sync/products/${prod.id}/destinations`)).json() as {
      destinations: Array<{ destinationId: string; lastOperationStatus: string; lastOperationId: string; lastSafeAction: string }>;
    };
    const erpState = destAfterPartial.destinations.find(d => d.destinationId === erp.destination.id)!;
    const mlState = destAfterPartial.destinations.find(d => d.destinationId === mlLocal.id)!;
    expect(erpState.lastOperationStatus).toBe('APPLIED');
    expect(mlState.lastOperationStatus).toBe('FAILED');
    expect(mlState.lastSafeAction).toBe('RETRY');

    // Retry seguro recupera o destino falho
    const retryOk = await (await browserRequest(session, 'POST', `/api/v1/catalog-sync/operations/${mlState.lastOperationId}/retry`, {})).json() as {
      status: string;
    };
    expect(retryOk.status).toBe('APPLIED');

    // 3) Alteração externa diretamente no Mercado Livre -> próxima edição do Hub gera CONFLICT (não sobrescreve silenciosamente!)
    mutateLocalFixtureItemForTesting(mlLocal.id, mlItemId, '', { title: 'Editado Fora do Hub', priceCents: 31000 });
    expect((await browserRequest(session, 'PATCH', `/api/v1/inventory/items/${prod.id}`, {
      expectedRevision: 3,
      description: 'Descrição v4',
    })).status).toBe(200);

    const destAfterConflict = await (await browserRequest(session, 'GET', `/api/v1/catalog-sync/products/${prod.id}/destinations`)).json() as {
      destinations: Array<{ destinationId: string; lastOperationStatus: string; lastOperationId: string; lastSafeAction: string }>;
    };
    const mlConflict = destAfterConflict.destinations.find(d => d.destinationId === mlLocal.id)!;
    expect(mlConflict.lastOperationStatus).toBe('CONFLICT');
    expect(mlConflict.lastSafeAction).toBe('RESOLVE_CONFLICT');
    expect(findLocalFixtureCatalogItemsBySku(mlLocal.id, 'SKU-OVR-21')[0]!.priceCents).toBe(31000); // Não sobrescreveu!

    // Retry sem confirmação explícita é recusado (409); retry com forceOverwriteConflict=true aplica!
    expect((await browserRequest(session, 'POST', `/api/v1/catalog-sync/operations/${mlConflict.lastOperationId}/retry`, {})).status).toBe(409);
    const forced = await (await browserRequest(session, 'POST', `/api/v1/catalog-sync/operations/${mlConflict.lastOperationId}/retry`, {
      forceOverwriteConflict: true,
    })).json() as { status: string };
    expect(forced.status).toBe('APPLIED');
    expect(findLocalFixtureCatalogItemsBySku(mlLocal.id, 'SKU-OVR-21')[0]!.priceCents).toBe(28990);
  });

  test('4. Atualização de saldo publica disponível autorizado sem criar ERP_SYNC e suprime eco de webhook topic=items', async () => {
    const session = await registerBrowser('t21-stock-echo');
    const sellerId = String(720_000_000 + Math.floor(Math.random() * 170_000_000));
    const officialConn = await createOfficialMeliShop(session, sellerId, 'ML Oficial Echo');
    const erp = await (await browserRequest(session, 'POST', '/api/v1/erp-destinations/provision-mock', {})).json() as {
      destination: { id: string };
    };

    const syncedStocks: number[] = [];
    let currentRemoteQty = 4;
    officialTransportHandler = async (request) => {
      const url = new URL(request.url);
      if (url.pathname === '/users/me') {
        return Response.json({ id: Number(sellerId), site_id: 'MLB', tags: ['test_user'], status: { site_status: 'active', sell: { allow: true } } });
      }
      if (url.pathname === '/items/bulk') {
        return Response.json([{
          id: 'MLB77001122',
          status_code: 200,
          body: { id: 'MLB77001122', seller_id: Number(sellerId), title: 'Item de Teste - Não Ofertar Echo', price: 50, currency_id: 'BRL', available_quantity: currentRemoteQty, status: 'active', seller_custom_field: 'SKU-ECHO-21', variations: [] },
        }]);
      }
      if (url.pathname === '/items/MLB77001122' && request.method === 'GET') {
        return Response.json({ id: 'MLB77001122', seller_id: Number(sellerId), title: 'Item de Teste - Não Ofertar Echo', price: 50, currency_id: 'BRL', available_quantity: currentRemoteQty, status: 'active', seller_custom_field: 'SKU-ECHO-21', variations: [] });
      }
      if (url.pathname === '/items/MLB77001122' && request.method === 'PUT') {
        const body = await request.json() as { available_quantity?: number };
        if (body.available_quantity !== undefined) {
          currentRemoteQty = body.available_quantity;
          syncedStocks.push(body.available_quantity);
        }
        return Response.json({ id: 'MLB77001122', seller_id: Number(sellerId), available_quantity: currentRemoteQty, status: 'active' });
      }
      return new Response('not found', { status: 404 });
    };

    const prod = await (await browserRequest(session, 'POST', '/api/v1/inventory', {
      sku: 'SKU-ECHO-21',
      title: 'Item de Teste - Não Ofertar Echo',
      basePriceCents: 5000,
      initialStock: 6,
      safetyStock: 2,
      status: 'ACTIVE',
    })).json() as { id: string };

    // Vincula anúncio existente com autoSyncStock=true + publica catálogo no Mock ERP
    const linkRes = await (await browserRequest(session, 'POST', `/api/v1/catalog-sync/products/${prod.id}/publish`, {
      idempotencyKey: `link-echo-${Bun.randomUUIDv7()}`,
      consentConfirmed: true,
      targets: [
        { destinationKind: 'CONNECTION', destinationId: officialConn, action: 'LINK_EXISTING', externalItemId: 'MLB77001122', autoSyncStock: true, autoSyncCatalog: true },
        { destinationKind: 'ERP', destinationId: erp.destination.id, action: 'PUBLISH_NEW', autoSyncCatalog: true },
      ],
    })).json() as { summary: { applied: number } };
    expect(linkRes.summary.applied).toBe(2);

    // Ajusta saldo físico (+5 -> físico 11, segurança 2 => disponível autorizado 9)
    expect((await browserRequest(session, 'POST', `/api/v1/inventory/items/${prod.id}/stock-adjustments`, {
      movementId: Bun.randomUUIDv7(),
      delta: 5,
      expectedRevision: 1,
      note: 'Entrada auditada',
    })).status).toBe(201);
    expect(syncedStocks).toEqual([9]);

    // Webhook de retorno topic=items do próprio ML (eco) é correlacionado e suprimido sem loop, sem pipeline_jobs e sem ERP_SYNC!
    const echoWebhookRes = await app.handle(new Request('http://localhost:3000/api/webhooks/meli', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topic: 'items',
        resource: '/items/MLB77001122',
        user_id: Number(sellerId),
        application_id: Number(credentialStore.settings.clientId),
      }),
    }));
    expect(echoWebhookRes.status).toBe(200);
    const echoBody = await echoWebhookRes.json() as { accepted: boolean; processingId: string };
    expect(echoBody.accepted).toBe(true);
    expect(echoBody.processingId.startsWith('oh-')).toBe(true);

    // Verifica zero loop (syncedStocks continua [9]), zero pipeline_jobs e zero ERP_SYNC no ledger!
    expect(syncedStocks).toEqual([9]);
    const jobs = await connection.db.select().from(pipelineJobs).where(eq(pipelineJobs.workspaceId, session.workspaceId));
    expect(jobs.length).toBe(0);
    const ledger = await connection.db.select().from(inventoryLedger).where(eq(inventoryLedger.workspaceId, session.workspaceId));
    expect(ledger.map(l => l.reason).sort()).toEqual(['INITIAL_BASELINE', 'MANUAL_ADJUST']);
  });

  test('5. Timeout ambíguo (UNCERTAIN) + crash do worker exigem reconciliação e jamais repetem POST automaticamente', async () => {
    const session = await registerBrowser('t21-uncertain');
    const mlLocal = await (await browserRequest(session, 'POST', '/api/v1/connections', {
      name: 'ML Local Uncertain',
      platform: 'MERCADO_LIVRE',
      transportMode: 'LOCAL_FIXTURE',
    })).json() as { id: string };

    // A) TIMEOUT_AFTER_CREATE: item FOI criado remotamente -> UNCERTAIN -> /retry bloqueado -> /reconcile vincula sem duplicar POST!
    const prodA = await (await browserRequest(session, 'POST', '/api/v1/inventory', {
      sku: 'SKU-UNC-AFTER',
      title: 'Webcam 4K Timeout After',
      basePriceCents: 39900,
      initialStock: 4,
      safetyStock: 0,
      status: 'ACTIVE',
      imageUrl: 'https://cdn.example.com/cam.png',
    })).json() as { id: string };

    configureLocalFixtureFaultsForTesting(mlLocal.id, 'TIMEOUT_AFTER_CREATE');
    const uncA = await (await browserRequest(session, 'POST', `/api/v1/catalog-sync/products/${prodA.id}/publish`, {
      idempotencyKey: `unc-a-${Bun.randomUUIDv7()}`,
      consentConfirmed: true,
      targets: [{
        destinationKind: 'CONNECTION',
        destinationId: mlLocal.id,
        action: 'PUBLISH_NEW',
        channelMetadata: { categoryId: 'MLB9198', attributes: [{ id: 'BRAND', value_name: 'Logi' }, { id: 'MODEL', value_name: 'C4K' }] },
      }],
    })).json() as { operations: Array<{ id: string; status: string; safeAction: string }> };

    expect(uncA.operations[0]?.status).toBe('UNCERTAIN');
    expect(uncA.operations[0]?.safeAction).toBe('RECONCILE');
    const opAId = uncA.operations[0]!.id;
    const publishCallsAfterTimeout = inspectLocalFixtureCountersForTesting(mlLocal.id).publishCalls;

    // Retry direto e novo PUBLISH_NEW são BLOQUEADOS enquanto UNCERTAIN!
    expect((await browserRequest(session, 'POST', `/api/v1/catalog-sync/operations/${opAId}/retry`, {})).status).toBe(409);
    expect((await browserRequest(session, 'POST', `/api/v1/catalog-sync/products/${prodA.id}/publish`, {
      idempotencyKey: `unc-a-dup-${Bun.randomUUIDv7()}`,
      consentConfirmed: true,
      targets: [{ destinationKind: 'CONNECTION', destinationId: mlLocal.id, action: 'PUBLISH_NEW' }],
    })).status).toBe(409);

    // Reconciliação encontra o anúncio criado pelo SKU e vincula sem novo POST!
    const recA = await (await browserRequest(session, 'POST', `/api/v1/catalog-sync/operations/${opAId}/reconcile`, {})).json() as {
      status: string;
      externalItemId: string | null;
    };
    expect(recA.status).toBe('APPLIED');
    expect(recA.externalItemId).toMatch(/^MLB[0-9]+$/);
    expect(inspectLocalFixtureCountersForTesting(mlLocal.id).publishCalls).toBe(publishCallsAfterTimeout);

    // B) TIMEOUT_BEFORE_CREATE: item NÃO foi criado -> /reconcile confirma ausência e libera /retry seguro
    const prodB = await (await browserRequest(session, 'POST', '/api/v1/inventory', {
      sku: 'SKU-UNC-BEFORE',
      title: 'Microfone USB Timeout Before',
      basePriceCents: 29900,
      initialStock: 3,
      safetyStock: 0,
      status: 'ACTIVE',
      imageUrl: 'https://cdn.example.com/mic.png',
    })).json() as { id: string };

    configureLocalFixtureFaultsForTesting(mlLocal.id, 'TIMEOUT_BEFORE_CREATE');
    const uncB = await (await browserRequest(session, 'POST', `/api/v1/catalog-sync/products/${prodB.id}/publish`, {
      idempotencyKey: `unc-b-${Bun.randomUUIDv7()}`,
      consentConfirmed: true,
      targets: [{
        destinationKind: 'CONNECTION',
        destinationId: mlLocal.id,
        action: 'PUBLISH_NEW',
        channelMetadata: { categoryId: 'MLB9198', attributes: [{ id: 'BRAND', value_name: 'Hyper' }, { id: 'MODEL', value_name: 'Mic1' }] },
      }],
    })).json() as { operations: Array<{ id: string; status: string }> };
    expect(uncB.operations[0]?.status).toBe('UNCERTAIN');

    const recB = await (await browserRequest(session, 'POST', `/api/v1/catalog-sync/operations/${uncB.operations[0]!.id}/reconcile`, {})).json() as {
      status: string;
      safeAction: string;
      errorCode: string;
    };
    expect(recB.status).toBe('FAILED');
    expect(recB.safeAction).toBe('RETRY');
    expect(recB.errorCode).toBe('RECONCILED_NOT_CREATED');

    // Agora o retry explícito publica com sucesso!
    const retryB = await (await browserRequest(session, 'POST', `/api/v1/catalog-sync/operations/${uncB.operations[0]!.id}/retry`, {})).json() as {
      status: string;
      externalItemId: string | null;
    };
    expect(retryB.status).toBe('APPLIED');
    expect(retryB.externalItemId).toMatch(/^MLB[0-9]+$/);

    // C) Crash recovery: operação PUBLISH_NEW em PROCESSING com lease expirado vira UNCERTAIN sem repetir POST!
    const prodC = await (await browserRequest(session, 'POST', '/api/v1/inventory', {
      sku: 'SKU-CRASH-21',
      title: 'Hub USB Crash Recovery',
      basePriceCents: 9900,
      initialStock: 2,
      safetyStock: 0,
      status: 'ACTIVE',
      imageUrl: 'https://cdn.example.com/hub.png',
    })).json() as { id: string };

    const [crashedOp] = await connection.db.insert(catalogSyncOperations).values({
      workspaceId: session.workspaceId,
      idempotencyKey: `crash-pub-${Bun.randomUUIDv7()}`,
      productId: prodC.id,
      destinationKind: 'CONNECTION',
      connectionId: mlLocal.id,
      operationType: 'PUBLISH_NEW',
      productRevision: 1,
      status: 'PROCESSING',
      safeAction: 'NONE',
      payload: {},
      correlationId: `oh-crash-${Bun.randomUUIDv7()}`,
      attempts: 1,
      leaseToken: Bun.randomUUIDv7(),
      leaseUntil: new Date(Date.now() - 10_000),
    }).returning();

    const callsBeforeCrashRecovery = inspectLocalFixtureCountersForTesting(mlLocal.id).publishCalls;
    await catalogSync.processOperationById(crashedOp!.id);
    const [afterCrash] = await connection.db.select().from(catalogSyncOperations).where(eq(catalogSyncOperations.id, crashedOp!.id));
    expect(afterCrash!.status).toBe('UNCERTAIN');
    expect(afterCrash!.errorCode).toBe('WORKER_CRASHED_DURING_PUBLISH');
    expect(inspectLocalFixtureCountersForTesting(mlLocal.id).publishCalls).toBe(callsBeforeCrashRecovery);
  });

  test('6. Concorrência, revisão obsoleta (SUPERSEDED), geração/desativação de conexão e isolamento entre 2 negócios', async () => {
    const wsA = await registerBrowser('t21-iso-a');
    const wsB = await registerBrowser('t21-iso-b');

    const mlA = (await (await browserRequest(wsA, 'POST', '/api/v1/connections', { name: 'ML A', platform: 'MERCADO_LIVRE', transportMode: 'LOCAL_FIXTURE' })).json() as { id: string }).id;
    const mlB = (await (await browserRequest(wsB, 'POST', '/api/v1/connections', { name: 'ML B', platform: 'MERCADO_LIVRE', transportMode: 'LOCAL_FIXTURE' })).json() as { id: string }).id;
    const erpA = (await (await browserRequest(wsA, 'POST', '/api/v1/erp-destinations/provision-mock', {})).json() as { destination: { id: string } }).destination.id;
    const erpB = (await (await browserRequest(wsB, 'POST', '/api/v1/erp-destinations/provision-mock', {})).json() as { destination: { id: string } }).destination.id;

    // Mesmo SKU nos 2 negócios!
    const prodA = (await (await browserRequest(wsA, 'POST', '/api/v1/inventory', {
      sku: 'SKU-MULTI-21', title: 'Produto Negócio A', basePriceCents: 10000, initialStock: 5, safetyStock: 0, status: 'ACTIVE', imageUrl: 'https://cdn.example.com/a.png',
    })).json() as { id: string }).id;
    const prodB = (await (await browserRequest(wsB, 'POST', '/api/v1/inventory', {
      sku: 'SKU-MULTI-21', title: 'Produto Negócio B', basePriceCents: 20000, initialStock: 9, safetyStock: 0, status: 'ACTIVE', imageUrl: 'https://cdn.example.com/b.png',
    })).json() as { id: string }).id;

    // Publica ambos nos respectivos destinos
    for (const [s, pId, mId, eId] of [[wsA, prodA, mlA, erpA], [wsB, prodB, mlB, erpB]] as const) {
      const r = await browserRequest(s, 'POST', `/api/v1/catalog-sync/products/${pId}/publish`, {
        idempotencyKey: `iso-pub-${Bun.randomUUIDv7()}`,
        consentConfirmed: true,
        targets: [
          { destinationKind: 'CONNECTION', destinationId: mId, action: 'PUBLISH_NEW', autoSyncCatalog: true, autoSyncStock: true, channelMetadata: { categoryId: 'MLB9198', attributes: [{ id: 'BRAND', value_name: 'X' }, { id: 'MODEL', value_name: 'Y' }] } },
          { destinationKind: 'ERP', destinationId: eId, action: 'PUBLISH_NEW', autoSyncCatalog: true },
        ],
      });
      expect(r.status).toBe(200);
    }

    // Isolamento cross-workspace -> 404
    expect((await browserRequest(wsA, 'GET', `/api/v1/catalog-sync/products/${prodB}/destinations`)).status).toBe(404);
    expect((await browserRequest(wsA, 'POST', `/api/v1/catalog-sync/products/${prodA}/publish`, {
      idempotencyKey: `cross-${Bun.randomUUIDv7()}`,
      consentConfirmed: true,
      targets: [{ destinationKind: 'CONNECTION', destinationId: mlB, action: 'UPDATE_CATALOG' }],
    })).status).toBe(404);

    // 1) Revisão obsoleta (stale rev 1 enquanto produto já está na rev 2) -> SUPERSEDED sem chamada HTTP!
    expect((await browserRequest(wsA, 'PATCH', `/api/v1/inventory/items/${prodA}`, {
      expectedRevision: 1,
      title: 'Produto Negócio A v2',
    })).status).toBe(200);

    const [staleOp] = await connection.db.insert(catalogSyncOperations).values({
      workspaceId: wsA.workspaceId,
      idempotencyKey: `stale-rev-${Bun.randomUUIDv7()}`,
      productId: prodA,
      destinationKind: 'CONNECTION',
      connectionId: mlA,
      connectionGeneration: 0,
      operationType: 'UPDATE_CATALOG',
      productRevision: 1, // obsoleta! produto já está na rev 2
      status: 'QUEUED',
      safeAction: 'NONE',
      payload: { effectiveTitle: 'Título Velho' },
      correlationId: `oh-stale-${Bun.randomUUIDv7()}`,
    }).returning();

    const updateCallsBeforeStale = inspectLocalFixtureCountersForTesting(mlA).updateCalls;
    await catalogSync.processOperationById(staleOp!.id);
    const [staleAfter] = await connection.db.select().from(catalogSyncOperations).where(eq(catalogSyncOperations.id, staleOp!.id));
    expect(staleAfter!.status).toBe('SUPERSEDED');
    expect(inspectLocalFixtureCountersForTesting(mlA).updateCalls).toBe(updateCallsBeforeStale);

    // 2) Workers concorrentes disputando a mesma operação: executada exatamente 1 vez!
    const [raceOp] = await connection.db.insert(catalogSyncOperations).values({
      workspaceId: wsA.workspaceId,
      idempotencyKey: `race-worker-${Bun.randomUUIDv7()}`,
      productId: prodA,
      destinationKind: 'CONNECTION',
      connectionId: mlA,
      connectionGeneration: 0,
      operationType: 'SYNC_STOCK',
      productRevision: 2,
      status: 'QUEUED',
      safeAction: 'NONE',
      payload: { availableStock: 5 },
      correlationId: `oh-race-${Bun.randomUUIDv7()}`,
    }).returning();
    const stockCallsBeforeRace = inspectLocalFixtureCountersForTesting(mlA).stockCalls;
    const [w1, w2] = await Promise.all([
      catalogSync.processOperationById(raceOp!.id),
      catalogSync.processOperationById(raceOp!.id),
    ]);
    expect([w1, w2].filter(Boolean).length).toBe(1);
    expect(inspectLocalFixtureCountersForTesting(mlA).stockCalls).toBe(stockCallsBeforeRace + 1);

    // 3) Geração alterada / conexão desativada bloqueia saída enfileirada sem executar escrita externa!
    const [genOp] = await connection.db.insert(catalogSyncOperations).values({
      workspaceId: wsA.workspaceId,
      idempotencyKey: `gen-changed-${Bun.randomUUIDv7()}`,
      productId: prodA,
      destinationKind: 'CONNECTION',
      connectionId: mlA,
      connectionGeneration: 0,
      operationType: 'SYNC_STOCK',
      productRevision: 2,
      status: 'QUEUED',
      safeAction: 'NONE',
      payload: { availableStock: 5 },
      correlationId: `oh-gen-${Bun.randomUUIDv7()}`,
    }).returning();
    await connection.db.update(connections).set({ generation: 1 }).where(eq(connections.id, mlA));

    const stockCallsBeforeGen = inspectLocalFixtureCountersForTesting(mlA).stockCalls;
    await catalogSync.processOperationById(genOp!.id);
    const [genAfter] = await connection.db.select().from(catalogSyncOperations).where(eq(catalogSyncOperations.id, genOp!.id));
    expect(genAfter!.status).toBe('FAILED');
    expect(genAfter!.errorCode).toBe('CONNECTION_AUTHORIZATION_CHANGED');
    expect(inspectLocalFixtureCountersForTesting(mlA).stockCalls).toBe(stockCallsBeforeGen);

    // Desativar conexão bloqueia novas saídas (UNSUPPORTED / DESTINATION_NOT_READY), preservando histórico!
    await connection.db.update(connections).set({ state: 'DISABLED' }).where(eq(connections.id, mlA));
    const disabledAttempt = await (await browserRequest(wsA, 'POST', `/api/v1/catalog-sync/products/${prodA}/publish`, {
      idempotencyKey: `disabled-attempt-${Bun.randomUUIDv7()}`,
      consentConfirmed: true,
      targets: [{ destinationKind: 'CONNECTION', destinationId: mlA, action: 'UPDATE_CATALOG' }],
    })).json() as { operations: Array<{ status: string; errorCode: string }> };
    expect(disabledAttempt.operations[0]?.status).toBe('UNSUPPORTED');
    expect(disabledAttempt.operations[0]?.errorCode).toBe('DESTINATION_NOT_READY');

    // Negócio B continua 100% intacto!
    const erpBItem = await managedPool.getErpCatalogItemBySku({ workspaceId: wsB.workspaceId }, erpB, 'SKU-MULTI-21');
    expect(erpBItem?.title).toBe('Produto Negócio B');
  });

  function createConnectionBarrier() {
    let armed = false;
    let reached!: () => void;
    let resume!: () => void;
    let paused = new Promise<void>(r => { reached = r; });
    let release = new Promise<void>(r => { resume = r; });
    const dbProxy = new Proxy(connection.db, {
      get(target, key) {
        if (key !== 'select') {
          const val = Reflect.get(target, key);
          return typeof val === 'function' ? val.bind(target) : val;
        }
        return (...args: unknown[]) => {
          const selection = Reflect.apply(target.select, target, args) as { from: (t: unknown) => object };
          return new Proxy(selection, {
            get(sel, selectKey) {
              if (selectKey !== 'from') {
                const val = Reflect.get(sel, selectKey);
                return typeof val === 'function' ? val.bind(sel) : val;
              }
              return (table: unknown) => {
                const query = Reflect.apply(sel.from, sel, [table]) as { where: (...w: unknown[]) => Promise<unknown> };
                if (table !== connections) return query;
                return new Proxy(query, {
                  get(q, queryKey) {
                    if (queryKey !== 'where') {
                      const val = Reflect.get(q, queryKey);
                      return typeof val === 'function' ? val.bind(q) : val;
                    }
                    return async (...whereArgs: unknown[]) => {
                      const rows = await Reflect.apply(q.where, q, whereArgs);
                      if (armed) {
                        armed = false;
                        reached();
                        await release;
                      }
                      return rows;
                    };
                  },
                });
              };
            },
          });
        };
      },
    });
    return {
      dbProxy,
      arm() {
        paused = new Promise<void>(r => { reached = r; });
        release = new Promise<void>(r => { resume = r; });
        armed = true;
      },
      waitPaused: () => paused,
      release: () => resume(),
    };
  }

  test('7. Regressão P1-1: revisões concorrentes de saldo com barreira determinística, preservação de catálogo paralelo e recuperação de worker com lease expirado', async () => {
    // 7A) Intercalação determinística: rev 2 (saldo 4) pausa após leitura de produto/config, rev 3 (saldo 3) entra e tenta rodar;
    // ao liberar rev 2, exclusão single-flight + fence pré-escrita impedem escrita de 4 e convergem em 3.
    const session = await registerBrowser('t21-p1-conc');
    const mlLocal = (await (await browserRequest(session, 'POST', '/api/v1/connections', {
      name: 'ML Concorrência P1',
      platform: 'MERCADO_LIVRE',
      transportMode: 'LOCAL_FIXTURE',
    })).json() as { id: string }).id;

    const inv = new InventoryService(connection.db, { workspaceId: session.workspaceId });
    const prod = await inv.createProduct({
      sku: 'SKU-P1-CONC-21',
      title: 'Item Concorrência Saldo',
      basePriceCents: 1500,
      initialStock: 5,
      status: 'ACTIVE',
      imageUrl: 'https://cdn.example.com/conc.png',
    }, session.userId);

    const pub = await catalogSync.publishToDestinations({ workspaceId: session.workspaceId }, session.userId, prod.id, {
      idempotencyKey: `p1-pub-${Bun.randomUUIDv7()}`,
      consentConfirmed: true,
      targets: [{
        destinationKind: 'CONNECTION',
        destinationId: mlLocal,
        action: 'PUBLISH_NEW',
        autoSyncCatalog: true,
        autoSyncStock: true,
        channelMetadata: { categoryId: 'MLB9198', attributes: [{ id: 'BRAND', value_name: 'Omni' }, { id: 'MODEL', value_name: 'C1' }] },
      }],
    });
    expect(pub.operations[0]?.status).toBe('APPLIED');

    const rev2 = await inv.adjustPhysicalStock(prod.id, { movementId: Bun.randomUUIDv7(), expectedRevision: 1, delta: -1, note: '5->4' }, session.userId);
    const [opRev2] = await connection.db.select().from(catalogSyncOperations).where(and(
      eq(catalogSyncOperations.productId, prod.id),
      eq(catalogSyncOperations.productRevision, rev2.product.revision),
      eq(catalogSyncOperations.operationType, 'SYNC_STOCK'),
    ));
    expect(opRev2).toBeDefined();

    const barrier = createConnectionBarrier();
    const delayedSync = new CatalogSyncService(barrier.dbProxy, testRuntime);
    barrier.arm();
    const oldWorker = delayedSync.processOperationById(opRev2!.id);
    await barrier.waitPaused();

    // Enquanto worker da rev 2 está pausado com lease ativo, rev 3 (saldo 3) é comitada e outro worker tenta reivindicá-la
    const rev3 = await inv.adjustPhysicalStock(prod.id, { movementId: Bun.randomUUIDv7(), expectedRevision: 2, delta: -1, note: '4->3' }, session.userId);
    const [opRev3] = await connection.db.select().from(catalogSyncOperations).where(and(
      eq(catalogSyncOperations.productId, prod.id),
      eq(catalogSyncOperations.productRevision, rev3.product.revision),
      eq(catalogSyncOperations.operationType, 'SYNC_STOCK'),
    ));
    expect(opRev3).toBeDefined();

    // Segundo worker respeita exclusão single-flight (retorna false sem iniciar escrita paralela no mesmo produto/destino)
    const claimedWhileBusy = await catalogSync.processOperationById(opRev3!.id);
    expect(claimedWhileBusy).toBe(false);

    barrier.release();
    await oldWorker;

    const remoteAfter = findLocalFixtureCatalogItemsBySku(mlLocal, prod.sku)[0]!;
    const [cfgAfter] = await connection.db.select().from(catalogDestinationConfigs).where(eq(catalogDestinationConfigs.productId, prod.id));
    const [mapAfter] = await connection.db.select().from(spokeMappings).where(eq(spokeMappings.productId, prod.id));
    const [opRev2After] = await connection.db.select().from(catalogSyncOperations).where(eq(catalogSyncOperations.id, opRev2!.id));
    const [opRev3After] = await connection.db.select().from(catalogSyncOperations).where(eq(catalogSyncOperations.id, opRev3!.id));

    expect(remoteAfter.declaredStock).toBe(3);
    expect(cfgAfter!.lastPublishedProductRevision).toBe(3);
    expect(mapAfter!.lastSyncQuantity).toBe(3);
    expect(opRev2After!.status).toBe('SUPERSEDED');
    expect(opRev3After!.status).toBe('APPLIED');

    // Edição de título (rev 4) seguida de ajuste de saldo (rev 5) antes de drenar: nenhuma descarta a outra!
    await inv.updateProduct(prod.id, { expectedRevision: 3, title: 'Item Concorrência Título Rev4' }, session.userId);
    await inv.adjustPhysicalStock(prod.id, { movementId: Bun.randomUUIDv7(), expectedRevision: 4, delta: -1, note: '3->2' }, session.userId);
    await catalogSync.drainProductOperations({ workspaceId: session.workspaceId }, prod.id);
    const remoteBoth = findLocalFixtureCatalogItemsBySku(mlLocal, prod.sku)[0]!;
    expect(remoteBoth.title).toBe('Item Concorrência Título Rev4');
    expect(remoteBoth.declaredStock).toBe(2);

    // 7B) Worker zumbi com lease expirado mid-HTTP (OFFICIAL_TEST_USER injetado):
    // Worker A trava dentro de PUT /items/:id levando 4; lease expira, Worker B aplica rev 3 (saldo 3);
    // Worker A acorda e entrega 4 tardiamente -> CAS recusa corromper vínculo/config e auto-convergência restaura 3!
    const sellerId = String(740_000_000 + Math.floor(Math.random() * 140_000_000));
    const officialConn = await createOfficialMeliShop(session, sellerId, 'ML Oficial Zombie Lease');
    let remoteQty = 5;
    const putHistory: number[] = [];
    let releaseZombiePut!: () => void;
    let reachedZombiePut!: () => void;
    const zombiePutPaused = new Promise<void>(r => { reachedZombiePut = r; });
    const zombiePutRelease = new Promise<void>(r => { releaseZombiePut = r; });
    let holdFirstStockPut = false;

    officialTransportHandler = async (request) => {
      const url = new URL(request.url);
      if (url.pathname === '/users/me') {
        return Response.json({ id: Number(sellerId), site_id: 'MLB', tags: ['test_user'], status: { site_status: 'active', sell: { allow: true } } });
      }
      if (url.pathname === '/items/bulk') {
        return Response.json([{
          id: 'MLB77990001',
          status_code: 200,
          body: { id: 'MLB77990001', seller_id: Number(sellerId), title: 'Item de Teste - Não Ofertar Zombie', price: 30, currency_id: 'BRL', available_quantity: remoteQty, status: 'active', seller_custom_field: 'SKU-ZOMBIE-21', variations: [] },
        }]);
      }
      if (url.pathname === '/items/MLB77990001' && request.method === 'GET') {
        return Response.json({ id: 'MLB77990001', seller_id: Number(sellerId), title: 'Item de Teste - Não Ofertar Zombie', price: 30, currency_id: 'BRL', available_quantity: remoteQty, status: 'active', seller_custom_field: 'SKU-ZOMBIE-21', variations: [] });
      }
      if (url.pathname === '/items/MLB77990001' && request.method === 'PUT') {
        const body = await request.json() as { available_quantity?: number };
        if (body.available_quantity !== undefined) {
          if (holdFirstStockPut && body.available_quantity === 4) {
            holdFirstStockPut = false;
            reachedZombiePut();
            await zombiePutRelease;
          }
          remoteQty = body.available_quantity;
          putHistory.push(body.available_quantity);
        }
        return Response.json({ id: 'MLB77990001', seller_id: Number(sellerId), available_quantity: remoteQty, status: 'active' });
      }
      return new Response('not found', { status: 404 });
    };

    const zProd = await inv.createProduct({
      sku: 'SKU-ZOMBIE-21',
      title: 'Item de Teste - Não Ofertar Zombie',
      basePriceCents: 3000,
      initialStock: 5,
      status: 'ACTIVE',
    }, session.userId);
    const zLink = await catalogSync.publishToDestinations({ workspaceId: session.workspaceId }, session.userId, zProd.id, {
      idempotencyKey: `z-link-${Bun.randomUUIDv7()}`,
      consentConfirmed: true,
      targets: [{ destinationKind: 'CONNECTION', destinationId: officialConn, action: 'LINK_EXISTING', externalItemId: 'MLB77990001', autoSyncStock: true }],
    });
    expect(zLink.operations[0]?.status).toBe('APPLIED');

    await inv.adjustPhysicalStock(zProd.id, { movementId: Bun.randomUUIDv7(), expectedRevision: 1, delta: -1, note: 'zombie 5->4' }, session.userId);
    const [zOp2] = await connection.db.select().from(catalogSyncOperations).where(and(
      eq(catalogSyncOperations.productId, zProd.id),
      eq(catalogSyncOperations.productRevision, 2),
      eq(catalogSyncOperations.operationType, 'SYNC_STOCK'),
    ));

    holdFirstStockPut = true;
    const zombieWorker = catalogSync.processOperationById(zOp2!.id);
    await zombiePutPaused;

    // Simula expiração de lease do worker travado (operação + credencial) + nova revisão 3 (saldo 3)
    await connection.db.update(catalogSyncOperations).set({
      leaseUntil: new Date(Date.now() - 10_000),
    }).where(eq(catalogSyncOperations.id, zOp2!.id));
    await connection.db.update(connectionCredentials).set({
      leaseUntil: new Date(Date.now() - 10_000),
    }).where(eq(connectionCredentials.connectionId, officialConn));
    await inv.adjustPhysicalStock(zProd.id, { movementId: Bun.randomUUIDv7(), expectedRevision: 2, delta: -1, note: 'zombie 4->3' }, session.userId);
    const [zOp3] = await connection.db.select().from(catalogSyncOperations).where(and(
      eq(catalogSyncOperations.productId, zProd.id),
      eq(catalogSyncOperations.productRevision, 3),
      eq(catalogSyncOperations.operationType, 'SYNC_STOCK'),
    ));

    // Worker B supera zOp2 expirado e aplica rev 3 (saldo 3)
    expect(await catalogSync.processOperationById(zOp3!.id)).toBe(true);
    expect(remoteQty).toBe(3);

    // Libera worker zumbi -> escreve 4 fora do lease -> CAS detecta perda de lease e auto-converge de volta para 3!
    releaseZombiePut();
    await zombieWorker;

    expect(remoteQty).toBe(3);
    expect(putHistory).toEqual([3, 4, 3]);
    const [zOp2Final] = await connection.db.select().from(catalogSyncOperations).where(eq(catalogSyncOperations.id, zOp2!.id));
    const [zMapFinal] = await connection.db.select().from(spokeMappings).where(eq(spokeMappings.productId, zProd.id));
    const [zCfgFinal] = await connection.db.select().from(catalogDestinationConfigs).where(eq(catalogDestinationConfigs.productId, zProd.id));
    expect(zOp2Final!.status).toBe('SUPERSEDED');
    expect(zMapFinal!.lastSyncQuantity).toBe(3);
    expect(zCfgFinal!.lastPublishedProductRevision).toBe(3);
  });

  test('8. Regressão P1-2: edições durante PUBLISH_NEW (pré-POST, mid-POST HTTP e durante UNCERTAIN/reconciliação) convergem sem repetir POST', async () => {
    const session = await registerBrowser('t21-p1-pubedit');
    const inv = new InventoryService(connection.db, { workspaceId: session.workspaceId });

    // 8A) Edição de saldo antes do envio efetivo de PUBLISH_NEW (barreira determinística em SELECT connections)
    const mlLocal = (await (await browserRequest(session, 'POST', '/api/v1/connections', {
      name: 'ML Publish-Edit P1',
      platform: 'MERCADO_LIVRE',
      transportMode: 'LOCAL_FIXTURE',
    })).json() as { id: string }).id;

    const prodA = await inv.createProduct({
      sku: 'SKU-PUBEDIT-PRE',
      title: 'Produto Publish Edit Pre',
      basePriceCents: 1990,
      initialStock: 5,
      status: 'ACTIVE',
      imageUrl: 'https://cdn.example.com/pre.png',
    }, session.userId);

    const barrierA = createConnectionBarrier();
    barrierA.arm();
    const delayedSync = new CatalogSyncService(barrierA.dbProxy, testRuntime);
    const pendingPubA = delayedSync.publishToDestinations({ workspaceId: session.workspaceId }, session.userId, prodA.id, {
      idempotencyKey: `p1-pre-${Bun.randomUUIDv7()}`,
      consentConfirmed: true,
      targets: [{
        destinationKind: 'CONNECTION',
        destinationId: mlLocal,
        action: 'PUBLISH_NEW',
        autoSyncCatalog: true,
        autoSyncStock: true,
        channelMetadata: { categoryId: 'MLB9198', attributes: [{ id: 'BRAND', value_name: 'Omni' }, { id: 'MODEL', value_name: 'P1' }] },
      }],
    });
    await barrierA.waitPaused();
    await inv.adjustPhysicalStock(prodA.id, { movementId: Bun.randomUUIDv7(), expectedRevision: 1, delta: -2, note: '5->3 during publish' }, session.userId);
    barrierA.release();
    const resA = await pendingPubA;

    expect(resA.operations[0]?.status).toBe('APPLIED');
    const remoteA = findLocalFixtureCatalogItemsBySku(mlLocal, prodA.sku)[0]!;
    const [cfgA] = await connection.db.select().from(catalogDestinationConfigs).where(eq(catalogDestinationConfigs.productId, prodA.id));
    const [mapA] = await connection.db.select().from(spokeMappings).where(eq(spokeMappings.productId, prodA.id));
    expect(remoteA.declaredStock).toBe(3);
    expect(cfgA!.lastPublishedProductRevision).toBe(2);
    expect(cfgA!.pendingStockRevision).toBeNull();
    expect(mapA!.lastSyncQuantity).toBe(3);
    expect(inspectLocalFixtureCountersForTesting(mlLocal).publishCalls).toBe(1);

    // 8B) Edição de saldo (5->3) E título *DURANTE* o POST /items HTTP em trânsito (OFFICIAL_TEST_USER injetado):
    // POST /items leva 5 + título antigo; ao concluir, finalizeOperation grava identidade e enfileira + drena UPDATE_CATALOG + SYNC_STOCK sem repetir POST!
    const sellerId = String(750_000_000 + Math.floor(Math.random() * 140_000_000));
    const officialConn = await createOfficialMeliShop(session, sellerId, 'ML Oficial Mid-POST');
    let postItemsCalls = 0;
    let remoteTitle = '';
    let remoteStock = 0;
    let remotePrice = 0;
    let reachedMidPost!: () => void;
    let releaseMidPost!: () => void;
    const midPostPaused = new Promise<void>(r => { reachedMidPost = r; });
    const midPostResume = new Promise<void>(r => { releaseMidPost = r; });

    officialTransportHandler = async (request) => {
      const url = new URL(request.url);
      if (url.pathname === '/users/me') {
        return Response.json({ id: Number(sellerId), site_id: 'MLB', tags: ['test_user'], status: { site_status: 'active', sell: { allow: true } } });
      }
      if (url.pathname === `/users/${sellerId}/items/search`) {
        return Response.json({ results: postItemsCalls > 0 ? ['MLB88001122'] : [], paging: { total: postItemsCalls > 0 ? 1 : 0, limit: 50, offset: 0 } });
      }
      if (url.pathname === '/categories/MLB9198') {
        return Response.json({ id: 'MLB9198', name: 'Acessórios', path_from_root: [{ id: 'MLB9198', name: 'Acessórios' }], settings: { listing_allowed: true, max_title_length: 60, max_pictures_per_item: 6, minimum_price: 5 } });
      }
      if (url.pathname === '/categories/MLB9198/attributes') {
        return Response.json([{ id: 'BRAND', name: 'Marca', tags: { required: true } }, { id: 'MODEL', name: 'Modelo', tags: { required: true } }]);
      }
      if (url.pathname === '/items/validate' && request.method === 'POST') {
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/items' && request.method === 'POST') {
        postItemsCalls += 1;
        const body = await request.json() as { title?: string; family_name?: string; price: number; available_quantity: number };
        remoteTitle = body.title ?? body.family_name ?? '';
        remotePrice = body.price;
        remoteStock = body.available_quantity;
        // Pausa com POST /items em trânsito (com saldo 5 e título v1!)
        reachedMidPost();
        await midPostResume;
        return Response.json({
          id: 'MLB88001122',
          seller_id: Number(sellerId),
          title: remoteTitle,
          price: remotePrice,
          currency_id: 'BRL',
          available_quantity: remoteStock,
          status: 'active',
          category_id: 'MLB9198',
          permalink: 'https://produto.mercadolivre.com.br/MLB-88001122',
        }, { status: 201 });
      }
      if (url.pathname === '/items/bulk') {
        return Response.json([{
          id: 'MLB88001122',
          status_code: 200,
          body: { id: 'MLB88001122', seller_id: Number(sellerId), title: remoteTitle, price: remotePrice, currency_id: 'BRL', available_quantity: remoteStock, status: 'active', seller_custom_field: 'SKU-MIDPOST-21', pictures: [{ secure_url: 'https://http2.mlstatic.com/D_88001122.jpg' }], variations: [] },
        }]);
      }
      if (url.pathname === '/items/MLB88001122' && request.method === 'GET') {
        return Response.json({ id: 'MLB88001122', seller_id: Number(sellerId), title: remoteTitle, price: remotePrice, currency_id: 'BRL', available_quantity: remoteStock, status: 'active', seller_custom_field: 'SKU-MIDPOST-21', pictures: [{ secure_url: 'https://http2.mlstatic.com/D_88001122.jpg' }], variations: [], sold_quantity: 0 });
      }
      if (url.pathname === '/items/MLB88001122' && request.method === 'PUT') {
        const body = await request.json() as { title?: string; family_name?: string; price?: number; available_quantity?: number };
        if (body.title !== undefined) remoteTitle = body.title;
        if (body.family_name !== undefined) remoteTitle = body.family_name;
        if (body.price !== undefined) remotePrice = body.price;
        if (body.available_quantity !== undefined) remoteStock = body.available_quantity;
        return Response.json({ id: 'MLB88001122', seller_id: Number(sellerId), title: remoteTitle, price: remotePrice, currency_id: 'BRL', available_quantity: remoteStock, status: 'active', pictures: [{ secure_url: 'https://http2.mlstatic.com/D_88001122.jpg' }], sold_quantity: 0 });
      }
      return new Response('not found', { status: 404 });
    };

    const prodB = await inv.createProduct({
      sku: 'SKU-MIDPOST-21',
      title: 'Item de Teste - Não Ofertar V1',
      basePriceCents: 4990,
      initialStock: 5,
      status: 'ACTIVE',
      imageUrl: 'https://cdn.example.com/midpost.png',
    }, session.userId);

    const pendingPubB = catalogSync.publishToDestinations({ workspaceId: session.workspaceId }, session.userId, prodB.id, {
      idempotencyKey: `p1-midpost-${Bun.randomUUIDv7()}`,
      consentConfirmed: true,
      targets: [{
        destinationKind: 'CONNECTION',
        destinationId: officialConn,
        action: 'PUBLISH_NEW',
        autoSyncCatalog: true,
        autoSyncStock: true,
        channelMetadata: { categoryId: 'MLB9198', attributes: [{ id: 'BRAND', value_name: 'Omni' }, { id: 'MODEL', value_name: 'MP1' }] },
      }],
    });
    await midPostPaused;

    // Enquanto POST /items está em trânsito (cfg.externalItemId === null!), usuário ajusta saldo para 3 (rev 2) e edita título (rev 3)
    await inv.adjustPhysicalStock(prodB.id, { movementId: Bun.randomUUIDv7(), expectedRevision: 1, delta: -2, note: '5->3 mid-POST' }, session.userId);
    await inv.updateProduct(prodB.id, { expectedRevision: 2, title: 'Item de Teste - Não Ofertar V2' }, session.userId);

    releaseMidPost();
    const resB = await pendingPubB;
    expect(resB.operations[0]?.status).toBe('APPLIED');
    expect(postItemsCalls).toBe(1); // Jamais repete POST /items!
    expect(remoteStock).toBe(3);
    expect(remoteTitle).toBe('Item de Teste - Não Ofertar V2');

    const [cfgB] = await connection.db.select().from(catalogDestinationConfigs).where(eq(catalogDestinationConfigs.productId, prodB.id));
    const [mapB] = await connection.db.select().from(spokeMappings).where(eq(spokeMappings.productId, prodB.id));
    const opsB = await connection.db.select().from(catalogSyncOperations).where(eq(catalogSyncOperations.productId, prodB.id));
    expect(cfgB!.lastPublishedProductRevision).toBe(3);
    expect(cfgB!.pendingCatalogRevision).toBeNull();
    expect(cfgB!.pendingStockRevision).toBeNull();
    expect(mapB!.lastSyncQuantity).toBe(3);
    expect(opsB.some(o => o.operationType === 'SYNC_STOCK' && o.status === 'APPLIED')).toBe(true);
    expect(opsB.some(o => o.operationType === 'UPDATE_CATALOG' && o.status === 'APPLIED')).toBe(true);

    // 8C) Edição de saldo (5->3) e título enquanto publicação está UNCERTAIN -> reconciliação /reconcile converge sem repetir POST!
    const prodC = await inv.createProduct({
      sku: 'SKU-UNC-CONVERGE-21',
      title: 'Produto Uncertain V1',
      basePriceCents: 2990,
      initialStock: 5,
      status: 'ACTIVE',
      imageUrl: 'https://cdn.example.com/unc.png',
    }, session.userId);

    configureLocalFixtureFaultsForTesting(mlLocal, 'TIMEOUT_AFTER_CREATE');
    const uncC = await catalogSync.publishToDestinations({ workspaceId: session.workspaceId }, session.userId, prodC.id, {
      idempotencyKey: `p1-unc-${Bun.randomUUIDv7()}`,
      consentConfirmed: true,
      targets: [{
        destinationKind: 'CONNECTION',
        destinationId: mlLocal,
        action: 'PUBLISH_NEW',
        autoSyncCatalog: true,
        autoSyncStock: true,
        channelMetadata: { categoryId: 'MLB9198', attributes: [{ id: 'BRAND', value_name: 'Omni' }, { id: 'MODEL', value_name: 'U1' }] },
      }],
    });
    expect(uncC.operations[0]?.status).toBe('UNCERTAIN');
    const callsBeforeReconcile = inspectLocalFixtureCountersForTesting(mlLocal).publishCalls;

    // Alterações ocorrem enquanto o destino ainda está UNCERTAIN (sem externalItemId)
    await inv.adjustPhysicalStock(prodC.id, { movementId: Bun.randomUUIDv7(), expectedRevision: 1, delta: -2, note: '5->3 while UNCERTAIN' }, session.userId);
    await inv.updateProduct(prodC.id, { expectedRevision: 2, title: 'Produto Uncertain V2' }, session.userId);

    // Reconciliação descobre o item criado na origem, vincula sem novo POST e converge título + saldo automaticamente!
    const recC = await catalogSync.reconcileUncertainOperation({ workspaceId: session.workspaceId }, session.userId, uncC.operations[0]!.id);
    expect(recC.status).toBe('APPLIED');
    expect(inspectLocalFixtureCountersForTesting(mlLocal).publishCalls).toBe(callsBeforeReconcile);

    const remoteC = findLocalFixtureCatalogItemsBySku(mlLocal, prodC.sku)[0]!;
    const [cfgC] = await connection.db.select().from(catalogDestinationConfigs).where(eq(catalogDestinationConfigs.productId, prodC.id));
    const [mapC] = await connection.db.select().from(spokeMappings).where(eq(spokeMappings.productId, prodC.id));
    expect(remoteC.declaredStock).toBe(3);
    expect(remoteC.title).toBe('Produto Uncertain V2');
    expect(cfgC!.lastPublishedProductRevision).toBe(3);
    expect(cfgC!.pendingCatalogRevision).toBeNull();
    expect(cfgC!.pendingStockRevision).toBeNull();
    expect(mapC!.lastSyncQuantity).toBe(3);
  });
});
