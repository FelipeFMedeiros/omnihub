import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  canonicalOrders,
  connections,
  createDatabase,
  erpDestinations,
  inventoryLedger,
  pipelineJobs,
  products,
  spokeMappings,
  users,
  workspaceCatalogSettings,
  workspacePreferenceEvents,
  workspaces,
} from '@omnihub/database';
import { requireTestDatabaseUrl } from '@omnihub/database/testing';
import { eq, inArray, sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app';
import type { ErpTargetBinding } from '../src/config/runtime';
import { loadSecurityEnv } from '../src/config/security';
import { ConnectionRuntime } from '../src/services/connection-runtime';
import { ConnectionsService } from '../src/services/connections.service';
import { OrderIngestionService } from '../src/services/order-ingestion.service';
import { testDatabaseUrl } from './helpers';

const origin = 'http://localhost:5173';
const security = loadSecurityEnv({
  NODE_ENV: 'development',
  PUBLIC_HUB_URL: 'http://localhost:3000',
  CORS_ORIGINS: origin,
  JWT_SECRET: 'task019-jwt-secret-min-32-chars-isolated-test',
  CLOUDFLARE_TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA',
});
const adminToken = 'task019-operator-admin-token-min-32-chars!!';

interface BrowserSession {
  readonly cookie: string;
  readonly csrfToken: string;
  readonly userId: string;
  readonly workspaceId: string;
}

describe.skipIf(!testDatabaseUrl)('TASK-019 — Catálogo canônico, referência principal e política de estoque', () => {
  let connection: ReturnType<typeof createDatabase>;
  const createdUserIds: string[] = [];
  const createdWorkspaceIds: string[] = [];
  const targets: ErpTargetBinding[] = [];
  let app: ReturnType<typeof createApp>;
  let runtime: ConnectionRuntime;

  const siteverifyFetch = async (_url: string, init: RequestInit) => {
    const params = init.body instanceof URLSearchParams ? init.body : new URLSearchParams(String(init.body ?? ''));
    const token = params.get('response') ?? '';
    if (!token || token === 'INVALID_TOKEN') {
      return Response.json({ success: false, 'error-codes': ['invalid-input-response'] });
    }
    return Response.json({
      success: true,
      hostname: 'example.com',
      challenge_ts: new Date().toISOString(),
    });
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
    const setCookie = response.headers.get('set-cookie') ?? '';
    const cookie = setCookie.split(';')[0]!;
    const payload = await response.json() as { user: { id: string }; workspace: { id: string }; csrfToken: string };
    createdUserIds.push(payload.user.id);
    createdWorkspaceIds.push(payload.workspace.id);
    return { cookie, csrfToken: payload.csrfToken, userId: payload.user.id, workspaceId: payload.workspace.id };
  }

  function browserRequest(
    session: BrowserSession,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
    overrides?: { origin?: string | null; csrf?: string | null; turnstile?: string | null },
  ) {
    const headers: Record<string, string> = { Cookie: session.cookie };
    if (method !== 'GET') {
      const originHeader = overrides && 'origin' in overrides ? overrides.origin : origin;
      if (originHeader !== null && originHeader !== undefined) headers.Origin = originHeader;
      const csrfHeader = overrides && 'csrf' in overrides ? overrides.csrf : session.csrfToken;
      if (csrfHeader !== null && csrfHeader !== undefined) headers['X-CSRF-Token'] = csrfHeader;
      const turnstileHeader = overrides && 'turnstile' in overrides ? overrides.turnstile : `domain_mutation:${session.csrfToken}`;
      if (turnstileHeader !== null && turnstileHeader !== undefined) headers['X-Turnstile-Token'] = turnstileHeader;
    }
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return app.handle(new Request(`http://localhost:3000${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }));
  }

  beforeAll(async () => {
    connection = createDatabase(requireTestDatabaseUrl(testDatabaseUrl!, process.env.DATABASE_URL), 20);
    await migrate(connection.db, { migrationsFolder: fileURLToPath(new URL('../../../packages/database/drizzle', import.meta.url)) });
    runtime = new ConnectionRuntime(connection.db, new ConnectionsService(connection.db), [], targets);
    app = createApp({
      db: connection.db,
      corsOrigins: [origin],
      security,
      siteverifyFetch,
      runtime: {
        adminToken,
        webhookSecret: '',
        erpUrl: '',
        mockAdminToken: '',
        erpTargets: targets,
        pipelines: runtime.pipelines,
        connectionRuntime: runtime,
      },
    });
  });

  afterAll(async () => {
    if (connection) {
      if (createdWorkspaceIds.length > 0) {
        await connection.db.delete(pipelineJobs).where(inArray(pipelineJobs.workspaceId, createdWorkspaceIds));
        await connection.db.delete(inventoryLedger).where(inArray(inventoryLedger.workspaceId, createdWorkspaceIds));
        await connection.db.delete(canonicalOrders).where(inArray(canonicalOrders.workspaceId, createdWorkspaceIds));
        await connection.db.delete(spokeMappings).where(inArray(spokeMappings.workspaceId, createdWorkspaceIds));
        await connection.db.delete(products).where(inArray(products.workspaceId, createdWorkspaceIds));
        await connection.db.delete(workspaceCatalogSettings).where(inArray(workspaceCatalogSettings.workspaceId, createdWorkspaceIds));
        await connection.db.delete(workspacePreferenceEvents).where(inArray(workspacePreferenceEvents.workspaceId, createdWorkspaceIds));
        await connection.db.delete(connections).where(inArray(connections.workspaceId, createdWorkspaceIds));
        await connection.db.delete(erpDestinations).where(inArray(erpDestinations.workspaceId, createdWorkspaceIds));
        await connection.db.delete(workspaces).where(inArray(workspaces.id, createdWorkspaceIds));
      }
      if (createdUserIds.length > 0) {
        await connection.db.delete(users).where(inArray(users.id, createdUserIds));
      }
      await connection.client.end();
    }
  });

  test('usuário novo cadastra produto sem seed/SQL, valida campos/SKU duplicado, isola dois negócios com mesmo SKU e audita linha de base', async () => {
    const bizA = await registerBrowser('task019-a');
    const bizB = await registerBrowser('task019-b');

    // Conta nova inicia com estoque vazio
    const initialList = await browserRequest(bizA, 'GET', '/api/v1/inventory');
    expect(initialList.status).toBe(200);
    expect((await initialList.json() as { data: unknown[] }).data).toEqual([]);

    // Cadastra produto ativo com linha de base auditada
    const createdRes = await browserRequest(bizA, 'POST', '/api/v1/inventory', {
      sku: 'SKU-SHARED-01',
      title: 'Camiseta Algodão Azul M',
      basePriceCents: 12990,
      initialStock: 10,
      safetyStock: 2,
      status: 'ACTIVE',
      description: 'Malha 100% algodão',
      imageUrl: 'https://cdn.example.invalid/camiseta.jpg',
      variantGroup: 'Camiseta Algodão',
      variantLabel: 'Azul · M',
    });
    expect(createdRes.status).toBe(201);
    const created = await createdRes.json() as {
      id: string; sku: string; status: string; basePriceCents: number;
      currentStock: number; reservedStock: number; safetyStock: number; availableStock: number;
      revision: number; provenance: { source: string; sourceId: string | null };
    };
    expect(created).toMatchObject({
      sku: 'SKU-SHARED-01',
      status: 'ACTIVE',
      basePriceCents: 12990,
      currentStock: 10,
      reservedStock: 0,
      safetyStock: 2,
      availableStock: 8,
      revision: 1,
      provenance: { source: 'HUB_MANUAL', sourceId: null },
    });

    // Verifica linha de base auditada no ledger
    const ledgerRes = await browserRequest(bizA, 'GET', '/api/v1/inventory/SKU-SHARED-01/ledger');
    expect(ledgerRes.status).toBe(200);
    const ledger = await ledgerRes.json() as { data: { reason: string; delta: number; availableAfter: number; note: string }[] };
    expect(ledger.data).toHaveLength(1);
    expect(ledger.data[0]).toMatchObject({ reason: 'INITIAL_BASELINE', delta: 10, availableAfter: 10 });

    // SKU duplicado no mesmo negócio é recusado
    const dupRes = await browserRequest(bizA, 'POST', '/api/v1/inventory', {
      sku: 'SKU-SHARED-01',
      title: 'Duplicado',
      basePriceCents: 1000,
    });
    expect(dupRes.status).toBe(409);
    expect(await dupRes.json()).toMatchObject({ error: { code: 'DUPLICATE_CANONICAL_SKU' } });

    // Outro negócio PODE cadastrar o mesmo SKU com total isolamento
    const bizBRes = await browserRequest(bizB, 'POST', '/api/v1/inventory', {
      sku: 'SKU-SHARED-01',
      title: 'Produto do Negócio B',
      basePriceCents: 5500,
      initialStock: 3,
      status: 'DRAFT',
    });
    expect(bizBRes.status).toBe(201);
    const bizBProd = await bizBRes.json() as { id: string; status: string; availableStock: number };
    expect(bizBProd.status).toBe('DRAFT');
    expect(bizBProd.availableStock).toBe(3);

    // Negócio A não acessa nem altera produto do Negócio B
    const crossGet = await browserRequest(bizA, 'GET', `/api/v1/inventory/items/${bizBProd.id}`);
    expect(crossGet.status).toBe(404);
    const crossPatch = await browserRequest(bizA, 'PATCH', `/api/v1/inventory/items/${bizBProd.id}`, {
      expectedRevision: 1,
      title: 'Invasão',
    });
    expect(crossPatch.status).toBe(404);

    // Validações de entrada: preço fracionário, negativo, SKU com espaço, URL perigosa
    for (const badBody of [
      { sku: 'BAD SKU', title: 'Teste', basePriceCents: 100 },
      { sku: 'SKU-NEG', title: 'Teste', basePriceCents: -1 },
      { sku: 'SKU-DEC', title: 'Teste', basePriceCents: 10.5 },
      { sku: 'SKU-XSS', title: 'Teste', basePriceCents: 100, imageUrl: 'javascript:alert(1)' },
      { sku: 'SKU-EMPTY', title: '   ', basePriceCents: 100 },
    ]) {
      const res = await browserRequest(bizA, 'POST', '/api/v1/inventory', badBody);
      expect(res.status).toBe(422);
    }

    // Busca e filtro por situação funcionam sem cruzar negócios
    const searchRes = await browserRequest(bizA, 'GET', '/api/v1/inventory?q=Algod%C3%A3o&status=ACTIVE');
    expect(searchRes.status).toBe(200);
    const searchData = (await searchRes.json() as { data: { id: string }[] }).data;
    expect(searchData.map(p => p.id)).toEqual([created.id]);

    const bySkuRes = await browserRequest(bizA, 'GET', '/api/v1/inventory/by-sku/SKU-SHARED-01');
    expect(bySkuRes.status).toBe(200);
    expect((await bySkuRes.json() as { id: string }).id).toBe(created.id);
  });

  test('concorrência otimista por revisão impede sobrescrita silenciosa e PATCH bloqueia edição direta de físico/reservado', async () => {
    const biz = await registerBrowser('task019-rev');
    const created = await (await browserRequest(biz, 'POST', '/api/v1/inventory', {
      sku: 'SKU-REV-01', title: 'Versão 1', basePriceCents: 2000, initialStock: 5, safetyStock: 1,
    })).json() as { id: string; revision: number };

    // PATCH não aceita currentStock ou reservedStock
    const badPatch = await browserRequest(biz, 'PATCH', `/api/v1/inventory/items/${created.id}`, {
      expectedRevision: 1,
      currentStock: 999,
    });
    expect(badPatch.status).toBe(422);

    // Duas edições concorrentes com a mesma revisão: exatamente 1 vence e 1 recebe 409
    const [r1, r2] = await Promise.all([
      browserRequest(biz, 'PATCH', `/api/v1/inventory/items/${created.id}`, { expectedRevision: 1, title: 'Versão A' }),
      browserRequest(biz, 'PATCH', `/api/v1/inventory/items/${created.id}`, { expectedRevision: 1, title: 'Versão B' }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);
    const conflict = r1.status === 409 ? r1 : r2;
    expect(await conflict.json()).toMatchObject({ error: { code: 'CATALOG_REVISION_CONFLICT' } });

    const latest = await (await browserRequest(biz, 'GET', `/api/v1/inventory/items/${created.id}`)).json() as { revision: number };
    expect(latest.revision).toBe(2);
  });

  test('movimentação manual auditada, idempotência, proteção de reserva, arquivamento sem exclusão em cascata e controle de sync', async () => {
    const biz = await registerBrowser('task019-arch');

    // Cria loja local para testar vínculos
    const shopRes = await browserRequest(biz, 'POST', '/api/v1/connections', {
      name: 'Loja Teste 19', platform: 'MERCADO_LIVRE', transportMode: 'LOCAL_FIXTURE',
    });
    expect(shopRes.status).toBe(201);
    const shop = await shopRes.json() as { id: string };

    // Cria produto rascunho: não permite criar vínculo com syncEnabled='Y'
    const draft = await (await browserRequest(biz, 'POST', '/api/v1/inventory', {
      sku: 'SKU-DRAFT-01', title: 'Rascunho', basePriceCents: 1500, initialStock: 5, safetyStock: 0, status: 'DRAFT',
    })).json() as { id: string; revision: number };

    const draftSyncForbidden = await browserRequest(biz, 'POST', '/api/v1/dashboard/mappings', {
      connectionId: shop.id, productId: draft.id, marketplace: 'MERCADO_LIVRE', externalItemId: 'MLB1234567890', syncEnabled: 'Y',
    });
    expect(draftSyncForbidden.status).toBe(409);
    expect(await draftSyncForbidden.json()).toMatchObject({ error: { code: 'DRAFT_PRODUCT_SYNC_FORBIDDEN' } });

    // Rascunho pode ser vinculado com syncEnabled='N'
    const mapRes = await browserRequest(biz, 'POST', '/api/v1/dashboard/mappings', {
      connectionId: shop.id, productId: draft.id, marketplace: 'MERCADO_LIVRE', externalItemId: 'MLB1234567890', syncEnabled: 'N',
    });
    expect(mapRes.status).toBe(201);
    const mapping = await mapRes.json() as { id: string };

    // Tentar ativar sync enquanto rascunho falha
    const enableWhileDraft = await browserRequest(biz, 'PATCH', `/api/v1/dashboard/mappings/${mapping.id}/sync`, { syncEnabled: 'Y' });
    expect(enableWhileDraft.status).toBe(409);

    // Ativa o produto e habilita sincronização
    const active = await (await browserRequest(biz, 'PATCH', `/api/v1/inventory/items/${draft.id}`, {
      expectedRevision: draft.revision, status: 'ACTIVE',
    })).json() as { id: string; revision: number };
    const enableSync = await browserRequest(biz, 'PATCH', `/api/v1/dashboard/mappings/${mapping.id}/sync`, { syncEnabled: 'Y' });
    expect(enableSync.status).toBe(200);

    // Ajuste físico manual auditado com idempotência por movementId
    const movementId = Bun.randomUUIDv7();
    const adj1 = await browserRequest(biz, 'POST', `/api/v1/inventory/items/${active.id}/stock-adjustments`, {
      movementId, delta: 3, expectedRevision: active.revision, note: 'Entrada manual conferida',
    });
    expect(adj1.status).toBe(201);
    const adj1Body = await adj1.json() as { product: { currentStock: number; revision: number }; idempotent: boolean };
    expect(adj1Body.product.currentStock).toBe(8);
    expect(adj1Body.idempotent).toBe(false);

    // Replay idempotente do mesmo movementId não soma duas vezes
    const adjReplay = await browserRequest(biz, 'POST', `/api/v1/inventory/items/${active.id}/stock-adjustments`, {
      movementId, delta: 3, expectedRevision: active.revision, note: 'Entrada manual conferida',
    });
    expect(adjReplay.status).toBe(200);
    const adjReplayBody = await adjReplay.json() as { product: { currentStock: number }; idempotent: boolean };
    expect(adjReplayBody.product.currentStock).toBe(8);
    expect(adjReplayBody.idempotent).toBe(true);

    // Cria reserva real via OrderIngestionService (2 unidades)
    const orderId = Bun.randomUUIDv7();
    const orderService = new OrderIngestionService(connection.db, { workspaceId: biz.workspaceId, connectionId: null });
    await orderService.ingest({
      id: orderId,
      source: 'MANUAL',
      externalOrderId: `EXT-${orderId}`,
      createdAt: new Date(),
      status: 'PAID',
      totalAmountCents: 3000,
      customer: { externalCustomerId: 'c1', documentNumber: '12345678901', name: 'Cliente Teste', email: 'cliente@example.invalid' },
      shippingAddress: { street: 'Rua A', number: '1', neighborhood: 'Centro', city: 'Mossoró', state: 'RN', postalCode: '59600000' },
      items: [{ sku: 'SKU-DRAFT-01', externalItemId: 'manual-1', title: 'Rascunho', unitPriceCents: 1500, quantity: 2, currency: 'BRL' }],
    }, { test: true });

    // Não permite reduzir físico abaixo do reservado (8 - 7 = 1 < 2)
    const belowRes = await browserRequest(biz, 'POST', `/api/v1/inventory/items/${active.id}/stock-adjustments`, {
      movementId: Bun.randomUUIDv7(), delta: -7, expectedRevision: adj1Body.product.revision,
    });
    expect(belowRes.status).toBe(409);
    expect(await belowRes.json()).toMatchObject({ error: { code: 'PHYSICAL_STOCK_BELOW_RESERVED' } });

    // Arquivamento bloqueado enquanto houver reserva ativa
    const archiveWithRes = await browserRequest(biz, 'POST', `/api/v1/inventory/items/${active.id}/archive`, {
      expectedRevision: adj1Body.product.revision, disableActiveSyncs: true,
    });
    expect(archiveWithRes.status).toBe(409);
    expect(await archiveWithRes.json()).toMatchObject({ error: { code: 'PRODUCT_HAS_ACTIVE_RESERVATIONS' } });

    // Cancela pedido para liberar reserva (histórico permanece!)
    await orderService.cancel('MANUAL', `EXT-${orderId}`);

    // Sem disableActiveSyncs=true, arquivamento sinaliza pendência de canal
    const archivePendingSync = await browserRequest(biz, 'POST', `/api/v1/inventory/items/${active.id}/archive`, {
      expectedRevision: adj1Body.product.revision, disableActiveSyncs: false,
    });
    expect(archivePendingSync.status).toBe(409);
    expect(await archivePendingSync.json()).toMatchObject({ error: { code: 'PRODUCT_HAS_ACTIVE_CHANNEL_SYNCS' } });

    // Com disableActiveSyncs=true, arquiva desativando sync mas preservando pedido, ledger e vínculo
    const archiveOk = await browserRequest(biz, 'POST', `/api/v1/inventory/items/${active.id}/archive`, {
      expectedRevision: adj1Body.product.revision, disableActiveSyncs: true,
    });
    expect(archiveOk.status).toBe(200);
    const archivedBody = await archiveOk.json() as { product: { status: string; archivedAt: string; revision: number }; channelMappingsCount: number; disabledSyncCount: number };
    expect(archivedBody.product.status).toBe('ARCHIVED');
    expect(archivedBody.product.archivedAt).toBeTruthy();
    expect(archivedBody.channelMappingsCount).toBe(1);
    expect(archivedBody.disabledSyncCount).toBe(1);

    // Verifica preservação integral de pedido, ledger e vínculo
    const preservedOrders = await connection.db.select().from(canonicalOrders).where(eq(canonicalOrders.id, orderId));
    expect(preservedOrders).toHaveLength(1);
    const preservedLedger = await connection.db.select().from(inventoryLedger).where(eq(inventoryLedger.productId, active.id));
    expect(preservedLedger.length).toBeGreaterThanOrEqual(4); // INITIAL_BASELINE, MANUAL_ADJUST, SALE, CANCELLATION
    const preservedMappings = await connection.db.select().from(spokeMappings).where(eq(spokeMappings.id, mapping.id));
    expect(preservedMappings).toHaveLength(1);
    expect(preservedMappings[0]!.syncEnabled).toBe('N');

    // Não existe rota DELETE para exclusão em cascata
    const deleteRes = await browserRequest(biz, 'DELETE', `/api/v1/inventory/items/${active.id}`);
    expect(deleteRes.status).toBe(404);

    // Restaurar volta para DRAFT sem reativar sync automaticamente
    const restoreRes = await browserRequest(biz, 'POST', `/api/v1/inventory/items/${active.id}/restore`, {
      expectedRevision: archivedBody.product.revision,
    });
    expect(restoreRes.status).toBe(200);
    const restored = await restoreRes.json() as { status: string; activeSyncMappingsCount: number };
    expect(restored.status).toBe('DRAFT');
    expect(restored.activeSyncMappingsCount).toBe(0);
  });

  test('conexão principal única por negócio, auditoria, recusa de fonte alheia, aviso ao desativar e bloqueio de autoridade com pendências', async () => {
    const bizA = await registerBrowser('task019-pri-a');
    const bizB = await registerBrowser('task019-pri-b');

    // Cria duas lojas locais ativas em A e uma loja em B
    const shopA1 = await (await browserRequest(bizA, 'POST', '/api/v1/connections', {
      name: 'Loja Principal A1', platform: 'MERCADO_LIVRE', transportMode: 'LOCAL_FIXTURE',
    })).json() as { id: string };
    const shopA2 = await (await browserRequest(bizA, 'POST', '/api/v1/connections', {
      name: 'Loja Secundária A2', platform: 'MERCADO_LIVRE', transportMode: 'LOCAL_FIXTURE',
    })).json() as { id: string };
    const shopB1 = await (await browserRequest(bizB, 'POST', '/api/v1/connections', {
      name: 'Loja Alheia B1', platform: 'MERCADO_LIVRE', transportMode: 'LOCAL_FIXTURE',
    })).json() as { id: string };

    // Cria ERP ativo dedicado para A e outro para B
    const erpAId = Bun.randomUUIDv7();
    const erpA2Id = Bun.randomUUIDv7();
    const erpBId = Bun.randomUUIDv7();
    const portBase = 42000 + Math.floor(Math.random() * 15000);
    const erpA1Origin = `http://127.0.0.1:${portBase + 1}`;
    const erpA2Origin = `http://127.0.0.1:${portBase + 2}`;
    const erpB1Origin = `http://127.0.0.1:${portBase + 3}`;
    await connection.db.insert(erpDestinations).values([
      { id: erpAId, workspaceId: bizA.workspaceId, configKey: `ERP-A1-${erpAId.slice(0, 8)}`, endpointOrigin: erpA1Origin, state: 'ACTIVE' },
      { id: erpA2Id, workspaceId: bizA.workspaceId, configKey: `ERP-A2-${erpA2Id.slice(0, 8)}`, endpointOrigin: erpA2Origin, state: 'DISABLED' },
      { id: erpBId, workspaceId: bizB.workspaceId, configKey: `ERP-B1-${erpBId.slice(0, 8)}`, endpointOrigin: erpB1Origin, state: 'ACTIVE' },
    ]);
    targets.push(
      { workspaceId: bizA.workspaceId, erpDestinationId: erpAId, configKey: `ERP-A1-${erpAId.slice(0, 8)}`, url: erpA1Origin, adminToken: 'a'.repeat(32), webhookSecret: 's1'.repeat(16) },
      { workspaceId: bizA.workspaceId, erpDestinationId: erpA2Id, configKey: `ERP-A2-${erpA2Id.slice(0, 8)}`, url: erpA2Origin, adminToken: 'b'.repeat(32), webhookSecret: 's2'.repeat(16) },
    );

    // Cadastra produto em A para comprovar que trocar principal não sobrescreve nem altera catálogo
    const prodA = await (await browserRequest(bizA, 'POST', '/api/v1/inventory', {
      sku: 'SKU-KEEP-01', title: 'Título preservado', basePriceCents: 9900, initialStock: 7, safetyStock: 1,
    })).json() as { id: string; revision: number };

    // Recusa fonte pertencente a outro negócio (loja e ERP de B)
    const foreignShopRes = await browserRequest(bizA, 'PATCH', '/api/v1/workspace/catalog-settings/primary', {
      expectedRevision: 1, primary: { kind: 'CONNECTION', id: shopB1.id },
    });
    expect(foreignShopRes.status).toBe(404);
    const foreignErpRes = await browserRequest(bizA, 'PATCH', '/api/v1/workspace/catalog-settings/primary', {
      expectedRevision: 1, primary: { kind: 'ERP', id: erpBId },
    });
    expect(foreignErpRes.status).toBe(404);

    // Define shopA1 como principal
    const setShopRes = await browserRequest(bizA, 'PATCH', '/api/v1/workspace/catalog-settings/primary', {
      expectedRevision: 1, primary: { kind: 'CONNECTION', id: shopA1.id }, reason: 'Loja principal escolhida',
    });
    expect(setShopRes.status).toBe(200);
    const s1 = await setShopRes.json() as {
      primarySource: { kind: string; id: string; name: string } | null;
      primarySelectionPending: boolean;
      stockAuthority: string;
      revision: number;
      recentAudit: { eventType: string }[];
    };
    expect(s1.primarySource).toMatchObject({ kind: 'CONNECTION', id: shopA1.id, name: 'Loja Principal A1' });
    expect(s1.primarySelectionPending).toBe(false);
    expect(s1.stockAuthority).toBe('HUB');
    expect(s1.revision).toBe(2);
    expect(s1.recentAudit[0]?.eventType).toBe('PRIMARY_SET');

    // Desabilitar shopA1 limpa a principal e sinaliza pendência SEM selecionar shopA2 silenciosamente
    const disableRes = await browserRequest(bizA, 'POST', `/api/v1/connections/${shopA1.id}/disable`);
    expect(disableRes.status).toBe(200);

    const afterDisable = await (await browserRequest(bizA, 'GET', '/api/v1/workspace/catalog-settings')).json() as {
      primarySource: unknown; primarySelectionPending: boolean; primaryPendingReason: string | null;
      revision: number; recentAudit: { eventType: string }[];
    };
    expect(afterDisable.primarySource).toBeNull();
    expect(afterDisable.primarySelectionPending).toBe(true);
    expect(afterDisable.primaryPendingReason).toBe('PRIMARY_CONNECTION_DISABLED');
    expect(afterDisable.recentAudit[0]?.eventType).toBe('PRIMARY_INVALIDATED');

    // Pode escolher ERP ativo como principal sem alterar stockAuthority
    const setErpPrimary = await browserRequest(bizA, 'PATCH', '/api/v1/workspace/catalog-settings/primary', {
      expectedRevision: afterDisable.revision, primary: { kind: 'ERP', id: erpAId },
    });
    expect(setErpPrimary.status).toBe(200);
    const sErp = await setErpPrimary.json() as { primarySource: { kind: string; id: string }; primarySelectionPending: boolean; stockAuthority: string; revision: number };
    expect(sErp.primarySource).toMatchObject({ kind: 'ERP', id: erpAId });
    expect(sErp.primarySelectionPending).toBe(false);
    expect(sErp.stockAuthority).toBe('HUB');

    // Produto existente permanece intacto após trocas de principal
    const prodAfter = await (await browserRequest(bizA, 'GET', `/api/v1/inventory/items/${prodA.id}`)).json() as { title: string; currentStock: number; revision: number };
    expect(prodAfter).toMatchObject({ title: 'Título preservado', currentStock: 7, revision: prodA.revision });

    // Reserva ativa bloqueia mudança de stockAuthority (HUB -> ERP)
    const orderId = Bun.randomUUIDv7();
    const orderService = new OrderIngestionService(connection.db, { workspaceId: bizA.workspaceId, connectionId: null });
    await orderService.ingest({
      id: orderId, source: 'MANUAL', externalOrderId: `AUTH-${orderId}`, createdAt: new Date(), status: 'PAID',
      totalAmountCents: 9900,
      customer: { externalCustomerId: 'c2', documentNumber: '12345678901', name: 'Cliente', email: 'c@example.invalid' },
      shippingAddress: { street: 'Rua B', number: '2', neighborhood: 'Centro', city: 'Mossoró', state: 'RN', postalCode: '59600000' },
      items: [{ sku: 'SKU-KEEP-01', externalItemId: 'm-1', title: 'Título preservado', unitPriceCents: 9900, quantity: 1, currency: 'BRL' }],
    }, { test: true });

    const blockedSettings = await (await browserRequest(bizA, 'GET', '/api/v1/workspace/catalog-settings')).json() as {
      authorityChangeBlocked: boolean; authorityBlockReasons: string[];
    };
    expect(blockedSettings.authorityChangeBlocked).toBe(true);
    expect(blockedSettings.authorityBlockReasons).toContain('ACTIVE_RESERVATIONS');
    expect(blockedSettings.authorityBlockReasons).toContain('OPEN_ORDERS');

    const blockedSwitch = await browserRequest(bizA, 'PATCH', '/api/v1/workspace/catalog-settings/stock-authority', {
      expectedRevision: sErp.revision, stockAuthority: 'ERP',
    });
    expect(blockedSwitch.status).toBe(409);
    expect(await blockedSwitch.json()).toMatchObject({ error: { code: 'STOCK_AUTHORITY_CHANGE_BLOCKED' } });

    // Cancela reserva: estado quiescente permite alterar autoridade para ERP
    await orderService.cancel('MANUAL', `AUTH-${orderId}`);

    const switchOk = await browserRequest(bizA, 'PATCH', '/api/v1/workspace/catalog-settings/stock-authority', {
      expectedRevision: sErp.revision, stockAuthority: 'ERP', reason: 'ERP assume controle físico',
    });
    expect(switchOk.status).toBe(200);
    const sAfterAuth = await switchOk.json() as { stockAuthority: string; revision: number; recentAudit: { eventType: string }[] };
    expect(sAfterAuth.stockAuthority).toBe('ERP');
    expect(sAfterAuth.recentAudit[0]?.eventType).toBe('STOCK_AUTHORITY_CHANGED');

    // Com stockAuthority='ERP', ajuste manual de físico no Hub é recusado
    const manualBlocked = await browserRequest(bizA, 'POST', `/api/v1/inventory/items/${prodA.id}/stock-adjustments`, {
      movementId: Bun.randomUUIDv7(), delta: 1, expectedRevision: prodA.revision,
    });
    expect(manualBlocked.status).toBe(409);
    expect(await manualBlocked.json()).toMatchObject({ error: { code: 'STOCK_AUTHORITY_ERP_MANAGED' } });

    // Trocar ERP ativo invalida a referência principal que apontava para erpAId sem selecionar erpA2Id silenciosamente
    const selectOtherErp = await browserRequest(bizA, 'POST', '/api/v1/erp-destinations/select', { destinationId: erpA2Id });
    expect(selectOtherErp.status).toBe(200);
    const afterErpSwitch = await (await browserRequest(bizA, 'GET', '/api/v1/workspace/catalog-settings')).json() as {
      primarySource: unknown; primarySelectionPending: boolean; primaryPendingReason: string | null;
    };
    expect(afterErpSwitch.primarySource).toBeNull();
    expect(afterErpSwitch.primarySelectionPending).toBe(true);
    expect(afterErpSwitch.primaryPendingReason).toBe('PRIMARY_ERP_DISABLED');

    // shopA2 ainda está ativa mas não foi escolhida automaticamente
    expect(shopA2.id).toBeTruthy();
  });

  test('segurança: CSRF, Origin, Turnstile e sessão obrigatória nas novas mutações e preferências', async () => {
    const biz = await registerBrowser('task019-sec');

    // Bearer do operador é recusado em /api/v1/workspace/*
    const operatorOnWorkspace = await app.handle(new Request('http://localhost:3000/api/v1/workspace/catalog-settings', {
      headers: { Authorization: `Bearer ${adminToken}`, 'X-Workspace-Id': biz.workspaceId },
    }));
    expect(operatorOnWorkspace.status).toBe(401);

    // Sem Origin -> 403 ORIGIN_NOT_ALLOWED
    const noOrigin = await browserRequest(biz, 'POST', '/api/v1/inventory', {
      sku: 'SKU-SEC-1', title: 'Teste', basePriceCents: 100,
    }, { origin: null });
    expect(noOrigin.status).toBe(403);
    expect(await noOrigin.json()).toMatchObject({ error: { code: 'ORIGIN_NOT_ALLOWED' } });

    // CSRF inválido -> 403 CSRF_INVALID
    const badCsrf = await browserRequest(biz, 'POST', '/api/v1/inventory', {
      sku: 'SKU-SEC-1', title: 'Teste', basePriceCents: 100,
    }, { csrf: 'wrong-csrf' });
    expect(badCsrf.status).toBe(403);
    expect(await badCsrf.json()).toMatchObject({ error: { code: 'CSRF_INVALID' } });

    // Turnstile inválido -> 403 TURNSTILE_CHALLENGE_FAILED
    const badTurnstile = await browserRequest(biz, 'PATCH', '/api/v1/workspace/catalog-settings/primary', {
      expectedRevision: 1, primary: null,
    }, { turnstile: 'INVALID_TOKEN' });
    expect(badTurnstile.status).toBe(403);
    expect(await badTurnstile.json()).toMatchObject({ error: { code: 'TURNSTILE_CHALLENGE_FAILED' } });
  });

  test('concorrência determinística e paralela: vínculos e sync serializam com arquivamento, rascunho e desativação da conexão', async () => {
    const biz = await registerBrowser('task019-race');

    const shop1 = await (await browserRequest(biz, 'POST', '/api/v1/connections', {
      name: 'Loja Corrida 1', platform: 'MERCADO_LIVRE', transportMode: 'LOCAL_FIXTURE',
    })).json() as { id: string };

    // Helper: segura lock FOR UPDATE em uma transação real do PostgreSQL até a barreira ser liberada.
    async function holdTransaction(work: (tx: Parameters<Parameters<typeof connection.db.transaction>[0]>[0]) => Promise<void>) {
      let lockedResolve!: () => void;
      let releaseResolve!: () => void;
      const locked = new Promise<void>(resolve => { lockedResolve = resolve; });
      const release = new Promise<void>(resolve => { releaseResolve = resolve; });
      const done = connection.db.transaction(async tx => {
        await work(tx);
        lockedResolve();
        await release;
      });
      await locked;
      return { release: () => { releaseResolve(); return done; } };
    }

    // 1) Barreira determinística P1: PATCH sync=Y bloqueia enquanto arquivamento detém lock no produto e falha com 409 após commit.
    const p1 = await (await browserRequest(biz, 'POST', '/api/v1/inventory', {
      sku: 'SKU-RACE-SYNC-ARCH', title: 'Corrida Sync x Arquivar', basePriceCents: 1000, initialStock: 5, safetyStock: 0, status: 'ACTIVE',
    })).json() as { id: string; revision: number };
    const m1Res = await browserRequest(biz, 'POST', '/api/v1/dashboard/mappings', {
      connectionId: shop1.id, productId: p1.id, marketplace: 'MERCADO_LIVRE', externalItemId: 'MLB1234567890', externalVariantId: '1001', syncEnabled: 'N',
    });
    expect(m1Res.status).toBe(201);
    const m1 = await m1Res.json() as { id: string };

    const archTx = await holdTransaction(async tx => {
      await tx.select().from(products).where(eq(products.id, p1.id)).for('update');
      await tx.update(products).set({ status: 'ARCHIVED', archivedAt: sql`now()`, revision: sql`${products.revision} + 1` }).where(eq(products.id, p1.id));
    });
    let patchPromise: Promise<Response>;
    try {
      let patchSettled = false;
      patchPromise = browserRequest(biz, 'PATCH', `/api/v1/dashboard/mappings/${m1.id}/sync`, { syncEnabled: 'Y' })
        .then(res => { patchSettled = true; return res; });
      await Bun.sleep(150);
      // Confirma que PATCH está realmente bloqueado aguardando o lock no produto (não leu estado antigo sem lock).
      expect(patchSettled).toBe(false);
    } finally {
      await archTx.release();
    }
    const patchAfterArchive = await patchPromise!;
    expect(patchAfterArchive.status).toBe(409);
    expect(await patchAfterArchive.json()).toMatchObject({ error: { code: 'PRODUCT_NOT_ACTIVE_FOR_SYNC' } });
    const [m1After] = await connection.db.select().from(spokeMappings).where(eq(spokeMappings.id, m1.id));
    expect(m1After?.syncEnabled).toBe('N');

    // 2) Barreira determinística: POST criação de vínculo bloqueia contra arquivamento e contra mudança ACTIVE -> DRAFT.
    const p2 = await (await browserRequest(biz, 'POST', '/api/v1/inventory', {
      sku: 'SKU-RACE-POST-ARCH', title: 'Corrida Create x Arquivar', basePriceCents: 1000, initialStock: 5, safetyStock: 0, status: 'ACTIVE',
    })).json() as { id: string };
    const archTx2 = await holdTransaction(async tx => {
      await tx.select().from(products).where(eq(products.id, p2.id)).for('update');
      await tx.update(products).set({ status: 'ARCHIVED', archivedAt: sql`now()`, revision: sql`${products.revision} + 1` }).where(eq(products.id, p2.id));
    });
    let postArchPromise: Promise<Response>;
    try {
      let postArchSettled = false;
      postArchPromise = browserRequest(biz, 'POST', '/api/v1/dashboard/mappings', {
        connectionId: shop1.id, productId: p2.id, marketplace: 'MERCADO_LIVRE', externalItemId: 'MLB1234567890', externalVariantId: '1002', syncEnabled: 'N',
      }).then(res => { postArchSettled = true; return res; });
      await Bun.sleep(150);
      expect(postArchSettled).toBe(false);
    } finally {
      await archTx2.release();
    }
    const postArchRes = await postArchPromise!;
    expect(postArchRes.status).toBe(409);
    expect(await postArchRes.json()).toMatchObject({ error: { code: 'PRODUCT_ARCHIVED' } });
    expect(await connection.db.select().from(spokeMappings).where(eq(spokeMappings.productId, p2.id))).toHaveLength(0);

    const p3 = await (await browserRequest(biz, 'POST', '/api/v1/inventory', {
      sku: 'SKU-RACE-POST-DRAFT', title: 'Corrida Create x Draft', basePriceCents: 1000, initialStock: 5, safetyStock: 0, status: 'ACTIVE',
    })).json() as { id: string };
    const draftTx = await holdTransaction(async tx => {
      await tx.select().from(products).where(eq(products.id, p3.id)).for('update');
      await tx.update(products).set({ status: 'DRAFT', revision: sql`${products.revision} + 1` }).where(eq(products.id, p3.id));
    });
    let postDraftPromise: Promise<Response>;
    try {
      let postDraftSettled = false;
      postDraftPromise = browserRequest(biz, 'POST', '/api/v1/dashboard/mappings', {
        connectionId: shop1.id, productId: p3.id, marketplace: 'MERCADO_LIVRE', externalItemId: 'MLB1234567890', externalVariantId: '1003', syncEnabled: 'Y',
      }).then(res => { postDraftSettled = true; return res; });
      await Bun.sleep(150);
      expect(postDraftSettled).toBe(false);
    } finally {
      await draftTx.release();
    }
    const postDraftRes = await postDraftPromise!;
    expect(postDraftRes.status).toBe(409);
    expect(await postDraftRes.json()).toMatchObject({ error: { code: 'DRAFT_PRODUCT_SYNC_FORBIDDEN' } });
    expect(await connection.db.select().from(spokeMappings).where(eq(spokeMappings.productId, p3.id))).toHaveLength(0);

    // 3) Barreira determinística: PATCH sync=Y bloqueia contra desativação da conexão e falha com 409 após commit.
    const shopConnRace = await (await browserRequest(biz, 'POST', '/api/v1/connections', {
      name: 'Loja Corrida Conexão', platform: 'MERCADO_LIVRE', transportMode: 'LOCAL_FIXTURE',
    })).json() as { id: string };
    const p4 = await (await browserRequest(biz, 'POST', '/api/v1/inventory', {
      sku: 'SKU-RACE-CONN', title: 'Corrida Conexão', basePriceCents: 1000, initialStock: 5, safetyStock: 0, status: 'ACTIVE',
    })).json() as { id: string };
    const m4Res = await browserRequest(biz, 'POST', '/api/v1/dashboard/mappings', {
      connectionId: shopConnRace.id, productId: p4.id, marketplace: 'MERCADO_LIVRE', externalItemId: 'MLB1234567890', externalVariantId: '1004', syncEnabled: 'N',
    });
    expect(m4Res.status).toBe(201);
    const m4 = await m4Res.json() as { id: string };

    const disableConnTx = await holdTransaction(async tx => {
      await tx.select().from(connections).where(eq(connections.id, shopConnRace.id)).for('update');
      await tx.update(connections).set({ state: 'DISABLED' }).where(eq(connections.id, shopConnRace.id));
    });
    let connPatchPromise: Promise<Response>;
    try {
      let connPatchSettled = false;
      connPatchPromise = browserRequest(biz, 'PATCH', `/api/v1/dashboard/mappings/${m4.id}/sync`, { syncEnabled: 'Y' })
        .then(res => { connPatchSettled = true; return res; });
      await Bun.sleep(150);
      expect(connPatchSettled).toBe(false);
    } finally {
      await disableConnTx.release();
    }
    const connPatchRes = await connPatchPromise!;
    expect(connPatchRes.status).toBe(409);
    expect(await connPatchRes.json()).toMatchObject({ error: { code: 'CONNECTION_NOT_ACTIVE_FOR_SYNC' } });
    const [m4After] = await connection.db.select().from(spokeMappings).where(eq(spokeMappings.id, m4.id));
    expect(m4After?.syncEnabled).toBe('N');

    // 4) Corrida paralela real HTTP (Promise.all): múltiplas rodadas garantindo invariantes sem deadlocks.
    for (let round = 0; round < 6; round++) {
      const prod = await (await browserRequest(biz, 'POST', '/api/v1/inventory', {
        sku: `SKU-PAR-ARCH-${round}`, title: `Paralelo Arquivar ${round}`, basePriceCents: 1000, initialStock: 5, safetyStock: 0, status: 'ACTIVE',
      })).json() as { id: string; revision: number };
      const mapRes = await browserRequest(biz, 'POST', '/api/v1/dashboard/mappings', {
        connectionId: shop1.id, productId: prod.id, marketplace: 'MERCADO_LIVRE', externalItemId: 'MLB1234567890', externalVariantId: String(2000 + round), syncEnabled: 'N',
      });
      expect(mapRes.status).toBe(201);
      const map = await mapRes.json() as { id: string };

      const disableActiveSyncs = round % 2 === 1;
      const [syncRes, archRes] = await Promise.all([
        browserRequest(biz, 'PATCH', `/api/v1/dashboard/mappings/${map.id}/sync`, { syncEnabled: 'Y' }),
        browserRequest(biz, 'POST', `/api/v1/inventory/items/${prod.id}/archive`, { expectedRevision: prod.revision, disableActiveSyncs }),
      ]);
      expect([200, 409]).toContain(syncRes.status);
      expect([200, 409]).toContain(archRes.status);

      const [dbProd] = await connection.db.select().from(products).where(eq(products.id, prod.id));
      const [dbMap] = await connection.db.select().from(spokeMappings).where(eq(spokeMappings.id, map.id));
      // Invariante absoluta: nunca existe produto ARCHIVED com syncEnabled = 'Y'.
      expect(dbProd!.status === 'ARCHIVED' && dbMap!.syncEnabled === 'Y').toBe(false);
      if (disableActiveSyncs) {
        expect(dbProd!.status).toBe('ARCHIVED');
        expect(dbMap!.syncEnabled).toBe('N');
      }
    }

    for (let round = 0; round < 4; round++) {
      const prod = await (await browserRequest(biz, 'POST', '/api/v1/inventory', {
        sku: `SKU-PAR-DRAFT-${round}`, title: `Paralelo Draft ${round}`, basePriceCents: 1000, initialStock: 5, safetyStock: 0, status: 'ACTIVE',
      })).json() as { id: string; revision: number };

      const [createRes, draftRes] = await Promise.all([
        browserRequest(biz, 'POST', '/api/v1/dashboard/mappings', {
          connectionId: shop1.id, productId: prod.id, marketplace: 'MERCADO_LIVRE', externalItemId: 'MLB1234567890', externalVariantId: String(3000 + round), syncEnabled: 'Y',
        }),
        browserRequest(biz, 'PATCH', `/api/v1/inventory/items/${prod.id}`, { expectedRevision: prod.revision, status: 'DRAFT' }),
      ]);
      expect([201, 409]).toContain(createRes.status);
      expect([200, 409]).toContain(draftRes.status);

      const [dbProd] = await connection.db.select().from(products).where(eq(products.id, prod.id));
      const dbMaps = await connection.db.select().from(spokeMappings).where(eq(spokeMappings.productId, prod.id));
      // Invariante absoluta: nunca existe produto DRAFT com vínculo syncEnabled = 'Y'.
      expect(dbProd!.status === 'DRAFT' && dbMaps.some(m => m.syncEnabled === 'Y')).toBe(false);
    }

    // Rejeita campos extras desconhecidos no PATCH de sync
    const extraFieldRes = await browserRequest(biz, 'PATCH', `/api/v1/dashboard/mappings/${m1.id}/sync`, { syncEnabled: 'N', extra: true });
    expect(extraFieldRes.status).toBe(422);
  });
});
