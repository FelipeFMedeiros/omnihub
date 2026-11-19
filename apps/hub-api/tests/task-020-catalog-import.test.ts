import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  canonicalOrders,
  catalogImportJobItems,
  catalogImportJobs,
  connectionCredentials,
  connections,
  createDatabase,
  erpDestinations,
  inventoryLedger,
  products,
  spokeMappings,
  users,
  workspaceCatalogSettings,
  workspacePreferenceEvents,
  workspaces,
} from '@omnihub/database';
import { requireTestDatabaseUrl } from '@omnihub/database/testing';
import type { MeliTokens } from '@omnihub/marketplace-adapters';
import { and, eq, inArray } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app';
import type { ErpTargetBinding, PipelineRuntime } from '../src/config/runtime';
import { loadSecurityEnv } from '../src/config/security';
import { ConnectionCredentialStore } from '../src/services/connection-credentials';
import { ConnectionRuntime } from '../src/services/connection-runtime';
import { ConnectionsService } from '../src/services/connections.service';
import { CredentialCipher } from '../src/services/credential-cipher';
import { ManagedMockErpPool } from '../src/services/managed-mock-erp.service';
import { OrderIngestionService } from '../src/services/order-ingestion.service';
import { testDatabaseUrl } from './helpers';

const origin = 'http://localhost:5173';
const security = loadSecurityEnv({
  NODE_ENV: 'development',
  PUBLIC_HUB_URL: 'http://localhost:3000',
  CORS_ORIGINS: origin,
  JWT_SECRET: 'task020-jwt-secret-min-32-chars-isolated-test',
  CLOUDFLARE_TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA',
});
const adminToken = 'task020-operator-admin-token-min-32-chars!!';

interface BrowserSession {
  readonly cookie: string;
  readonly csrfToken: string;
  readonly userId: string;
  readonly workspaceId: string;
}

describe.skipIf(!testDatabaseUrl)('TASK-020 — Importação de catálogo (Mercado Livre + Mock ERP gerenciado)', () => {
  let connection: ReturnType<typeof createDatabase>;
  const createdUserIds: string[] = [];
  const createdWorkspaceIds: string[] = [];
  const targets: ErpTargetBinding[] = [];
  let app: ReturnType<typeof createApp>;
  let managedPool: ManagedMockErpPool;
  let credentialStore: ConnectionCredentialStore;

  // Controle dinâmico do transporte oficial simulado do Mercado Livre (sem chamadas reais externas)
  let officialTransportHandler: (request: Request) => Promise<Response> = async () =>
    new Response('unconfigured', { status: 500 });

  const siteverifyFetch = async (_url: string, init: RequestInit) => {
    const params = init.body instanceof URLSearchParams ? init.body : new URLSearchParams(String(init.body ?? ''));
    const token = params.get('response') ?? '';
    if (!token || token === 'INVALID_TOKEN') {
      return Response.json({ success: false, 'error-codes': ['invalid-input-response'] });
    }
    return Response.json({ success: true, hostname: 'example.com', challenge_ts: new Date().toISOString() });
  };

  async function registerBrowser(emailPrefix: string): Promise<BrowserSession> {
    const email = `${emailPrefix}-${Bun.randomUUIDv7()}@example.invalid`;
    const response = await app.handle(new Request('http://localhost:3000/api/auth/register', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: `Lojista ${emailPrefix}`,
        email,
        password: `SenhaSegura-${Bun.randomUUIDv7()}`,
        turnstileToken: 'register',
      }),
    }));
    expect(response.status).toBe(201);
    const cookie = (response.headers.get('set-cookie') ?? '').split(';')[0]!;
    const payload = await response.json() as { user: { id: string }; workspace: { id: string }; csrfToken: string };
    createdUserIds.push(payload.user.id);
    createdWorkspaceIds.push(payload.workspace.id);
    return { cookie, csrfToken: payload.csrfToken, userId: payload.user.id, workspaceId: payload.workspace.id };
  }

  function browserRequest(
    session: BrowserSession,
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    body?: unknown,
    overrides?: { csrfToken?: string | null; turnstileToken?: string | null; originHeader?: string | null },
  ) {
    const headers: Record<string, string> = { Cookie: session.cookie };
    if (method !== 'GET') {
      if (overrides?.originHeader !== null) headers.Origin = overrides?.originHeader ?? origin;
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

  async function createOfficialConnectedMeliShop(session: BrowserSession, sellerId: string, name: string): Promise<string> {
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
      accessToken: `APP_USR-secret-token-${sellerId}`,
      refreshToken: `TG-secret-refresh-${sellerId}`,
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
      clientId: '99990001',
      clientSecret: 'test-meli-client-secret-for-task020',
      redirectUri: 'https://hub.example.invalid/api/oauth/meli/callback',
      publicHubUrl: 'https://hub.example.invalid',
      returnUrl: 'https://hub.example.invalid/connections',
      transport: request => officialTransportHandler(request),
    });

    managedPool = new ManagedMockErpPool(connection.db, targets, {
      masterSecret: security.jwtSecret,
    });
    const connRuntime = new ConnectionRuntime(
      connection.db,
      new ConnectionsService(connection.db, credentialStore),
      [],
      targets,
      managedPool,
    );
    managedPool.setReconcileHook(() => connRuntime.reconcile());

    const pipelineRuntime: PipelineRuntime = {
      adminToken,
      webhookSecret: 'task020-unused-webhook-secret-min-32-chars!!',
      erpUrl: 'http://127.0.0.1:3002',
      mockAdminToken: 'task020-unused-mock-admin-token-min-32-chars',
      erpTargets: targets,
      pipelines: [],
      connectionRuntime: connRuntime,
      managedMockErp: managedPool,
    };

    app = createApp({ db: connection.db, corsOrigins: [origin], runtime: pipelineRuntime, security, siteverifyFetch });
  });

  afterAll(async () => {
    if (createdWorkspaceIds.length > 0) {
      await connection.db.delete(catalogImportJobItems).where(inArray(catalogImportJobItems.workspaceId, createdWorkspaceIds));
      await connection.db.delete(catalogImportJobs).where(inArray(catalogImportJobs.workspaceId, createdWorkspaceIds));
      await connection.db.delete(inventoryLedger).where(inArray(inventoryLedger.workspaceId, createdWorkspaceIds));
      await connection.db.delete(canonicalOrders).where(inArray(canonicalOrders.workspaceId, createdWorkspaceIds));
      await connection.db.delete(spokeMappings).where(inArray(spokeMappings.workspaceId, createdWorkspaceIds));
      await connection.db.delete(products).where(inArray(products.workspaceId, createdWorkspaceIds));
      await connection.db.delete(workspaceCatalogSettings).where(inArray(workspaceCatalogSettings.workspaceId, createdWorkspaceIds));
      await connection.db.delete(workspacePreferenceEvents).where(inArray(workspacePreferenceEvents.workspaceId, createdWorkspaceIds));
      await connection.db.delete(connectionCredentials).where(inArray(connectionCredentials.workspaceId, createdWorkspaceIds));
      await connection.db.delete(connections).where(inArray(connections.workspaceId, createdWorkspaceIds));
      await connection.db.delete(erpDestinations).where(inArray(erpDestinations.workspaceId, createdWorkspaceIds));
      await connection.db.delete(workspaces).where(inArray(workspaces.id, createdWorkspaceIds));
    }
    if (createdUserIds.length > 0) {
      await connection.db.delete(users).where(inArray(users.id, createdUserIds));
    }
    await connection.client.end();
  });

  test('1. Origens, prévia read-only (zero gravação) e canais Amazon/Shopee com 501 explícito', async () => {
    const session = await registerBrowser('t20-sources');

    // Cria 1 loja ML local + 1 Amazon + 1 Shopee
    const mlRes = await browserRequest(session, 'POST', '/api/v1/connections', {
      name: 'ML Local 20',
      platform: 'MERCADO_LIVRE',
      transportMode: 'LOCAL_FIXTURE',
    });
    expect(mlRes.status).toBe(201);
    const ml = await mlRes.json() as { id: string };

    const amzRes = await browserRequest(session, 'POST', '/api/v1/connections', {
      name: 'Amazon Loja',
      platform: 'AMAZON',
      transportMode: 'LOCAL_FIXTURE',
    });
    expect(amzRes.status).toBe(201);
    const amz = await amzRes.json() as { id: string };

    const shpRes = await browserRequest(session, 'POST', '/api/v1/connections', {
      name: 'Shopee Loja',
      platform: 'SHOPEE',
      transportMode: 'LOCAL_FIXTURE',
    });
    expect(shpRes.status).toBe(201);
    const shp = await shpRes.json() as { id: string };

    // Define ML Local como referência principal
    const setPrimary = await browserRequest(session, 'PATCH', '/api/v1/workspace/catalog-settings/primary', {
      expectedRevision: 1,
      primary: { kind: 'CONNECTION', id: ml.id },
      reason: 'Origem principal para importação',
    });
    expect(setPrimary.status).toBe(200);

    // GET /sources reporta principal + capacidades explícitas
    const sourcesRes = await browserRequest(session, 'GET', '/api/v1/catalog-import/sources');
    expect(sourcesRes.status).toBe(200);
    const sourcesPayload = await sourcesRes.json() as {
      primaryReference: { kind: string; id: string } | null;
      sources: Array<{ id: string; supported: boolean; unsupportedCode: string | null; isPrimaryReference: boolean }>;
    };
    expect(sourcesPayload.primaryReference).toEqual({ kind: 'CONNECTION', id: ml.id });
    expect(sourcesPayload.sources.find(s => s.id === ml.id)?.isPrimaryReference).toBe(true);
    expect(sourcesPayload.sources.find(s => s.id === ml.id)?.supported).toBe(true);
    expect(sourcesPayload.sources.find(s => s.id === amz.id)?.supported).toBe(false);
    expect(sourcesPayload.sources.find(s => s.id === amz.id)?.unsupportedCode).toBe('CATALOG_IMPORT_NOT_SUPPORTED');
    expect(sourcesPayload.sources.find(s => s.id === shp.id)?.supported).toBe(false);

    // Amazon e Shopee retornam 501 explícito (nunca lista vazia falsa)
    const amzBrowse = await browserRequest(session, 'GET', `/api/v1/catalog-import/sources/CONNECTION/${amz.id}/items`);
    expect(amzBrowse.status).toBe(501);
    expect((await amzBrowse.json() as { error: { code: string } }).error.code).toBe('CATALOG_IMPORT_NOT_SUPPORTED');

    const shpPreview = await browserRequest(session, 'POST', '/api/v1/catalog-import/preview', {
      sourceKind: 'CONNECTION',
      sourceId: shp.id,
      mode: 'ALL',
    });
    expect(shpPreview.status).toBe(501);

    // Navegar + preview explícito na ML Local NÃO grava nenhum produto, vínculo, ledger ou job
    const browseRes = await browserRequest(session, 'GET', `/api/v1/catalog-import/sources/CONNECTION/${ml.id}/items?limit=10&offset=0`);
    expect(browseRes.status).toBe(200);
    const browse = await browseRes.json() as {
      items: Array<{ item: { externalItemId: string; externalVariantId: string; remoteRevision: string }; plan: string; conflictCode: string | null; proposedInitialStock: number }>;
    };
    expect(browse.items.length).toBe(5);
    expect(browse.items.every(e => e.proposedInitialStock === 0)).toBe(true); // applyInitialStock=false por padrão!
    expect(browse.items.some(e => e.conflictCode === 'MISSING_SKU')).toBe(true);

    const previewRes = await browserRequest(session, 'POST', '/api/v1/catalog-import/preview', {
      sourceKind: 'CONNECTION',
      sourceId: ml.id,
      mode: 'SELECTED',
      applyInitialStock: true,
      selectedItems: [{
        externalItemId: browse.items[0]!.item.externalItemId,
        externalVariantId: browse.items[0]!.item.externalVariantId,
        expectedRemoteRevision: browse.items[0]!.item.remoteRevision,
      }],
    });
    expect(previewRes.status).toBe(200);

    // Banco continua zerado para este workspace após browse + preview
    const dbProducts = await connection.db.select().from(products).where(eq(products.workspaceId, session.workspaceId));
    const dbMappings = await connection.db.select().from(spokeMappings).where(eq(spokeMappings.workspaceId, session.workspaceId));
    const dbLedger = await connection.db.select().from(inventoryLedger).where(eq(inventoryLedger.workspaceId, session.workspaceId));
    const dbJobs = await connection.db.select().from(catalogImportJobs).where(eq(catalogImportJobs.workspaceId, session.workspaceId));
    expect(dbProducts.length).toBe(0);
    expect(dbMappings.length).toBe(0);
    expect(dbLedger.length).toBe(0);
    expect(dbJobs.length).toBe(0);
  });

  test('2. Importar selecionados: variações separadas, SKU manual obrigatório (nunca por título), remoteRevision, pausados e trilha INITIAL_BASELINE sem SALE/FULFILLMENT/ERP_SYNC', async () => {
    const session = await registerBrowser('t20-selected');
    const ml = await (await browserRequest(session, 'POST', '/api/v1/connections', {
      name: 'ML Selecionados',
      platform: 'MERCADO_LIVRE',
      transportMode: 'LOCAL_FIXTURE',
    })).json() as { id: string };

    const browse = await (await browserRequest(session, 'GET', `/api/v1/catalog-import/sources/CONNECTION/${ml.id}/items?limit=10&offset=0`)).json() as {
      items: Array<{ item: { externalItemId: string; externalVariantId: string; title: string; declaredStock: number; remoteRevision: string; externalSku: string | null } }>;
    };

    const varItems = browse.items.filter(i => i.item.externalItemId === 'MLB2000000001');
    const pausedItem = browse.items.find(i => i.item.externalItemId === 'MLB2000000002')!;
    const noSkuItem = browse.items.find(i => i.item.externalItemId === 'MLB2000000003')!;
    expect(varItems.length).toBe(2);

    // Cria produto local com MESMO TÍTULO do item sem SKU para provar que o Hub NUNCA casa por título!
    const sameTitleRes = await browserRequest(session, 'POST', '/api/v1/inventory', {
      sku: 'SKU-OUTRO-TITULO-IGUAL',
      title: noSkuItem.item.title,
      basePriceCents: 19900,
      initialStock: 3,
      safetyStock: 0,
      status: 'ACTIVE',
    });
    expect(sameTitleRes.status).toBe(201);

    // 1) Importa 2 variações + 1 pausado + 1 sem SKU (sem override) + 1 com revisão obsoleta
    const mainItem = browse.items.find(i => i.item.externalItemId === 'MLB1234567890')!;
    const jobRes = await browserRequest(session, 'POST', '/api/v1/catalog-import/jobs', {
      idempotencyKey: `sel-job-1-${Bun.randomUUIDv7()}`,
      sourceKind: 'CONNECTION',
      sourceId: ml.id,
      mode: 'SELECTED',
      applyInitialStock: true,
      selectedItems: [
        { externalItemId: varItems[0]!.item.externalItemId, externalVariantId: varItems[0]!.item.externalVariantId, expectedRemoteRevision: varItems[0]!.item.remoteRevision },
        { externalItemId: varItems[1]!.item.externalItemId, externalVariantId: varItems[1]!.item.externalVariantId, expectedRemoteRevision: varItems[1]!.item.remoteRevision },
        { externalItemId: pausedItem.item.externalItemId, expectedRemoteRevision: pausedItem.item.remoteRevision },
        { externalItemId: noSkuItem.item.externalItemId, expectedRemoteRevision: noSkuItem.item.remoteRevision },
        { externalItemId: mainItem.item.externalItemId, expectedRemoteRevision: 'stale-revision-hash' },
      ],
    });
    expect(jobRes.status).toBe(200);
    const job = await jobRes.json() as {
      status: string;
      createdCount: number;
      conflictCount: number;
      items: Array<{ externalItemId: string; externalVariantId: string; outcome: string; conflictCode: string | null }>;
    };
    expect(job.status).toBe('COMPLETED');
    expect(job.createdCount).toBe(3); // 2 variações + 1 pausado
    expect(job.conflictCount).toBe(2); // noSkuItem (MISSING_SKU) + mainItem (REMOTE_ITEM_CHANGED)

    expect(job.items.find(i => i.externalItemId === 'MLB2000000003')?.conflictCode).toBe('MISSING_SKU');
    expect(job.items.find(i => i.externalItemId === 'MLB1234567890')?.conflictCode).toBe('REMOTE_ITEM_CHANGED');

    // Variações preservam identidade, estoque e mapeamento separados (sem somar saldo!)
    const wsProducts = await connection.db.select().from(products).where(eq(products.workspaceId, session.workspaceId));
    const wsMappings = await connection.db.select().from(spokeMappings).where(eq(spokeMappings.workspaceId, session.workspaceId));
    const varMappings = wsMappings.filter(m => m.externalItemId === 'MLB2000000001');
    expect(varMappings.length).toBe(2);
    expect(new Set(varMappings.map(m => m.productId)).size).toBe(2);
    expect(new Set(varMappings.map(m => m.externalVariantId)).size).toBe(2);
    // Todos os vínculos importados nascem com syncEnabled='N' (nunca publica automaticamente!)
    expect(wsMappings.every(m => m.syncEnabled === 'N')).toBe(true);

    // Anúncio pausado entra como DRAFT
    const pausedProduct = wsProducts.find(p => p.sku === pausedItem.item.externalSku)!;
    expect(pausedProduct.status).toBe('DRAFT');

    // Livro de movimentações contém SOMENTE INITIAL_BASELINE (zero SALE, FULFILLMENT, ERP_SYNC e zero canonical_orders)
    const wsLedger = await connection.db.select().from(inventoryLedger).where(eq(inventoryLedger.workspaceId, session.workspaceId));
    expect(wsLedger.every(entry => entry.reason === 'INITIAL_BASELINE')).toBe(true);
    const wsOrders = await connection.db.select().from(canonicalOrders).where(eq(canonicalOrders.workspaceId, session.workspaceId));
    expect(wsOrders.length).toBe(0);

    // 2) Agora resolve MISSING_SKU com skuOverride explícito -> CREATED
    const resolveRes = await browserRequest(session, 'POST', '/api/v1/catalog-import/jobs', {
      idempotencyKey: `sel-job-2-${Bun.randomUUIDv7()}`,
      sourceKind: 'CONNECTION',
      sourceId: ml.id,
      mode: 'SELECTED',
      applyInitialStock: false,
      selectedItems: [{
        externalItemId: noSkuItem.item.externalItemId,
        expectedRemoteRevision: noSkuItem.item.remoteRevision,
        skuOverride: 'SKU-RESOLVIDO-MANUAL-03',
      }],
    });
    expect(resolveRes.status).toBe(200);
    const resolvedJob = await resolveRes.json() as { createdCount: number };
    expect(resolvedJob.createdCount).toBe(1);

    const [createdManual] = await connection.db.select().from(products).where(and(
      eq(products.workspaceId, session.workspaceId),
      eq(products.sku, 'SKU-RESOLVIDO-MANUAL-03'),
    ));
    expect(createdManual).toBeDefined();
    expect(createdManual!.currentStock).toBe(0); // applyInitialStock=false respeitado!
  });

  test('3. Importar todos paginado (ML oficial via custódia), falha parcial 429 + retomada, idempotência, proteção de edições/reservas/arquivados e erros 401/403 sanitizados', async () => {
    const session = await registerBrowser('t20-official-all');
    const sellerId = String(700_000_000 + Math.floor(Math.random() * 199_999_999));
    const connId = await createOfficialConnectedMeliShop(session, sellerId, 'ML Oficial Paginado');

    let remoteCatalog = [
      { id: 'MLB5001', title: 'Cabo HDMI 2.1', price: 45, stock: 10, sku: 'SKU-OF-01', status: 'active' },
      { id: 'MLB5002', title: 'Suporte Monitor', price: 120, stock: 8, sku: 'SKU-OF-02', status: 'active' },
      { id: 'MLB5003', title: 'Hub USB-C 7 em 1', price: 180, stock: 6, sku: 'SKU-OF-03', status: 'active' },
      { id: 'MLB5004', title: 'Webcam Full HD', price: 210, stock: 4, sku: 'SKU-OF-04', status: 'paused' },
      { id: 'MLB5005', title: 'Mousepad XL', price: 65, stock: 15, sku: 'SKU-OF-05', status: 'active' },
    ];
    let failOffset2With429 = true;
    let forceStatus: 401 | 403 | null = null;
    const calledBulkEndpoints: string[] = [];

    officialTransportHandler = async (request) => {
      const url = new URL(request.url);
      if (url.pathname === '/oauth/token') {
        return Response.json({ error: 'invalid_grant', message: 'Error validating grant' }, { status: 400 });
      }
      if (url.pathname === '/users/me') {
        if (forceStatus === 401) return Response.json({ message: 'invalid_token APP_USR-leak-must-never-appear' }, { status: 401 });
        return Response.json({
          id: Number(sellerId),
          site_id: 'MLB',
          tags: ['test_user'],
          status: { site_status: 'active', list: { allow: true }, buy: { allow: true }, sell: { allow: true } },
        });
      }
      if (url.pathname === `/users/${sellerId}/items/search`) {
        if (forceStatus === 403) return Response.json({ message: 'forbidden' }, { status: 403 });
        const limit = Number(url.searchParams.get('limit') ?? '20');
        const offset = Number(url.searchParams.get('offset') ?? '0');
        if (failOffset2With429 && offset === 2) {
          return Response.json({ message: 'Too many requests' }, { status: 429 });
        }
        const slice = remoteCatalog.slice(offset, offset + limit);
        return Response.json({
          seller_id: sellerId,
          results: slice.map(i => i.id),
          paging: { total: remoteCatalog.length, limit, offset },
        });
      }
      if (url.pathname === '/items/bulk') {
        calledBulkEndpoints.push(url.pathname + url.search);
        const ids = (url.searchParams.get('ids') ?? '').split(',');
        return Response.json(ids.map(id => {
          const entry = remoteCatalog.find(i => i.id === id);
          if (!entry) return { id, status_code: 404, body: { error: 'not_found' } };
          return {
            id,
            status_code: 200,
            body: {
              id: entry.id,
              seller_id: Number(sellerId),
              title: entry.title,
              price: entry.price,
              currency_id: 'BRL',
              available_quantity: entry.stock,
              status: entry.status,
              seller_custom_field: entry.sku,
              variations: [],
            },
          };
        }));
      }
      return new Response('not found', { status: 404 });
    };

    // 1) Inicia Importar Todos com pageSize=2 -> Página 1 (2 itens) conclui, Página 2 falha com 429
    const idempotencyKey = `all-official-${Bun.randomUUIDv7()}`;
    const firstRunRes = await browserRequest(session, 'POST', '/api/v1/catalog-import/jobs', {
      idempotencyKey,
      sourceKind: 'CONNECTION',
      sourceId: connId,
      mode: 'ALL',
      applyInitialStock: true,
      pageSize: 2,
    });
    expect(firstRunRes.status).toBe(200);
    const firstJob = await firstRunRes.json() as {
      id: string;
      status: string;
      resumable: boolean;
      errorCode: string | null;
      errorMessage: string | null;
      pagesProcessed: number;
      currentOffset: number;
      createdCount: number;
    };
    expect(firstJob.status).toBe('FAILED');
    expect(firstJob.resumable).toBe(true);
    expect(firstJob.errorCode).toBe('UPSTREAM_RATE_LIMITED');
    expect(firstJob.pagesProcessed).toBe(1);
    expect(firstJob.currentOffset).toBe(2);
    expect(firstJob.createdCount).toBe(2);
    expect(calledBulkEndpoints.every(u => u.startsWith('/items/bulk?ids='))).toBe(true);

    // 2) Libera 429 e retoma o job -> conclui páginas 2 e 3 (todos os 5 itens) sem duplicar página 1!
    failOffset2With429 = false;
    const resumeRes = await browserRequest(session, 'POST', `/api/v1/catalog-import/jobs/${firstJob.id}/resume`, { pageSize: 2 });
    expect(resumeRes.status).toBe(200);
    const resumed = await resumeRes.json() as {
      status: string;
      pagesProcessed: number;
      totalDiscovered: number;
      createdCount: number;
      skippedCount: number;
      failedCount: number;
    };
    expect(resumed.status).toBe('COMPLETED');
    expect(resumed.pagesProcessed).toBe(3);
    expect(resumed.totalDiscovered).toBe(5);
    expect(resumed.createdCount).toBe(5);
    expect(resumed.failedCount).toBe(0);

    // 3) Repetir com a MESMA idempotencyKey retorna exatamente o mesmo job COMPLETED sem duplicar produtos nem estoque
    const repeatRes = await browserRequest(session, 'POST', '/api/v1/catalog-import/jobs', {
      idempotencyKey,
      sourceKind: 'CONNECTION',
      sourceId: connId,
      mode: 'ALL',
      applyInitialStock: true,
      pageSize: 2,
    });
    expect(repeatRes.status).toBe(200);
    const repeated = await repeatRes.json() as { id: string; createdCount: number };
    expect(repeated.id).toBe(firstJob.id);

    const allProducts = await connection.db.select().from(products).where(eq(products.workspaceId, session.workspaceId));
    expect(allProducts.length).toBe(5);
    expect(allProducts.find(p => p.sku === 'SKU-OF-01')?.currentStock).toBe(10); // Não dobrou!

    // 4) Testa proteção contra sobrescrita:
    //    - SKU-OF-01: editado localmente -> deve gerar EXISTING_LOCAL_EDITS_OR_RESERVATIONS
    //    - SKU-OF-02: recebe reserva ativa -> deve gerar EXISTING_LOCAL_EDITS_OR_RESERVATIONS
    //    - SKU-OF-03: arquivado -> deve gerar ARCHIVED_PRODUCT_CONFLICT
    //    - SKU-OF-04: intocado localmente -> muda título na origem -> deve atualizar (UPDATE_ALLOWED) sem mexer no saldo!
    const p1 = allProducts.find(p => p.sku === 'SKU-OF-01')!;
    const p2 = allProducts.find(p => p.sku === 'SKU-OF-02')!;
    const p3 = allProducts.find(p => p.sku === 'SKU-OF-03')!;

    expect((await browserRequest(session, 'PATCH', `/api/v1/inventory/items/${p1.id}`, {
      expectedRevision: p1.revision,
      title: 'Cabo HDMI Editado no Hub',
    })).status).toBe(200);

    // Reserva 2 unidades em p2
    const ingestion = new OrderIngestionService(connection.db, { workspaceId: session.workspaceId, connectionId: null });
    await ingestion.ingest({
      id: Bun.randomUUIDv7(),
      externalOrderId: `EXT-RES-${Bun.randomUUIDv7()}`,
      source: 'MANUAL',
      status: 'PAID',
      totalAmountCents: 24000,
      customer: { externalCustomerId: 'c-t20', documentNumber: '12345678901', name: 'Cliente Teste', email: 'c@example.invalid' },
      shippingAddress: { street: 'Rua A', number: '10', neighborhood: 'Centro', city: 'São Paulo', state: 'SP', postalCode: '01001000' },
      items: [{ sku: 'SKU-OF-02', externalItemId: 'manual-2', title: 'Suporte Monitor', quantity: 2, unitPriceCents: 12000, currency: 'BRL' }],
      createdAt: new Date(),
    }, { raw: true });

    expect((await browserRequest(session, 'POST', `/api/v1/inventory/items/${p3.id}/archive`, {
      expectedRevision: p3.revision,
      disableActiveSyncs: true,
    })).status).toBe(200);

    // Altera títulos remotamente para todos os 4 primeiros
    remoteCatalog = remoteCatalog.map(item =>
      ['MLB5001', 'MLB5002', 'MLB5003', 'MLB5004'].includes(item.id)
        ? { ...item, title: `${item.title} (Atualizado ML)`, stock: 999 }
        : item,
    );

    const secondJobRes = await browserRequest(session, 'POST', '/api/v1/catalog-import/jobs', {
      idempotencyKey: `all-official-reimport-${Bun.randomUUIDv7()}`,
      sourceKind: 'CONNECTION',
      sourceId: connId,
      mode: 'ALL',
      applyInitialStock: true,
      pageSize: 5,
    });
    expect(secondJobRes.status).toBe(200);
    const secondJob = await secondJobRes.json() as {
      updatedCount: number;
      skippedCount: number;
      conflictCount: number;
      items: Array<{ externalItemId: string; outcome: string; conflictCode: string | null }>;
    };
    expect(secondJob.updatedCount).toBe(1); // apenas MLB5004
    expect(secondJob.skippedCount).toBe(1); // MLB5005 idêntico
    expect(secondJob.conflictCount).toBe(3); // MLB5001, MLB5002, MLB5003
    expect(secondJob.items.find(i => i.externalItemId === 'MLB5001')?.conflictCode).toBe('EXISTING_LOCAL_EDITS_OR_RESERVATIONS');
    expect(secondJob.items.find(i => i.externalItemId === 'MLB5002')?.conflictCode).toBe('EXISTING_LOCAL_EDITS_OR_RESERVATIONS');
    expect(secondJob.items.find(i => i.externalItemId === 'MLB5003')?.conflictCode).toBe('ARCHIVED_PRODUCT_CONFLICT');
    expect(secondJob.items.find(i => i.externalItemId === 'MLB5004')?.outcome).toBe('UPDATED');

    // Confirma que SKU-OF-01 preservou edição local e SKU-OF-04 atualizou título SEM tocar no saldo (continua 4, nunca 999!)
    const [p1After] = await connection.db.select().from(products).where(eq(products.id, p1.id));
    const [p4After] = await connection.db.select().from(products).where(and(eq(products.workspaceId, session.workspaceId), eq(products.sku, 'SKU-OF-04')));
    expect(p1After!.title).toBe('Cabo HDMI Editado no Hub');
    expect(p4After!.title).toBe('Webcam Full HD (Atualizado ML)');
    expect(p4After!.currentStock).toBe(4);

    // 5) Erros 403 e 401 sanitizados (nunca vazam tokens)
    forceStatus = 403;
    const err403 = await browserRequest(session, 'GET', `/api/v1/catalog-import/sources/CONNECTION/${connId}/items`);
    expect(err403.status).toBe(403);
    expect(await err403.text()).not.toContain('APP_USR');

    forceStatus = 401;
    const err401 = await browserRequest(session, 'GET', `/api/v1/catalog-import/sources/CONNECTION/${connId}/items`);
    expect(err401.status).toBe(502);
    const err401Body = await err401.text();
    expect(err401Body).toContain('UPSTREAM_UNAUTHORIZED');
    expect(err401Body).not.toContain('APP_USR');
  });

  test('4. Mock ERP gerenciado pela UI: provisionamento isolado, cadastro de catálogo, importação, reinício em memória e reconciliação com fence', async () => {
    const session = await registerBrowser('t20-mock-erp');

    // Conta nasce sem ERP
    const emptyErps = await (await browserRequest(session, 'GET', '/api/v1/erp-destinations')).json() as { data: unknown[] };
    expect(emptyErps.data.length).toBe(0);

    // Provisiona Mock ERP via UI (201 na primeira chamada, 200 idempotente na segunda; zero URL/segredo exposto)
    const prov1 = await browserRequest(session, 'POST', '/api/v1/erp-destinations/provision-mock', {});
    expect(prov1.status).toBe(201);
    const prov1Body = await prov1.text();
    expect(prov1Body).not.toContain('adminToken');
    expect(prov1Body).not.toContain('webhookSecret');
    expect(prov1Body).not.toContain('TASK015-MOCK');
    const provisioned = JSON.parse(prov1Body) as {
      created: boolean;
      destination: { id: string; name: string; state: string; providerKind: string; inMemorySimulator: boolean };
      inMemoryLimitNotice: string;
    };
    expect(provisioned.created).toBe(true);
    expect(provisioned.destination.state).toBe('ACTIVE');
    expect(provisioned.destination.providerKind).toBe('MANAGED_MOCK_TEMPLATE');
    expect(provisioned.destination.inMemorySimulator).toBe(true);
    expect(provisioned.inMemoryLimitNotice).toContain('memória');

    const prov2 = await browserRequest(session, 'POST', '/api/v1/erp-destinations/provision-mock', {});
    expect(prov2.status).toBe(200);
    expect((await prov2.json() as { destination: { id: string } }).destination.id).toBe(provisioned.destination.id);

    const destId = provisioned.destination.id;

    // Cadastra 2 itens de teste no Mock ERP via BFF
    const item1Res = await browserRequest(session, 'POST', `/api/v1/erp-destinations/${destId}/catalog`, {
      sku: 'SKU-ERP-UI-01',
      title: 'Monitor Ultrawide 29',
      basePriceCents: 129900,
      warehouseStock: 7,
    });
    expect(item1Res.status).toBe(201);

    const item2Res = await browserRequest(session, 'POST', `/api/v1/erp-destinations/${destId}/catalog`, {
      sku: 'SKU-ERP-UI-02',
      title: 'Braço Articulado',
      basePriceCents: 24990,
      warehouseStock: 12,
    });
    expect(item2Res.status).toBe(201);

    // Importa catálogo completo do Mock ERP aplicando estoque inicial
    const importErpRes = await browserRequest(session, 'POST', '/api/v1/catalog-import/jobs', {
      idempotencyKey: `erp-import-${Bun.randomUUIDv7()}`,
      sourceKind: 'ERP',
      sourceId: destId,
      mode: 'ALL',
      applyInitialStock: true,
    });
    expect(importErpRes.status).toBe(200);
    const erpJob = await importErpRes.json() as { status: string; createdCount: number };
    expect(erpJob.status).toBe('COMPLETED');
    expect(erpJob.createdCount).toBe(2);

    // Verifica que ZERO ERP_SYNC foi criado (apenas INITIAL_BASELINE)
    const ledgerRows = await connection.db.select().from(inventoryLedger).where(eq(inventoryLedger.workspaceId, session.workspaceId));
    expect(ledgerRows.length).toBe(2);
    expect(ledgerRows.every(r => r.reason === 'INITIAL_BASELINE')).toBe(true);

    // Status antes do reinício: coerente!
    const statusBefore = await (await browserRequest(session, 'GET', `/api/v1/erp-destinations/${destId}/status`)).json() as {
      coherent: boolean;
      needsReconciliation: boolean;
      catalogCount: number;
      warehouseSkuCount: number;
      instanceStartedAt: string | null;
    };
    expect(statusBefore.coherent).toBe(true);
    expect(statusBefore.needsReconciliation).toBe(false);
    expect(statusBefore.catalogCount).toBe(2);
    expect(statusBefore.warehouseSkuCount).toBe(2);
    expect(statusBefore.instanceStartedAt).not.toBeNull();

    // Simula reinício em memória do Mock ERP
    await managedPool.resetInstanceForTesting(destId);

    // Status após reinício: detecta divergência e solicita reconciliação explícita!
    const statusAfterRestart = await (await browserRequest(session, 'GET', `/api/v1/erp-destinations/${destId}/status`)).json() as {
      coherent: boolean;
      needsReconciliation: boolean;
      mismatchedSkusCount: number;
      warehouseSkuCount: number;
    };
    expect(statusAfterRestart.coherent).toBe(false);
    expect(statusAfterRestart.needsReconciliation).toBe(true);
    expect(statusAfterRestart.mismatchedSkusCount).toBe(2);
    expect(statusAfterRestart.warehouseSkuCount).toBe(0);

    // Reimportar catálogo após reinício NÃO restaura armazém nem gera reposição!
    const reimportAfterRestart = await browserRequest(session, 'POST', '/api/v1/catalog-import/jobs', {
      idempotencyKey: `erp-reimport-${Bun.randomUUIDv7()}`,
      sourceKind: 'ERP',
      sourceId: destId,
      mode: 'ALL',
      applyInitialStock: true,
    });
    expect(reimportAfterRestart.status).toBe(200);
    const ledgerAfterReimport = await connection.db.select().from(inventoryLedger).where(eq(inventoryLedger.workspaceId, session.workspaceId));
    expect(ledgerAfterReimport.length).toBe(2); // Nenhum ledger extra gerado!

    // Executa reconciliação explícita com fence -> restaura coerência a partir do Hub!
    const reconcileRes = await browserRequest(session, 'POST', `/api/v1/erp-destinations/${destId}/reconcile`, {});
    expect(reconcileRes.status).toBe(200);
    const reconciled = await reconcileRes.json() as {
      reconciled: boolean;
      warehouseSkusSynced: number;
      status: { coherent: boolean; needsReconciliation: boolean; warehouseSkuCount: number };
    };
    expect(reconciled.reconciled).toBe(true);
    expect(reconciled.warehouseSkusSynced).toBe(2);
    expect(reconciled.status.coherent).toBe(true);
    expect(reconciled.status.needsReconciliation).toBe(false);
    expect(reconciled.status.warehouseSkuCount).toBe(2);
  });

  test('5. Isolamento multi-workspace (SKUs e IDs externos idênticos) e segurança (CSRF, Turnstile e recusa de bearer)', async () => {
    const wsA = await registerBrowser('t20-iso-a');
    const wsB = await registerBrowser('t20-iso-b');

    // Ambos provisionam seus próprios Mock ERPs isolados e criam o MESMO SKU
    const erpA = (await (await browserRequest(wsA, 'POST', '/api/v1/erp-destinations/provision-mock', {})).json() as { destination: { id: string } }).destination.id;
    const erpB = (await (await browserRequest(wsB, 'POST', '/api/v1/erp-destinations/provision-mock', {})).json() as { destination: { id: string } }).destination.id;
    expect(erpA).not.toBe(erpB);

    await browserRequest(wsA, 'POST', `/api/v1/erp-destinations/${erpA}/catalog`, {
      sku: 'SKU-IDENTICO-01',
      title: 'Produto Negócio A',
      basePriceCents: 10000,
      warehouseStock: 5,
    });
    await browserRequest(wsB, 'POST', `/api/v1/erp-destinations/${erpB}/catalog`, {
      sku: 'SKU-IDENTICO-01',
      title: 'Produto Negócio B',
      basePriceCents: 25000,
      warehouseStock: 99,
    });

    // Ambos criam loja ML local e importam o mesmo externalItemId MLB1234567890
    const mlA = (await (await browserRequest(wsA, 'POST', '/api/v1/connections', { name: 'ML A', platform: 'MERCADO_LIVRE', transportMode: 'LOCAL_FIXTURE' })).json() as { id: string }).id;
    const mlB = (await (await browserRequest(wsB, 'POST', '/api/v1/connections', { name: 'ML B', platform: 'MERCADO_LIVRE', transportMode: 'LOCAL_FIXTURE' })).json() as { id: string }).id;

    expect((await browserRequest(wsA, 'POST', '/api/v1/catalog-import/jobs', {
      idempotencyKey: `iso-erp-a-${Bun.randomUUIDv7()}`,
      sourceKind: 'ERP',
      sourceId: erpA,
      mode: 'ALL',
      applyInitialStock: true,
    })).status).toBe(200);
    expect((await browserRequest(wsB, 'POST', '/api/v1/catalog-import/jobs', {
      idempotencyKey: `iso-erp-b-${Bun.randomUUIDv7()}`,
      sourceKind: 'ERP',
      sourceId: erpB,
      mode: 'ALL',
      applyInitialStock: true,
    })).status).toBe(200);

    expect((await browserRequest(wsA, 'POST', '/api/v1/catalog-import/jobs', {
      idempotencyKey: `iso-ml-a-${Bun.randomUUIDv7()}`,
      sourceKind: 'CONNECTION',
      sourceId: mlA,
      mode: 'ALL',
      applyInitialStock: false,
    })).status).toBe(200);
    expect((await browserRequest(wsB, 'POST', '/api/v1/catalog-import/jobs', {
      idempotencyKey: `iso-ml-b-${Bun.randomUUIDv7()}`,
      sourceKind: 'CONNECTION',
      sourceId: mlB,
      mode: 'ALL',
      applyInitialStock: false,
    })).status).toBe(200);

    // Estoque e título de SKU-IDENTICO-01 são 100% isolados por workspace
    const [prodA] = await connection.db.select().from(products).where(and(eq(products.workspaceId, wsA.workspaceId), eq(products.sku, 'SKU-IDENTICO-01')));
    const [prodB] = await connection.db.select().from(products).where(and(eq(products.workspaceId, wsB.workspaceId), eq(products.sku, 'SKU-IDENTICO-01')));
    expect(prodA!.title).toBe('Produto Negócio A');
    expect(prodA!.currentStock).toBe(5);
    expect(prodB!.title).toBe('Produto Negócio B');
    expect(prodB!.currentStock).toBe(99);

    // Tentativa cross-workspace retorna 404
    expect((await browserRequest(wsA, 'GET', `/api/v1/erp-destinations/${erpB}/status`)).status).toBe(404);
    expect((await browserRequest(wsA, 'GET', `/api/v1/catalog-import/sources/ERP/${erpB}/items`)).status).toBe(404);
    expect((await browserRequest(wsA, 'GET', `/api/v1/catalog-import/sources/CONNECTION/${mlB}/items`)).status).toBe(404);

    // Segurança: sem CSRF ou com Turnstile inválido -> 403
    const noCsrf = await browserRequest(wsA, 'POST', '/api/v1/erp-destinations/provision-mock', {}, { csrfToken: null });
    expect(noCsrf.status).toBe(403);
    const badTurnstile = await browserRequest(wsA, 'POST', '/api/v1/catalog-import/jobs', {
      idempotencyKey: `bad-ts-${Bun.randomUUIDv7()}`,
      sourceKind: 'ERP',
      sourceId: erpA,
      mode: 'ALL',
    }, { turnstileToken: 'INVALID_TOKEN' });
    expect(badTurnstile.status).toBe(403);

    // Segurança: bearer do operador é recusado em rotas exclusivas de sessão (401 SESSION_REQUIRED)
    const bearerImport = await app.handle(new Request('http://localhost:3000/api/v1/catalog-import/sources', {
      headers: { Authorization: `Bearer ${adminToken}`, 'X-Workspace-Id': wsA.workspaceId },
    }));
    expect(bearerImport.status).toBe(401);

    // Garante que job items foram persistidos corretamente
    const itemsA = await connection.db.select().from(catalogImportJobItems).where(eq(catalogImportJobItems.workspaceId, wsA.workspaceId));
    expect(itemsA.length).toBeGreaterThanOrEqual(5);
  });

  test('6. Concorrência (provisionamento simultâneo + importação simultânea do mesmo SKU) e timeout upstream retomável', async () => {
    const session = await registerBrowser('t20-concurrency');

    // Provisionamento simultâneo do Mock ERP: exatamente 1 destino criado, zero erro 500
    const [pA, pB] = await Promise.all([
      browserRequest(session, 'POST', '/api/v1/erp-destinations/provision-mock', {}),
      browserRequest(session, 'POST', '/api/v1/erp-destinations/provision-mock', {}),
    ]);
    expect([200, 201]).toContain(pA.status);
    expect([200, 201]).toContain(pB.status);
    const bodyA = await pA.json() as { destination: { id: string } };
    const bodyB = await pB.json() as { destination: { id: string } };
    expect(bodyA.destination.id).toBe(bodyB.destination.id);

    const destId = bodyA.destination.id;
    await browserRequest(session, 'POST', `/api/v1/erp-destinations/${destId}/catalog`, {
      sku: 'SKU-RACE-01',
      title: 'Item Concorrente',
      basePriceCents: 5000,
      warehouseStock: 9,
    });

    // Duas importações simultâneas com chaves de idempotência diferentes do mesmo SKU
    const [imp1, imp2] = await Promise.all([
      browserRequest(session, 'POST', '/api/v1/catalog-import/jobs', {
        idempotencyKey: `race-1-${Bun.randomUUIDv7()}`,
        sourceKind: 'ERP',
        sourceId: destId,
        mode: 'ALL',
        applyInitialStock: true,
      }),
      browserRequest(session, 'POST', '/api/v1/catalog-import/jobs', {
        idempotencyKey: `race-2-${Bun.randomUUIDv7()}`,
        sourceKind: 'ERP',
        sourceId: destId,
        mode: 'ALL',
        applyInitialStock: true,
      }),
    ]);
    expect(imp1.status).toBe(200);
    expect(imp2.status).toBe(200);

    // Exatamente 1 produto criado e estoque físico 9 (nunca duplicado!)
    const raceProducts = await connection.db.select().from(products).where(and(
      eq(products.workspaceId, session.workspaceId),
      eq(products.sku, 'SKU-RACE-01'),
    ));
    expect(raceProducts.length).toBe(1);
    expect(raceProducts[0]!.currentStock).toBe(9);

    // Timeout upstream em ML oficial -> job FAILED retomável com errorCode UPSTREAM_TIMEOUT
    const sellerId = String(700_000_000 + Math.floor(Math.random() * 199_999_999));
    const connId = await createOfficialConnectedMeliShop(session, sellerId, 'ML Timeout');
    officialTransportHandler = async () => {
      const err = new Error('The operation timed out');
      err.name = 'TimeoutError';
      throw err;
    };
    const timeoutJobRes = await browserRequest(session, 'POST', '/api/v1/catalog-import/jobs', {
      idempotencyKey: `timeout-job-${Bun.randomUUIDv7()}`,
      sourceKind: 'CONNECTION',
      sourceId: connId,
      mode: 'ALL',
    });
    expect(timeoutJobRes.status).toBe(200);
    const timeoutJob = await timeoutJobRes.json() as { status: string; resumable: boolean; errorCode: string | null };
    expect(timeoutJob.status).toBe('FAILED');
    expect(timeoutJob.resumable).toBe(true);
    expect(timeoutJob.errorCode).toBe('UPSTREAM_TIMEOUT');
  });

  test('7. Regressão: limite por etapa (maxItems) em Importar Todos mantém job retomável, não perde itens de página parcial e preserva statusFilter', async () => {
    const session = await registerBrowser('t20-batch-cap');

    // A) LOCAL_FIXTURE (5 itens na origem, incluindo variações e 1 item sem SKU) com maxItems=1 e pageSize=2
    const fixtureConnRes = await browserRequest(session, 'POST', '/api/v1/connections', {
      name: 'ML Fixture Cap',
      platform: 'MERCADO_LIVRE',
      transportMode: 'LOCAL_FIXTURE',
    });
    expect(fixtureConnRes.status).toBe(201);
    const fixtureConn = (await fixtureConnRes.json() as { id: string }).id;
    const firstRes = await browserRequest(session, 'POST', '/api/v1/catalog-import/jobs', {
      idempotencyKey: `cap-fixture-${Bun.randomUUIDv7()}`,
      sourceKind: 'CONNECTION',
      sourceId: fixtureConn,
      mode: 'ALL',
      applyInitialStock: true,
      pageSize: 2,
      maxItems: 1,
    });
    expect(firstRes.status).toBe(200);
    let current = await firstRes.json() as {
      id: string;
      status: string;
      resumable: boolean;
      errorCode: string | null;
      errorMessage: string | null;
      totalDiscovered: number;
      processedCount: number;
      createdCount: number;
      conflictCount: number;
      failedCount: number;
    };

    // Não pode encerrar como COMPLETED com trabalho restante!
    expect(current.status).toBe('COMPLETED_WITH_ERRORS');
    expect(current.errorCode).toBe('BATCH_LIMIT_REACHED');
    expect(current.resumable).toBe(true);
    expect(current.totalDiscovered).toBe(5);
    expect(current.processedCount).toBe(1);

    // Retoma etapa por etapa (sem precisar reenviar pageSize/maxItems) até esgotar todos os 5 itens
    let resumeLoops = 0;
    while (current.resumable && resumeLoops < 10) {
      resumeLoops += 1;
      const resumeRes = await browserRequest(session, 'POST', `/api/v1/catalog-import/jobs/${current.id}/resume`, {});
      expect(resumeRes.status).toBe(200);
      current = await resumeRes.json() as typeof current;
    }

    expect(current.status).toBe('COMPLETED');
    expect(current.resumable).toBe(false);
    expect(current.errorCode).toBeNull();
    expect(current.processedCount).toBe(5);
    expect(current.createdCount).toBe(4); // 4 itens válidos com SKU (incluindo 2 variações)
    expect(current.conflictCount).toBe(1); // 1 item sem SKU
    expect(current.failedCount).toBe(0);

    // Nenhum produto ou estoque inicial duplicado
    const createdProducts = await connection.db.select().from(products).where(eq(products.workspaceId, session.workspaceId));
    expect(createdProducts.length).toBe(4);
    for (const p of createdProducts) {
      const ledgerRows = await connection.db.select().from(inventoryLedger).where(and(
        eq(inventoryLedger.workspaceId, session.workspaceId),
        eq(inventoryLedger.productId, p.id),
      ));
      expect(ledgerRows.length).toBe(1);
      expect(ledgerRows[0]!.reason).toBe('INITIAL_BASELINE');
    }

    // B) Oficial com statusFilter='ACTIVE', maxItems=1 e pageSize=1: retomada preserva o filtro original e nunca importa o item pausado
    const sellerId = String(700_000_000 + Math.floor(Math.random() * 199_999_999));
    const officialConn = await createOfficialConnectedMeliShop(session, sellerId, 'ML Filter Preserve');
    const catalog = [
      { id: 'MLB7101', sku: 'SKU-ACT-01', title: 'Ativo 1', price: 30, stock: 5, status: 'active' },
      { id: 'MLB7102', sku: 'SKU-PAU-01', title: 'Pausado 1', price: 40, stock: 8, status: 'paused' },
      { id: 'MLB7103', sku: 'SKU-ACT-02', title: 'Ativo 2', price: 50, stock: 6, status: 'active' },
    ];
    const observedStatuses: Array<string | null> = [];
    const observedLimits: number[] = [];

    officialTransportHandler = async (request) => {
      const url = new URL(request.url);
      if (url.pathname === '/users/me') {
        return Response.json({
          id: Number(sellerId),
          site_id: 'MLB',
          tags: ['test_user'],
          status: { site_status: 'active', list: { allow: true }, buy: { allow: true }, sell: { allow: true } },
        });
      }
      if (url.pathname === `/users/${sellerId}/items/search`) {
        const statusParam = url.searchParams.get('status');
        const limit = Number(url.searchParams.get('limit') ?? '20');
        const offset = Number(url.searchParams.get('offset') ?? '0');
        observedStatuses.push(statusParam);
        observedLimits.push(limit);
        const filtered = statusParam ? catalog.filter(i => i.status === statusParam) : catalog;
        const slice = filtered.slice(offset, offset + limit);
        return Response.json({
          seller_id: sellerId,
          results: slice.map(i => i.id),
          paging: { total: filtered.length, limit, offset },
        });
      }
      if (url.pathname === '/items/bulk') {
        const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
        return Response.json(ids.map(id => {
          const entry = catalog.find(i => i.id === id);
          if (!entry) return { id, status_code: 404, body: { error: 'not_found' } };
          return {
            id,
            status_code: 200,
            body: {
              id: entry.id,
              seller_id: Number(sellerId),
              title: entry.title,
              price: entry.price,
              currency_id: 'BRL',
              available_quantity: entry.stock,
              status: entry.status,
              seller_custom_field: entry.sku,
              variations: [],
            },
          };
        }));
      }
      return new Response('not found', { status: 404 });
    };

    const activeStartRes = await browserRequest(session, 'POST', '/api/v1/catalog-import/jobs', {
      idempotencyKey: `cap-active-${Bun.randomUUIDv7()}`,
      sourceKind: 'CONNECTION',
      sourceId: officialConn,
      mode: 'ALL',
      statusFilter: 'ACTIVE',
      applyInitialStock: true,
      pageSize: 1,
      maxItems: 1,
    });
    expect(activeStartRes.status).toBe(200);
    const activeStart = await activeStartRes.json() as typeof current;
    expect(activeStart.status).toBe('COMPLETED_WITH_ERRORS');
    expect(activeStart.errorCode).toBe('BATCH_LIMIT_REACHED');
    expect(activeStart.resumable).toBe(true);
    expect(activeStart.createdCount).toBe(1);

    const activeResumeRes = await browserRequest(session, 'POST', `/api/v1/catalog-import/jobs/${activeStart.id}/resume`, {});
    expect(activeResumeRes.status).toBe(200);
    const activeDone = await activeResumeRes.json() as typeof current;
    expect(activeDone.status).toBe('COMPLETED');
    expect(activeDone.resumable).toBe(false);
    expect(activeDone.createdCount).toBe(2);

    // Todas as consultas ao search mantiveram status=active e limit=1
    expect(observedStatuses).toEqual(['active', 'active']);
    expect(observedLimits).toEqual([1, 1]);

    // Item pausado nunca foi importado
    const pausedInHub = await connection.db.select().from(products).where(and(
      eq(products.workspaceId, session.workspaceId),
      eq(products.sku, 'SKU-PAU-01'),
    ));
    expect(pausedInHub.length).toBe(0);
  });

  test('8. Regressão: retomada em modo ALL recupera erro individual no bulk (503, inclusive com variações) e falha individual de aplicação sem repetir estoque inicial', async () => {
    const session = await registerBrowser('t20-resume-failed-items');

    // A) Erro 503 em 1 de 2 itens no bulk (página única hasMore=false); ao normalizar, o item falho revela 2 variações
    const sellerId = String(700_000_000 + Math.floor(Math.random() * 199_999_999));
    const connId = await createOfficialConnectedMeliShop(session, sellerId, 'ML Bulk 503');
    let failSecondWith503 = true;
    const searchOffsets: number[] = [];
    const bulkRequests: string[][] = [];

    officialTransportHandler = async (request) => {
      const url = new URL(request.url);
      if (url.pathname === '/users/me') {
        return Response.json({
          id: Number(sellerId),
          site_id: 'MLB',
          tags: ['test_user'],
          status: { site_status: 'active', list: { allow: true }, buy: { allow: true }, sell: { allow: true } },
        });
      }
      if (url.pathname === `/users/${sellerId}/items/search`) {
        const offset = Number(url.searchParams.get('offset') ?? '0');
        const limit = Number(url.searchParams.get('limit') ?? '20');
        searchOffsets.push(offset);
        const ids = offset === 0 ? ['MLB8001', 'MLB8002'] : [];
        return Response.json({
          seller_id: sellerId,
          results: ids,
          paging: { total: 2, limit, offset },
        });
      }
      if (url.pathname === '/items/bulk') {
        const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
        bulkRequests.push(ids);
        return Response.json(ids.map(id => {
          if (id === 'MLB8001') {
            return {
              id,
              status_code: 200,
              body: {
                id: 'MLB8001',
                seller_id: Number(sellerId),
                title: 'Mouse Sem Fio Pro',
                price: 120,
                currency_id: 'BRL',
                available_quantity: 7,
                status: 'active',
                seller_custom_field: 'SKU-BULK-OK',
                variations: [],
              },
            };
          }
          if (id === 'MLB8002') {
            if (failSecondWith503) {
              return { id, status_code: 503, body: { error: 'service_unavailable' } };
            }
            return {
              id,
              status_code: 200,
              body: {
                id: 'MLB8002',
                seller_id: Number(sellerId),
                title: 'Camiseta Técnica',
                price: 89.9,
                currency_id: 'BRL',
                available_quantity: 7,
                status: 'active',
                variations: [
                  {
                    id: 9101,
                    price: 89.9,
                    available_quantity: 3,
                    seller_custom_field: 'SKU-BULK-VAR-P',
                    attribute_combinations: [{ id: 'SIZE', name: 'Tamanho', value_name: 'P' }],
                  },
                  {
                    id: 9102,
                    price: 89.9,
                    available_quantity: 4,
                    seller_custom_field: 'SKU-BULK-VAR-M',
                    attribute_combinations: [{ id: 'SIZE', name: 'Tamanho', value_name: 'M' }],
                  },
                ],
              },
            };
          }
          return { id, status_code: 404, body: { error: 'not_found' } };
        }));
      }
      return new Response('not found', { status: 404 });
    };

    const run1Res = await browserRequest(session, 'POST', '/api/v1/catalog-import/jobs', {
      idempotencyKey: `bulk503-${Bun.randomUUIDv7()}`,
      sourceKind: 'CONNECTION',
      sourceId: connId,
      mode: 'ALL',
      applyInitialStock: true,
      pageSize: 2,
    });
    expect(run1Res.status).toBe(200);
    const run1 = await run1Res.json() as {
      id: string;
      status: string;
      resumable: boolean;
      errorCode: string | null;
      createdCount: number;
      failedCount: number;
      items: Array<{ externalItemId: string; externalVariantId: string; outcome: string }>;
    };
    expect(run1.status).toBe('COMPLETED_WITH_ERRORS');
    expect(run1.errorCode).toBe('PARTIAL_ITEM_FAILURES');
    expect(run1.resumable).toBe(true);
    expect(run1.createdCount).toBe(1);
    expect(run1.failedCount).toBe(1);
    expect(searchOffsets).toEqual([0]);

    // Normaliza a origem e retoma o job
    failSecondWith503 = false;
    const resume1Res = await browserRequest(session, 'POST', `/api/v1/catalog-import/jobs/${run1.id}/resume`, {});
    expect(resume1Res.status).toBe(200);
    const resume1 = await resume1Res.json() as typeof run1;

    expect(resume1.status).toBe('COMPLETED');
    expect(resume1.resumable).toBe(false);
    expect(resume1.errorCode).toBeNull();
    expect(resume1.createdCount).toBe(3); // MLB8001 + 2 variações de MLB8002
    expect(resume1.failedCount).toBe(0);

    // NÃO consultou página vazia em offset=2; consultou apenas MLB8002 no bulk durante a retomada
    expect(searchOffsets).toEqual([0]);
    expect(bulkRequests).toEqual([['MLB8001', 'MLB8002'], ['MLB8002']]);

    // Placeholder FAILED (externalVariantId='') foi substituído pelas 2 variações reais
    expect(resume1.items.some(i => i.externalItemId === 'MLB8002' && i.externalVariantId === '')).toBe(false);
    expect(resume1.items.filter(i => i.externalItemId === 'MLB8002' && i.outcome === 'CREATED').length).toBe(2);

    // Estoque inicial de SKU-BULK-OK nunca foi duplicado (continua 7 com 1 lançamento INITIAL_BASELINE)
    const [okProd] = await connection.db.select().from(products).where(and(
      eq(products.workspaceId, session.workspaceId),
      eq(products.sku, 'SKU-BULK-OK'),
    ));
    expect(okProd!.currentStock).toBe(7);
    const okLedger = await connection.db.select().from(inventoryLedger).where(and(
      eq(inventoryLedger.workspaceId, session.workspaceId),
      eq(inventoryLedger.productId, okProd!.id),
    ));
    expect(okLedger.length).toBe(1);

    // B) Falha individual durante aplicação no Hub (reconciliação ERP ativa bloqueando apenas item novo com saldo inicial)
    const erpProv = await browserRequest(session, 'POST', '/api/v1/erp-destinations/provision-mock', {});
    const erpId = (await erpProv.json() as { destination: { id: string } }).destination.id;

    // SKU-IND-1 já existe no Hub (entrará como SKIP_IDENTICAL sem precisar de linha de base); SKU-IND-2 é novo
    expect((await browserRequest(session, 'POST', '/api/v1/inventory', {
      sku: 'SKU-IND-1',
      title: 'Item Existente ERP',
      basePriceCents: 4500,
      initialStock: 2,
      safetyStock: 0,
      status: 'ACTIVE',
    })).status).toBe(201);

    await browserRequest(session, 'POST', `/api/v1/erp-destinations/${erpId}/catalog`, {
      sku: 'SKU-IND-1',
      title: 'Item Existente ERP',
      basePriceCents: 4500,
      warehouseStock: 2,
    });
    await browserRequest(session, 'POST', `/api/v1/erp-destinations/${erpId}/catalog`, {
      sku: 'SKU-IND-2',
      title: 'Item Novo Bloqueado Na Primeira Tentativa',
      basePriceCents: 7500,
      warehouseStock: 11,
    });

    // Ativa lease de reconciliação no ERP para falhar apenas a criação com saldo inicial de SKU-IND-2
    await connection.db.update(erpDestinations).set({
      reconcileLeaseToken: Bun.randomUUIDv7(),
      reconcileLeaseUntil: new Date(Date.now() + 60_000),
    }).where(eq(erpDestinations.id, erpId));

    const indRun1Res = await browserRequest(session, 'POST', '/api/v1/catalog-import/jobs', {
      idempotencyKey: `ind-apply-err-${Bun.randomUUIDv7()}`,
      sourceKind: 'ERP',
      sourceId: erpId,
      mode: 'ALL',
      applyInitialStock: true,
    });
    expect(indRun1Res.status).toBe(200);
    const indRun1 = await indRun1Res.json() as typeof run1 & { skippedCount: number };
    expect(indRun1.status).toBe('COMPLETED_WITH_ERRORS');
    expect(indRun1.errorCode).toBe('PARTIAL_ITEM_FAILURES');
    expect(indRun1.resumable).toBe(true);
    expect(indRun1.skippedCount).toBe(1);
    expect(indRun1.failedCount).toBe(1);

    // Libera lease e retoma o job -> apenas SKU-IND-2 é reprocessado e criado com estoque 11
    await connection.db.update(erpDestinations).set({
      reconcileLeaseToken: null,
      reconcileLeaseUntil: null,
    }).where(eq(erpDestinations.id, erpId));

    const indResumeRes = await browserRequest(session, 'POST', `/api/v1/catalog-import/jobs/${indRun1.id}/resume`, {});
    expect(indResumeRes.status).toBe(200);
    const indResume = await indResumeRes.json() as typeof indRun1;
    expect(indResume.status).toBe('COMPLETED');
    expect(indResume.resumable).toBe(false);
    expect(indResume.createdCount).toBe(1);
    expect(indResume.skippedCount).toBe(1);
    expect(indResume.failedCount).toBe(0);

    const [ind1] = await connection.db.select().from(products).where(and(
      eq(products.workspaceId, session.workspaceId),
      eq(products.sku, 'SKU-IND-1'),
    ));
    const [ind2] = await connection.db.select().from(products).where(and(
      eq(products.workspaceId, session.workspaceId),
      eq(products.sku, 'SKU-IND-2'),
    ));
    expect(ind1!.currentStock).toBe(2);
    expect(ind2!.currentStock).toBe(11);
  });
});
