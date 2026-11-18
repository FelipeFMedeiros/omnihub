import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import {
  canonicalOrders,
  connectionCredentials,
  connections,
  createDatabase,
  erpAttempts,
  erpDestinations,
  erpDispatches,
  inventoryLedger,
  pipelineJobs,
  products,
  spokeMappings,
  users,
  workspaces,
} from '@omnihub/database';
import { requireTestDatabaseUrl } from '@omnihub/database/testing';
import {
  AdapterError,
  decodeLegacyErpOrder,
  emitCanonicalOrderToLegacyErp,
  hashLegacyErpOrder,
  MeliClient,
  MeliGateway,
  signInternalBody,
  type MeliTokens,
  type SpokeGateway,
} from '@omnihub/marketplace-adapters';
import enriched from '../../../packages/marketplace-adapters/tests/fixtures/meli-order-enriched.json';
import { createMockErp } from '../../mock-erp/src/app';
import { createApp } from '../src/app';
import type { ErpTargetBinding } from '../src/config/runtime';
import { HubError } from '../src/errors';
import { CompilerPipeline, jsonValue } from '../src/pipeline/compiler-pipeline';
import {
  applyBusinessProvisioning,
  DEFAULT_TASK018_SCENARIO,
  executeFencedErpReconciliation,
  inspectHubErpCoherence,
} from '../src/services/business-provisioning.service';
import { ConnectionCredentialStore } from '../src/services/connection-credentials';
import { ConnectionRuntime } from '../src/services/connection-runtime';
import { ConnectionsService } from '../src/services/connections.service';
import { CredentialCipher } from '../src/services/credential-cipher';
import { ErpDispatchService } from '../src/services/erp-dispatch.service';
import { InventoryService } from '../src/services/inventory.service';
import { executeMeliListingOperatorAction } from '../src/services/meli-listing-ops.service';
import { OrderIngestionService } from '../src/services/order-ingestion.service';
import { testDatabaseUrl } from './helpers';

const cipher = new CredentialCipher('v1', new Map([['v1', randomBytes(32)]]));
const migrationsDir = fileURLToPath(new URL('../../../packages/database/drizzle', import.meta.url));

describe.skipIf(!testDatabaseUrl)('TASK-018 — Regressões QA (BUG-1A, BUG-1B, FINDING-3 e Migration 0010)', () => {
  let conn: ReturnType<typeof createDatabase>;
  const createdUsers: string[] = [];
  const createdWorkspaces: string[] = [];

  beforeAll(async () => {
    conn = createDatabase(requireTestDatabaseUrl(testDatabaseUrl!, process.env.DATABASE_URL), 12);
    await migrate(conn.db, { migrationsFolder: migrationsDir });
  });

  afterEach(async () => {
    if (!conn || createdWorkspaces.length === 0) return;
    await conn.db.transaction(async (tx) => {
      await tx.delete(pipelineJobs).where(inArray(pipelineJobs.workspaceId, createdWorkspaces));
      await tx.delete(erpAttempts).where(inArray(erpAttempts.workspaceId, createdWorkspaces));
      await tx.delete(erpDispatches).where(inArray(erpDispatches.workspaceId, createdWorkspaces));
      await tx.delete(inventoryLedger).where(inArray(inventoryLedger.workspaceId, createdWorkspaces));
      await tx.delete(canonicalOrders).where(inArray(canonicalOrders.workspaceId, createdWorkspaces));
      await tx.delete(spokeMappings).where(inArray(spokeMappings.workspaceId, createdWorkspaces));
      await tx.delete(products).where(inArray(products.workspaceId, createdWorkspaces));
      await tx.delete(erpDestinations).where(inArray(erpDestinations.workspaceId, createdWorkspaces));
      await tx.delete(connections).where(inArray(connections.workspaceId, createdWorkspaces));
      await tx.delete(workspaces).where(inArray(workspaces.id, createdWorkspaces));
      if (createdUsers.length) await tx.delete(users).where(inArray(users.id, createdUsers));
    });
    createdWorkspaces.length = 0;
    createdUsers.length = 0;
  });

  afterAll(async () => {
    if (conn) await conn.client.end();
  });

  async function seedProvisionedBusiness(tag: string, sellerId: string) {
    const suffix = crypto.randomUUID().slice(0, 8);
    const [user] = await conn.db.insert(users).values({
      name: `Operador QA ${tag}`,
      email: `qa-fix-${tag}-${suffix}@example.invalid`,
      passwordHash: 'argon2id-test-hash-not-used-for-login',
    }).returning();
    createdUsers.push(user!.id);

    const [workspace] = await conn.db.insert(workspaces).values({
      ownerId: user!.id,
      kind: 'ACCOUNT',
      name: `Negócio QA ${tag} ${suffix}`,
    }).returning();
    createdWorkspaces.push(workspace!.id);

    const [connection] = await conn.db.insert(connections).values({
      workspaceId: workspace!.id,
      platform: 'MERCADO_LIVRE',
      transportMode: 'OFFICIAL_TEST_USER',
      state: 'ACTIVE',
      credentialState: 'CONNECTED',
      name: `Loja ${tag}`,
      externalAccountId: sellerId,
    }).returning();

    const tokens: MeliTokens = {
      accessToken: `access-${tag}-${suffix}`,
      refreshToken: `refresh-${tag}-${suffix}`,
      userId: sellerId,
      expiresAt: Date.now() + 3_600_000,
    };
    const envelope = cipher.seal(tokens, { workspaceId: workspace!.id, connectionId: connection!.id, appId: '777888999', purpose: 'tokens' });
    await conn.db.insert(connectionCredentials).values({
      connectionId: connection!.id,
      workspaceId: workspace!.id,
      appId: '777888999',
      envelope,
      phase: 'READY',
    });

    const erpDestinationId = crypto.randomUUID();
    const configKey = `MELI-QA-${tag.toUpperCase()}-${suffix}`;
    const endpointOrigin = `http://mock-erp-${tag}-${suffix}:3002`;
    const adminToken = `admin-token-${tag}-${suffix}-`.repeat(3);
    const webhookSecret = `hmac-secret-${tag}-${suffix}-`.repeat(3);

    const summary = await applyBusinessProvisioning(conn.db, {
      workspaceId: workspace!.id,
      verifiedOwnerId: user!.id,
      connectionId: connection!.id,
      expectedSellerId: sellerId,
      erpDestinationId,
      erpConfigKey: configKey,
      erpEndpointOrigin: endpointOrigin,
      allowedErpOrigins: endpointOrigin,
    });

    const erp = createMockErp({
      adminToken,
      webhookSecret,
      hubWebhookUrl: `http://localhost/api/webhooks/erp-stock/${erpDestinationId}`,
      warehouse: new Map([[summary.product.sku, summary.product.currentStock]]),
      chaos: { minMs: 0, maxMs: 0, failureRate: 0 },
      sleep: async () => {},
    });

    const target: ErpTargetBinding = {
      workspaceId: workspace!.id,
      erpDestinationId,
      configKey,
      url: endpointOrigin,
      adminToken,
      webhookSecret,
      transport: req => erp.handle(req),
    };

    return {
      userId: user!.id,
      workspaceId: workspace!.id,
      connectionId: connection!.id,
      sellerId,
      erpDestinationId,
      configKey,
      endpointOrigin,
      adminToken,
      webhookSecret,
      productId: summary.product.id!,
      sku: summary.product.sku,
      erp,
      target,
      workerContext: {
        workspaceId: workspace!.id,
        connectionId: connection!.id,
        source: 'MERCADO_LIVRE' as const,
        transportMode: 'OFFICIAL_TEST_USER' as const,
        erpDestinationId,
      },
    };
  }

  function makeCanonicalOrder(sku: string, quantity = 1, externalOrderId = String(2900000000000000 + Math.floor(Math.random() * 99999999))) {
    return {
      id: Bun.randomUUIDv7(),
      source: 'MERCADO_LIVRE' as const,
      externalOrderId,
      createdAt: new Date('2026-11-17T20:00:00.000Z'),
      status: 'PAID' as const,
      totalAmountCents: 1000 * quantity,
      customer: {
        externalCustomerId: '888000111',
        documentNumber: '12345678901',
        name: 'Comprador Teste QA',
        email: 'comprador.qa@example.invalid',
      },
      shippingAddress: {
        street: 'Avenida Paulista',
        number: '1000',
        neighborhood: 'Bela Vista',
        city: 'Sao Paulo',
        state: 'SP',
        postalCode: '01310100',
      },
      items: [{
        sku,
        externalItemId: 'MLB9988776655',
        title: DEFAULT_TASK018_SCENARIO.product.title,
        unitPriceCents: 1000,
        quantity,
        currency: 'BRL' as const,
      }],
    };
  }

  async function remoteReconcileOnMock(erp: ReturnType<typeof createMockErp>, adminToken: string, payload: unknown) {
    const res = await erp.handle(new Request('http://localhost/api/v1/erp/reconcile', {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }));
    const body = await res.json() as { error?: { code?: string; message?: string }; status?: string; warehouse?: Record<string, number> };
    if (!res.ok) {
      throw new HubError(res.status === 409 ? 409 : 503, body.error?.code ?? 'ERP_HTTP_ERROR', body.error?.message ?? 'Erro Mock ERP');
    }
    return body;
  }

  test('BUG-1A (Lado 1 da corrida): bloqueia reconcile (409 ERP_WORK_IN_PROGRESS) com reserva, job, despacho em curso/esgotado ou confirmação não finalizada, preservando orçamento de 3 tentativas e outros negócios', async () => {
    const prevAllowed = process.env.ERP_ALLOWED_ORIGINS;
    const bizA = await seedProvisionedBusiness('side1a', '920000101');
    const bizB = await seedProvisionedBusiness('side1b', '920000102');
    process.env.ERP_ALLOWED_ORIGINS = `${bizA.endpointOrigin},${bizB.endpointOrigin}`;

    try {
      // Caso 1: Job QUEUED em bizA (mesmo antes de reservar estoque) bloqueia reconcile de bizA, mas NÃO bloqueia bizB.
      const [queuedJob] = await conn.db.insert(pipelineJobs).values({
        workspaceId: bizA.workspaceId,
        connectionId: bizA.connectionId,
        erpDestinationId: bizA.erpDestinationId,
        source: 'MERCADO_LIVRE',
        transportMode: 'OFFICIAL_TEST_USER',
        externalOrderId: '2990001',
        fingerprint: 'fp-side1-queued',
        state: 'QUEUED',
      }).returning();

      let remoteCallsA = 0;
      await expect(executeFencedErpReconciliation(conn.db, bizA.workspaceId, bizA.erpDestinationId, async p => {
        remoteCallsA++;
        return remoteReconcileOnMock(bizA.erp, bizA.adminToken, p);
      })).rejects.toMatchObject({ status: 409, code: 'ERP_WORK_IN_PROGRESS' });
      expect(remoteCallsA).toBe(0);

      // Negócio B reconcilia normalmente sem interferência de bizA.
      const bizBRec = await executeFencedErpReconciliation(conn.db, bizB.workspaceId, bizB.erpDestinationId, p =>
        remoteReconcileOnMock(bizB.erp, bizB.adminToken, p));
      expect(bizBRec.result.status).toBe('RECONCILIADO');

      await conn.db.delete(pipelineJobs).where(eq(pipelineJobs.id, queuedJob!.id));

      // Caso 2 (Reprodução exata da probe2ReconcileInFlightBug do QA):
      // Pedido reservado (5/1/4), Mock ERP já confirmou HTTP (warehouse = 4, 1 recibo), mas Hub ainda está em PROCESSING / antes de finalize().
      const order1 = makeCanonicalOrder(bizA.sku, 1, '2990002');
      await new OrderIngestionService(conn.db, { workspaceId: bizA.workspaceId, connectionId: bizA.connectionId }).ingest(order1, { qa: 1 });
      const emitted1 = emitCanonicalOrderToLegacyErp(order1, `oh:${bizA.workspaceId}:${bizA.connectionId}:${order1.externalOrderId}`);
      await conn.db.insert(erpDispatches).values({
        workspaceId: bizA.workspaceId,
        erpDestinationId: bizA.erpDestinationId,
        externalIdempotencyKey: emitted1.codigo_pedido,
        orderId: order1.id,
        payload: jsonValue(emitted1),
        state: 'PROCESSING',
        attempts: 1,
        leaseUntil: new Date(Date.now() + 60_000),
      });

      // Mock ERP já processou a baixa em memória (warehouse 5 -> 4, recibo gravado).
      const erpConfirmRes = await bizA.erp.handle(new Request('http://localhost/api/legacy/orders', {
        method: 'POST',
        headers: { authorization: `Bearer ${bizA.adminToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(emitted1),
      }));
      expect(erpConfirmRes.status).toBe(200);
      const { protocoloErp } = await erpConfirmRes.json() as { protocoloErp: string };

      // Tentar reconciliar agora DEVE falhar com 409 ERP_WORK_IN_PROGRESS no Hub (e também com 409 ERP_RECONCILIATION_CONFLICT se batesse direto no Mock ERP omitindo recibo).
      await expect(executeFencedErpReconciliation(conn.db, bizA.workspaceId, bizA.erpDestinationId, async p => {
        remoteCallsA++;
        return remoteReconcileOnMock(bizA.erp, bizA.adminToken, p);
      })).rejects.toMatchObject({ status: 409, code: 'ERP_WORK_IN_PROGRESS' });
      expect(remoteCallsA).toBe(0);

      // Mesmo após persistir o protocolo CONFIRMED, enquanto canonical_orders.status === 'PAID' (antes de finalize), reconcile continua bloqueado!
      await conn.db.update(erpDispatches).set({ state: 'CONFIRMED', protocol: protocoloErp, confirmedAt: new Date(), leaseUntil: null })
        .where(eq(erpDispatches.orderId, order1.id));
      await expect(executeFencedErpReconciliation(conn.db, bizA.workspaceId, bizA.erpDestinationId, async p => {
        remoteCallsA++;
        return remoteReconcileOnMock(bizA.erp, bizA.adminToken, p);
      })).rejects.toMatchObject({ status: 409, code: 'ERP_WORK_IN_PROGRESS' });
      expect(remoteCallsA).toBe(0);

      // Agora finalize() roda: Hub vai a 4/0/4 e permanece 100% coerente com Mock ERP (4 + 1 recibo), SEM divergência permanente Hub=4/ERP=5!
      const dispatchSvc = new ErpDispatchService(conn.db, bizA.workerContext, {
        configKey: bizA.configKey,
        url: bizA.endpointOrigin,
        adminToken: bizA.adminToken,
        transport: req => bizA.erp.handle(req),
        sleep: async () => {},
        random: () => 0,
      });
      await dispatchSvc.finalize(order1.id);

      const invAfter = await (await bizA.erp.handle(new Request('http://localhost/api/v1/erp/inventory', {
        headers: { authorization: `Bearer ${bizA.adminToken}` },
      }))).json() as { warehouse: Record<string, number> };
      const ordersAfter = await (await bizA.erp.handle(new Request('http://localhost/api/v1/erp/orders', {
        headers: { authorization: `Bearer ${bizA.adminToken}` },
      }))).json() as { data: { codigoPedido: string; protocoloErp: string }[] };
      const coherenceAfterFinalize = await inspectHubErpCoherence(conn.db, bizA.workspaceId, bizA.erpDestinationId, invAfter.warehouse, ordersAfter.data);
      expect(coherenceAfterFinalize.coherent).toBe(true);
      expect(coherenceAfterFinalize.quiescent).toBe(true);
      expect(coherenceAfterFinalize.products[0]).toMatchObject({ hubPhysicalStock: 4, hubReservedStock: 0, erpWarehouseStock: 4, matches: true });

      // Caso 3: Despacho EXHAUSTED após 3 falhas 503 mantém reserva ativa (4/1/3) e orçamento persistente de 3 tentativas, bloqueando reconcile!
      await bizA.erp.handle(new Request('http://localhost/api/v1/erp/chaos-config', {
        method: 'POST',
        headers: { authorization: `Bearer ${bizA.adminToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ sequence: [503, 503, 503] }),
      }));
      const order2 = makeCanonicalOrder(bizA.sku, 1, '2990003');
      await new OrderIngestionService(conn.db, { workspaceId: bizA.workspaceId, connectionId: bizA.connectionId }).ingest(order2, { qa: 2 });
      const emitted2 = emitCanonicalOrderToLegacyErp(order2, `oh:${bizA.workspaceId}:${bizA.connectionId}:${order2.externalOrderId}`);
      await conn.db.insert(erpDispatches).values({
        workspaceId: bizA.workspaceId,
        erpDestinationId: bizA.erpDestinationId,
        externalIdempotencyKey: emitted2.codigo_pedido,
        orderId: order2.id,
        payload: jsonValue(emitted2),
      });
      await expect(dispatchSvc.dispatch(order2.id)).rejects.toMatchObject({ code: 'ERP_RETRIES_EXHAUSTED' });

      await expect(executeFencedErpReconciliation(conn.db, bizA.workspaceId, bizA.erpDestinationId, async p =>
        remoteReconcileOnMock(bizA.erp, bizA.adminToken, p))).rejects.toMatchObject({ status: 409, code: 'ERP_WORK_IN_PROGRESS' });

      const [prodAfterExhausted] = await conn.db.select().from(products).where(eq(products.id, bizA.productId));
      expect(prodAfterExhausted!.currentStock).toBe(4);
      expect(prodAfterExhausted!.reservedStock).toBe(1);
      const attemptsOrder2 = await conn.db.select().from(erpAttempts).where(eq(erpAttempts.orderId, order2.id));
      expect(attemptsOrder2).toHaveLength(3);
      await expect(dispatchSvc.dispatch(order2.id)).rejects.toMatchObject({ code: 'ERP_RETRIES_EXHAUSTED' });
      expect(await conn.db.select().from(erpAttempts).where(eq(erpAttempts.orderId, order2.id))).toHaveLength(3);

      const [destRow] = await conn.db.select().from(erpDestinations).where(eq(erpDestinations.id, bizA.erpDestinationId));
      expect(destRow!.reconcileLeaseToken).toBeNull();
      expect(destRow!.reconcileLeaseUntil).toBeNull();
    } finally {
      if (prevAllowed === undefined) delete process.env.ERP_ALLOWED_ORIGINS;
      else process.env.ERP_ALLOWED_ORIGINS = prevAllowed;
    }
  });

  test('BUG-1A (Lado 2 da corrida): após aquisição do snapshot/fence e antes do término do HTTP reconcile, novas reservas, webhooks, restocks e despachos falham fechado (409 ERP_WORK_IN_PROGRESS) sem segurar transação SQL aberta', async () => {
    const prevAllowed = process.env.ERP_ALLOWED_ORIGINS;
    const bizA = await seedProvisionedBusiness('side2a', '920000201');
    const bizB = await seedProvisionedBusiness('side2b', '920000202');
    const altDestId = crypto.randomUUID();
    const altOrigin = `http://mock-erp-alt-${altDestId.slice(0, 8)}:3002`;
    await conn.db.insert(erpDestinations).values({
      id: altDestId,
      workspaceId: bizA.workspaceId,
      configKey: 'MELI-QA-ALT',
      endpointOrigin: altOrigin,
      state: 'DISABLED',
    });
    process.env.ERP_ALLOWED_ORIGINS = `${bizA.endpointOrigin},${bizB.endpointOrigin},${altOrigin}`;

    try {
      let enteredRemote!: () => void;
      let releaseRemote!: () => void;
      const remoteEntered = new Promise<void>(resolve => { enteredRemote = resolve; });
      const remoteGate = new Promise<void>(resolve => { releaseRemote = resolve; });

      const gatewayA: SpokeGateway = {
        source: 'MERCADO_LIVRE',
        externalAccountId: bizA.sellerId,
        identifyNotification: () => ({ source: 'MERCADO_LIVRE', externalOrderId: '3990001' }),
        loadOrder: async () => { throw new Error('Should not load order while fenced'); },
        updateStock: async () => {},
        checkConnection: async () => ({ testUser: true }),
      };
      const dispatchA = new ErpDispatchService(conn.db, bizA.workerContext, {
        configKey: bizA.configKey,
        url: bizA.endpointOrigin,
        adminToken: bizA.adminToken,
        transport: req => bizA.erp.handle(req),
      });
      const pipelineA = new CompilerPipeline(conn.db, gatewayA, dispatchA, bizA.workerContext);
      const targets: ErpTargetBinding[] = [
        bizA.target,
        bizB.target,
        { workspaceId: bizA.workspaceId, erpDestinationId: altDestId, configKey: 'MELI-QA-ALT', url: altOrigin, adminToken: bizA.adminToken + 'x', webhookSecret: bizA.webhookSecret + 'x' },
      ];
      const connRuntime = new ConnectionRuntime(conn.db, new ConnectionsService(conn.db), [pipelineA], targets);
      const app = createApp({
        db: conn.db,
        runtime: {
          pipelines: [pipelineA],
          erpTargets: targets,
          connectionRuntime: connRuntime,
          adminToken: 'hub-operator-token-min-32-chars-qa-test',
          webhookSecret: bizA.webhookSecret,
          erpUrl: bizA.endpointOrigin,
          mockAdminToken: bizA.adminToken,
        },
      });

      const reconcilePromise = executeFencedErpReconciliation(conn.db, bizA.workspaceId, bizA.erpDestinationId, async (payload) => {
        enteredRemote();
        await remoteGate;
        return remoteReconcileOnMock(bizA.erp, bizA.adminToken, payload);
      });

      await remoteEntered;

      // Confirma que a Fase 1 JÁ comitou (sem transação SQL aberta esperando HTTP!) porque outra sessão vê o lease gravado imediatamente sem bloquear leituras.
      const [leasedDest] = await conn.db.select().from(erpDestinations).where(eq(erpDestinations.id, bizA.erpDestinationId));
      expect(leasedDest!.reconcileLeaseToken).not.toBeNull();
      expect(leasedDest!.reconcileLeaseUntil!.getTime()).toBeGreaterThan(Date.now());

      // Todas as tentativas de iniciar trabalho em bizA durante a janela HTTP falham fechado com 409 ERP_WORK_IN_PROGRESS:
      const candidateOrder = makeCanonicalOrder(bizA.sku, 1, '3990001');
      await expect(new OrderIngestionService(conn.db, { workspaceId: bizA.workspaceId, connectionId: bizA.connectionId }).ingest(candidateOrder, { race: true }))
        .rejects.toMatchObject({ status: 409, code: 'ERP_WORK_IN_PROGRESS' });

      await expect(new InventoryService(conn.db, { workspaceId: bizA.workspaceId }).reserveStock(bizA.productId, 1, Bun.randomUUIDv7()))
        .rejects.toMatchObject({ status: 409, code: 'ERP_WORK_IN_PROGRESS' });

      await expect(new InventoryService(conn.db, { workspaceId: bizA.workspaceId, erpDestinationId: bizA.erpDestinationId }).restock(bizA.productId, 2, crypto.randomUUID()))
        .rejects.toMatchObject({ status: 409, code: 'ERP_WORK_IN_PROGRESS' });

      const rawStockWebhook = JSON.stringify({ movementId: crypto.randomUUID(), sku: bizA.sku, quantity: 2 });
      const webhookStockRes = await app.handle(new Request(`http://localhost/api/webhooks/erp-stock/${bizA.erpDestinationId}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-erp-signature': signInternalBody(rawStockWebhook, bizA.webhookSecret) },
        body: rawStockWebhook,
      }));
      expect(webhookStockRes.status).toBe(409);
      expect((await webhookStockRes.json() as { error: { code: string } }).error.code).toBe('ERP_WORK_IN_PROGRESS');

      const webhookMeliRes = await app.handle(new Request('http://localhost/api/webhooks/meli', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ topic: 'orders_v2', resource: '/orders/3990001', user_id: Number(bizA.sellerId), application_id: 777888, sent: new Date().toISOString() }),
      }));
      expect(webhookMeliRes.status).toBe(409);
      expect((await webhookMeliRes.json() as { error: { code: string } }).error.code).toBe('ERP_WORK_IN_PROGRESS');

      await expect(pipelineA.runOnce()).rejects.toMatchObject({ status: 409, code: 'ERP_WORK_IN_PROGRESS' });
      await expect(dispatchA.dispatch(Bun.randomUUIDv7())).rejects.toMatchObject({ status: 409, code: 'ERP_WORK_IN_PROGRESS' });
      await expect(dispatchA.finalize(Bun.randomUUIDv7())).rejects.toMatchObject({ status: 409, code: 'ERP_WORK_IN_PROGRESS' });
      await expect(connRuntime.selectErp({ workspaceId: bizA.workspaceId }, altDestId)).rejects.toMatchObject({ status: 409, code: 'ERP_WORK_IN_PROGRESS' });

      // Nenhuma mutação vazou para SQL em bizA:
      expect(await conn.db.select().from(canonicalOrders).where(eq(canonicalOrders.workspaceId, bizA.workspaceId))).toHaveLength(0);
      expect(await conn.db.select().from(pipelineJobs).where(eq(pipelineJobs.workspaceId, bizA.workspaceId))).toHaveLength(0);
      const [prodADuring] = await conn.db.select().from(products).where(eq(products.id, bizA.productId));
      expect(prodADuring).toMatchObject({ currentStock: 5, reservedStock: 0 });

      // Enquanto bizA está com lease ativo, bizB ingere pedidos normalmente sem qualquer bloqueio:
      const orderB = makeCanonicalOrder(bizB.sku, 1, '3999002');
      const ingestB = await new OrderIngestionService(conn.db, { workspaceId: bizB.workspaceId, connectionId: bizB.connectionId }).ingest(orderB, { ok: true });
      expect(ingestB.status).toBe(201);

      // Libera o HTTP de reconciliação de bizA -> lease é limpo e novas operações em bizA voltam a funcionar imediatamente!
      releaseRemote();
      const finishedRec = await reconcilePromise;
      expect(finishedRec.result.status).toBe('RECONCILIADO');

      const [clearedDest] = await conn.db.select().from(erpDestinations).where(eq(erpDestinations.id, bizA.erpDestinationId));
      expect(clearedDest!.reconcileLeaseToken).toBeNull();
      expect(clearedDest!.reconcileLeaseUntil).toBeNull();

      const ingestAAfter = await new OrderIngestionService(conn.db, { workspaceId: bizA.workspaceId, connectionId: bizA.connectionId }).ingest(candidateOrder, { after: true });
      expect(ingestAAfter.status).toBe(201);
    } finally {
      if (prevAllowed === undefined) delete process.env.ERP_ALLOWED_ORIGINS;
      else process.env.ERP_ALLOWED_ORIGINS = prevAllowed;
    }
  });

  test('BUG-1B (PostgreSQL jsonb real): despacho -> ajuste ERP_SYNC -> reconcile no ERP vivo -> replay idempotente -> restart -> reconcile -> replay de pedido e ajuste sem dupla baixa/reposição e sem vazar PII', async () => {
    const prevAllowed = process.env.ERP_ALLOWED_ORIGINS;
    const biz = await seedProvisionedBusiness('bug1b', '920000301');
    process.env.ERP_ALLOWED_ORIGINS = biz.endpointOrigin;

    try {
      const app = createApp({
        db: conn.db,
        runtime: {
          erpTargets: [biz.target],
          adminToken: 'hub-operator-token-min-32-chars-qa-test',
          webhookSecret: biz.webhookSecret,
          erpUrl: biz.endpointOrigin,
          mockAdminToken: biz.adminToken,
        },
      });
      // Reconecta o Mock ERP ao handler real do Hub para entregar o callback de ajuste ERP_SYNC.
      const liveErp = createMockErp({
        adminToken: biz.adminToken,
        webhookSecret: biz.webhookSecret,
        hubWebhookUrl: `http://localhost/api/webhooks/erp-stock/${biz.erpDestinationId}`,
        warehouse: new Map([[biz.sku, 5]]),
        chaos: { minMs: 0, maxMs: 0, failureRate: 0 },
        sleep: async () => {},
        transport: (input, init) => app.handle(new Request(String(input), init)),
      });

      const order = makeCanonicalOrder(biz.sku, 1, '4990001');
      await new OrderIngestionService(conn.db, { workspaceId: biz.workspaceId, connectionId: biz.connectionId }).ingest(order, { raw: true });
      const emitted = emitCanonicalOrderToLegacyErp(order, `oh:${biz.workspaceId}:${biz.connectionId}:${order.externalOrderId}`);
      await conn.db.insert(erpDispatches).values({
        workspaceId: biz.workspaceId,
        erpDestinationId: biz.erpDestinationId,
        externalIdempotencyKey: emitted.codigo_pedido,
        orderId: order.id,
        payload: jsonValue(emitted),
      });

      const dispatchSvc = new ErpDispatchService(conn.db, biz.workerContext, {
        configKey: biz.configKey,
        url: biz.endpointOrigin,
        adminToken: biz.adminToken,
        transport: req => liveErp.handle(req),
        sleep: async () => {},
        random: () => 0,
      });
      await dispatchSvc.dispatch(order.id);

      // Confirma que o PostgreSQL jsonb reordenou as chaves fisicamente no banco (ex.: uf_entrega antes de codigo_pedido), mas hashLegacyErpOrder é idêntico!
      const rawJsonbRows = await conn.client<{ raw_text: string }[]>`
        SELECT payload::text AS raw_text FROM erp_dispatches WHERE order_id = ${order.id}
      `;
      expect(rawJsonbRows[0]!.raw_text.startsWith('{"codigo_pedido"')).toBe(false);
      const [storedDispatch] = await conn.db.select().from(erpDispatches).where(eq(erpDispatches.orderId, order.id));
      expect(hashLegacyErpOrder(storedDispatch!.payload)).toBe(hashLegacyErpOrder(emitted));

      // Aplica também uma reposição física ERP_SYNC (+2: saldo 4 -> 6) via Mock ERP -> webhook Hub.
      const movementId = crypto.randomUUID();
      const adjustRes = await liveErp.handle(new Request('http://localhost/api/v1/erp/stock/adjust', {
        method: 'POST',
        headers: { authorization: `Bearer ${biz.adminToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ movementId, sku: biz.sku, delta: 2 }),
      }));
      expect(adjustRes.status).toBe(200);
      expect((await adjustRes.json() as { notificationDelivered: boolean }).notificationDelivered).toBe(true);
      expect((await conn.db.select().from(products).where(eq(products.id, biz.productId)))[0]!.currentStock).toBe(6);

      // 1. Reconcile no Mock ERP VIVO (que já tem o recibo e o ajuste em memória) sucede com 200 (sem 409 ERP_RECONCILIATION_CONFLICT)!
      const liveRec = await executeFencedErpReconciliation(conn.db, biz.workspaceId, biz.erpDestinationId, p =>
        remoteReconcileOnMock(liveErp, biz.adminToken, p));
      expect(liveRec.result.status).toBe('RECONCILIADO');

      // Replay idempotente no ERP vivo (tanto com objeto do emitter quanto com objeto vindo do jsonb) retorna 200 duplicate: true!
      for (const candidateBody of [emitted, storedDispatch!.payload]) {
        const replayLive = await liveErp.handle(new Request('http://localhost/api/legacy/orders', {
          method: 'POST',
          headers: { authorization: `Bearer ${biz.adminToken}`, 'content-type': 'application/json' },
          body: JSON.stringify(candidateBody),
        }));
        expect(replayLive.status).toBe(200);
        expect(await replayLive.json()).toEqual({ status: 'SUCESSO', protocoloErp: storedDispatch!.protocol!, duplicate: true });
      }

      // 2. Simula restart do container Mock ERP (volta a warehouse = 5, 0 recibos, 0 ajustes) -> reconcile -> replay de pedido e de ajuste!
      let postRestartWebhooks = 0;
      const restartedErp = createMockErp({
        adminToken: biz.adminToken,
        webhookSecret: biz.webhookSecret,
        hubWebhookUrl: `http://localhost/api/webhooks/erp-stock/${biz.erpDestinationId}`,
        warehouse: new Map([[biz.sku, 5]]),
        chaos: { minMs: 0, maxMs: 0, failureRate: 0 },
        sleep: async () => {},
        transport: async () => { postRestartWebhooks++; return new Response('{}', { status: 200 }); },
      });

      const restartRec = await executeFencedErpReconciliation(conn.db, biz.workspaceId, biz.erpDestinationId, p =>
        remoteReconcileOnMock(restartedErp, biz.adminToken, p));
      expect(restartRec.result).toMatchObject({ status: 'RECONCILIADO', warehouse: { [biz.sku]: 6 } });
      expect(postRestartWebhooks).toBe(0);

      // Replay do mesmo pedido após restart + reconcile retorna 200 duplicate: true com protocolo original e mantém saldo 6!
      const replayOrder = await restartedErp.handle(new Request('http://localhost/api/legacy/orders', {
        method: 'POST',
        headers: { authorization: `Bearer ${biz.adminToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(emitted),
      }));
      expect(replayOrder.status).toBe(200);
      expect(await replayOrder.json()).toEqual({ status: 'SUCESSO', protocoloErp: storedDispatch!.protocol!, duplicate: true });

      // Replay do mesmo ajuste histórico (movementId) após restart + reconcile NÃO soma +2 novamente nem reenvia callback!
      const replayAdjust = await restartedErp.handle(new Request('http://localhost/api/v1/erp/stock/adjust', {
        method: 'POST',
        headers: { authorization: `Bearer ${biz.adminToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ movementId, sku: biz.sku, delta: 2 }),
      }));
      expect(replayAdjust.status).toBe(200);
      expect(await replayAdjust.json()).toMatchObject({ saldoAtual: 6, notificationDelivered: true });
      expect(postRestartWebhooks).toBe(0);

      const finalInv = await (await restartedErp.handle(new Request('http://localhost/api/v1/erp/inventory', {
        headers: { authorization: `Bearer ${biz.adminToken}` },
      }))).json() as { warehouse: Record<string, number> };
      expect(finalInv.warehouse[biz.sku]).toBe(6);

      // Conteúdo realmente alterado para o mesmo codigo_pedido continua rejeitado com 409 sem expor CPF/CEP!
      const mutated = decodeLegacyErpOrder({
        ...emitted,
        valor_total: 20,
        itens_pedido: [{ codigo_sku: biz.sku, quantidade: 2, preco_unitario: 10 }],
      });
      const conflictRes = await restartedErp.handle(new Request('http://localhost/api/legacy/orders', {
        method: 'POST',
        headers: { authorization: `Bearer ${biz.adminToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(mutated),
      }));
      expect(conflictRes.status).toBe(409);
      const conflictText = await conflictRes.text();
      expect(conflictText).not.toContain('12345678901');
      expect(conflictText).not.toContain('01310100');
      expect(JSON.parse(conflictText)).toMatchObject({ error: { code: 'ERP_IDEMPOTENCY_CONFLICT' } });
    } finally {
      if (prevAllowed === undefined) delete process.env.ERP_ALLOWED_ORIGINS;
      else process.env.ERP_ALLOWED_ORIGINS = prevAllowed;
    }
  });

  test('FINDING-3: mapping com syncEnabled="N" resolve pedidos de entrada normalmente sem chamar updateStock, bloqueia IDs sintéticos em conexão oficial e syncEnabled="Y" publica saldo', async () => {
    const prevAllowed = process.env.ERP_ALLOWED_ORIGINS;
    const bizNoSync = await seedProvisionedBusiness('nosync', '920000401');
    const bizSync = await seedProvisionedBusiness('yessync', '920000402');
    process.env.ERP_ALLOWED_ORIGINS = `${bizNoSync.endpointOrigin},${bizSync.endpointOrigin}`;

    try {
      const itemNoSync = 'MLB5566778801';
      const itemSync = 'MLB5566778802';

      // Cadastra mapping real com syncEnabled = 'N' + um registro legado sintético sandbox-* / MLB1234567890 para provar filtragem segura.
      await conn.db.insert(spokeMappings).values([
        {
          workspaceId: bizNoSync.workspaceId,
          connectionId: bizNoSync.connectionId,
          productId: bizNoSync.productId,
          marketplace: 'MERCADO_LIVRE',
          externalItemId: itemNoSync,
          syncEnabled: 'N',
        },
        {
          workspaceId: bizNoSync.workspaceId,
          connectionId: bizNoSync.connectionId,
          productId: bizNoSync.productId,
          marketplace: 'MERCADO_LIVRE',
          externalItemId: 'sandbox-mercado_livre-1',
          syncEnabled: 'N',
        },
        {
          workspaceId: bizNoSync.workspaceId,
          connectionId: bizNoSync.connectionId,
          productId: bizNoSync.productId,
          marketplace: 'MERCADO_LIVRE',
          externalItemId: 'MLB1234567890',
          syncEnabled: 'N',
        },
        {
          workspaceId: bizSync.workspaceId,
          connectionId: bizSync.connectionId,
          productId: bizSync.productId,
          marketplace: 'MERCADO_LIVRE',
          externalItemId: itemSync,
          syncEnabled: 'Y',
        },
      ]);

      function buildPipelineFor(biz: Awaited<ReturnType<typeof seedProvisionedBusiness>>, itemId: string, orderIdNum: number) {
        const updateStockCalls: number[] = [];
        const rawOrder = {
          ...structuredClone(enriched.order),
          id: String(orderIdNum),
          seller: { id: Number(biz.sellerId) },
          buyer: { ...structuredClone(enriched.order.buyer), email: 'comprador.qa@example.invalid' },
          total_amount: '10.00',
          order_items: [{
            item: { id: itemId, title: DEFAULT_TASK018_SCENARIO.product.title, variation_id: null, seller_sku: biz.sku },
            quantity: 1,
            unit_price: '10.00',
            currency_id: 'BRL',
          }],
        };
        const rawBilling = structuredClone(enriched.billingInfo);
        rawBilling.seller.cust_id = Number(biz.sellerId);
        const rawShipment = structuredClone(enriched.shipment);

        const client = new MeliClient({
          clientId: '777888999',
          clientSecret: 'test-secret',
          expectedSellerId: biz.sellerId,
          initialTokens: { accessToken: 'tok', refreshToken: 'ref', userId: biz.sellerId, expiresAt: Date.now() + 3_600_000 },
          transport: async (request) => {
            const url = new URL(request.url);
            if (url.pathname === '/users/me') return Response.json({ id: Number(biz.sellerId), site_id: 'MLB', tags: ['test_user'] });
            if (url.pathname === `/orders/${orderIdNum}`) return Response.json(rawOrder);
            if (url.pathname.startsWith('/orders/billing-info/')) return Response.json(rawBilling);
            if (url.pathname.startsWith('/shipments/')) return Response.json(rawShipment);
            if (url.pathname === `/items/${itemId}` && request.method === 'GET') {
              return Response.json({ id: itemId, seller_id: Number(biz.sellerId) });
            }
            if (url.pathname === `/items/${itemId}` && request.method === 'PUT') {
              const b = await request.json() as { available_quantity: number };
              updateStockCalls.push(b.available_quantity);
              return Response.json({ id: itemId, available_quantity: b.available_quantity });
            }
            return new Response('{}', { status: 404 });
          },
        });
        const gateway = new MeliGateway(client, '777888999', biz.sellerId);
        const dispatch = new ErpDispatchService(conn.db, biz.workerContext, {
          configKey: biz.configKey,
          url: biz.endpointOrigin,
          adminToken: biz.adminToken,
          transport: req => biz.erp.handle(req),
          sleep: async () => {},
          random: () => 0,
        });
        const pipeline = new CompilerPipeline(conn.db, gateway, dispatch, biz.workerContext);
        return { pipeline, updateStockCalls, orderIdNum };
      }

      // 1. syncEnabled = 'N' resolve o pedido MLB5566778801 -> SKU-MELI-TESTE-01 (4/0/4 + ERP confirmado) com ZERO chamadas updateStock!
      const noSyncHarness = buildPipelineFor(bizNoSync, itemNoSync, 2770000001);
      const enqNoSync = await noSyncHarness.pipeline.enqueue({
        topic: 'orders_v2',
        resource: `/orders/${noSyncHarness.orderIdNum}`,
        user_id: Number(bizNoSync.sellerId),
        application_id: 777888999,
        sent: '2026-11-17T23:00:00.000Z',
      });
      expect(await noSyncHarness.pipeline.runOnce()).toBe(true);
      const [jobNoSync] = await conn.db.select().from(pipelineJobs).where(eq(pipelineJobs.id, enqNoSync.processingId));
      expect(jobNoSync!.state).toBe('SUCCEEDED');
      expect(jobNoSync!.outcome).toBe('CREATED');
      expect(noSyncHarness.updateStockCalls).toEqual([]);

      const [prodNoSync] = await conn.db.select().from(products).where(eq(products.id, bizNoSync.productId));
      expect(prodNoSync).toMatchObject({ currentStock: 4, reservedStock: 0, safetyStock: 0 });
      const [mapNoSync] = await conn.db.select().from(spokeMappings).where(and(eq(spokeMappings.workspaceId, bizNoSync.workspaceId), eq(spokeMappings.externalItemId, itemNoSync)));
      expect(mapNoSync!.lastSyncedAt).toBeNull();
      expect(mapNoSync!.lastSyncQuantity).toBeNull();

      // 2. Pedido apontando para MLB1234567890 na conexão oficial continua sendo rejeitado com UNMAPPED_SPOKE_SKU!
      const syntheticHarness = buildPipelineFor(bizNoSync, 'MLB1234567890', 2770000002);
      const enqSynth = await syntheticHarness.pipeline.enqueue({
        topic: 'orders_v2',
        resource: `/orders/${syntheticHarness.orderIdNum}`,
        user_id: Number(bizNoSync.sellerId),
        application_id: 777888999,
        sent: '2026-11-17T23:01:00.000Z',
      });
      expect(await syntheticHarness.pipeline.runOnce()).toBe(true);
      const [jobSynth] = await conn.db.select().from(pipelineJobs).where(eq(pipelineJobs.id, enqSynth.processingId));
      expect(jobSynth!.state).toBe('FAILED');
      expect(jobSynth!.errorCode).toBe('UNMAPPED_SPOKE_SKU');

      // 3. syncEnabled = 'Y' continua resolvendo o pedido E publicando updateStock(4)!
      const yesSyncHarness = buildPipelineFor(bizSync, itemSync, 2770000003);
      const enqYesSync = await yesSyncHarness.pipeline.enqueue({
        topic: 'orders_v2',
        resource: `/orders/${yesSyncHarness.orderIdNum}`,
        user_id: Number(bizSync.sellerId),
        application_id: 777888999,
        sent: '2026-11-17T23:02:00.000Z',
      });
      expect(await yesSyncHarness.pipeline.runOnce()).toBe(true);
      const [jobYesSync] = await conn.db.select().from(pipelineJobs).where(eq(pipelineJobs.id, enqYesSync.processingId));
      expect(jobYesSync!.state).toBe('SUCCEEDED');
      expect(yesSyncHarness.updateStockCalls).toEqual([4]);
      const [mapYesSync] = await conn.db.select().from(spokeMappings).where(and(eq(spokeMappings.workspaceId, bizSync.workspaceId), eq(spokeMappings.externalItemId, itemSync)));
      expect(mapYesSync!.lastSyncQuantity).toBe(4);
    } finally {
      if (prevAllowed === undefined) delete process.env.ERP_ALLOWED_ORIGINS;
      else process.env.ERP_ALLOWED_ORIGINS = prevAllowed;
    }
  });

  test('BUG-1A (Expiração de lease / timeout / atraso HTTP): recusa snapshot obsoleto no Mock ERP e no Hub sem limpar lease de outro reconciliador', async () => {
    const prevAllowed = process.env.ERP_ALLOWED_ORIGINS;
    const biz = await seedProvisionedBusiness('leaseexp', '920000501');
    process.env.ERP_ALLOWED_ORIGINS = biz.endpointOrigin;

    try {
      // Simula divergência inicial in-memory (Mock ERP reiniciou com 99, Hub tem 5).
      const driftyErp = createMockErp({
        adminToken: biz.adminToken,
        webhookSecret: biz.webhookSecret,
        hubWebhookUrl: `http://localhost/api/webhooks/erp-stock/${biz.erpDestinationId}`,
        warehouse: new Map([[biz.sku, 99]]),
        chaos: { minMs: 0, maxMs: 0, failureRate: 0 },
        sleep: async () => {},
      });

      // Cenário 1: Reconciliador A adquire lease com TTL=1000ms, fica retido >1150ms, Reconciliador B assume (epoch 2),
      // e então A tenta aplicar snapshot atrasado -> Mock ERP recusa (409 ERP_RECONCILIATION_LEASE_EXPIRED) e finally de A NÃO limpa lease de B!
      let aEntered!: () => void;
      let releaseA!: () => void;
      const aEnteredPromise = new Promise<void>(resolve => { aEntered = resolve; });
      const aGate = new Promise<void>(resolve => { releaseA = resolve; });

      let bEntered!: () => void;
      let releaseB!: () => void;
      const bEnteredPromise = new Promise<void>(resolve => { bEntered = resolve; });
      const bGate = new Promise<void>(resolve => { releaseB = resolve; });

      const recAPromise = executeFencedErpReconciliation(conn.db, biz.workspaceId, biz.erpDestinationId, async (payload) => {
        expect(payload.fencing?.epoch).toBe(1);
        aEntered();
        await aGate;
        return remoteReconcileOnMock(driftyErp, biz.adminToken, payload);
      }, { leaseTtlMs: 1000 });

      await aEnteredPromise;
      await Bun.sleep(1150); // Lease de A expirou!

      const recBPromise = executeFencedErpReconciliation(conn.db, biz.workspaceId, biz.erpDestinationId, async (payload) => {
        expect(payload.fencing?.epoch).toBe(2);
        bEntered();
        await bGate;
        return remoteReconcileOnMock(driftyErp, biz.adminToken, payload);
      }, { leaseTtlMs: 10_000 });

      await bEnteredPromise;
      const [destDuringB] = await conn.db.select().from(erpDestinations).where(eq(erpDestinations.id, biz.erpDestinationId));
      const tokenB = destDuringB!.reconcileLeaseToken;
      expect(tokenB).not.toBeNull();
      expect(destDuringB!.reconcileEpoch).toBe(2);

      // Libera A atrasado -> deve falhar com 409 ERP_RECONCILIATION_LEASE_EXPIRED sem alterar Mock ERP (ainda 99) nem limpar o lease de B!
      releaseA();
      await expect(recAPromise).rejects.toMatchObject({ status: 409, code: 'ERP_RECONCILIATION_LEASE_EXPIRED' });

      const invAfterLateA = await (await driftyErp.handle(new Request('http://localhost/api/v1/erp/inventory', {
        headers: { authorization: `Bearer ${biz.adminToken}` },
      }))).json() as { warehouse: Record<string, number> };
      expect(invAfterLateA.warehouse[biz.sku]).toBe(99);

      const [destAfterLateA] = await conn.db.select().from(erpDestinations).where(eq(erpDestinations.id, biz.erpDestinationId));
      expect(destAfterLateA!.reconcileLeaseToken).toBe(tokenB);

      // Libera B -> conclui com sucesso (200 RECONCILIADO, warehouse = 5) e limpa seu próprio lease.
      releaseB();
      const recBRes = await recBPromise;
      expect(recBRes.result.status).toBe('RECONCILIADO');
      expect(recBRes.result.warehouse?.[biz.sku]).toBe(5);
      const [destAfterB] = await conn.db.select().from(erpDestinations).where(eq(erpDestinations.id, biz.erpDestinationId));
      expect(destAfterB!.reconcileLeaseToken).toBeNull();

      // Cenário 2: Mesmo que um transporte customizado ignore `fencing.expiresAt` e retorne 200 após expiração,
      // o próprio executeFencedErpReconciliation detecta a expiração no release e rejeita com 409 ERP_RECONCILIATION_LEASE_EXPIRED!
      await expect(executeFencedErpReconciliation(conn.db, biz.workspaceId, biz.erpDestinationId, async (payload) => {
        expect(payload.fencing?.epoch).toBe(3);
        await Bun.sleep(1150);
        return { status: 'RECONCILIADO' };
      }, { leaseTtlMs: 1000 })).rejects.toMatchObject({ status: 409, code: 'ERP_RECONCILIATION_LEASE_EXPIRED' });

      // Cenário 3: Reconciliador com epoch inferior (stale) enviado manualmente ao Mock ERP após epoch=2 já aplicado é rejeitado com 409 ERP_RECONCILIATION_STALE!
      const staleRes = await driftyErp.handle(new Request('http://localhost/api/v1/erp/reconcile', {
        method: 'POST',
        headers: { authorization: `Bearer ${biz.adminToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          warehouse: { [biz.sku]: 77 },
          receipts: [],
          adjustments: [],
          fencing: { token: crypto.randomUUID(), epoch: 1, expiresAt: new Date(Date.now() + 60_000).toISOString() },
        }),
      }));
      expect(staleRes.status).toBe(409);
      expect((await staleRes.json() as { error: { code: string } }).error.code).toBe('ERP_RECONCILIATION_STALE');
      const invAfterStale = await (await driftyErp.handle(new Request('http://localhost/api/v1/erp/inventory', {
        headers: { authorization: `Bearer ${biz.adminToken}` },
      }))).json() as { warehouse: Record<string, number> };
      expect(invAfterStale.warehouse[biz.sku]).toBe(5);
    } finally {
      if (prevAllowed === undefined) delete process.env.ERP_ALLOWED_ORIGINS;
      else process.env.ERP_ALLOWED_ORIGINS = prevAllowed;
    }
  });

  test('Migration 0009 -> 0010 -> 0011 preserva registros existentes em erp_destinations e valida check constraints de lease e epoch', async () => {
    const tempDbName = `omnihub_mig0011_verify_${crypto.randomUUID().replaceAll('-', '').slice(0, 10)}`;
    const files = (await readdir(migrationsDir)).filter(f => f.endsWith('.sql')).sort();
    const pre0010 = files.filter(f => !f.startsWith('0010_') && !f.startsWith('0011_'));
    const post0009 = files.filter(f => f.startsWith('0010_') || f.startsWith('0011_'));
    expect(post0009.length).toBe(2);

    await conn.client.unsafe(`CREATE DATABASE "${tempDbName}"`);
    const baseUrl = new URL(requireTestDatabaseUrl(testDatabaseUrl!, process.env.DATABASE_URL));
    baseUrl.pathname = `/${tempDbName}`;
    const migConn = createDatabase(baseUrl.toString(), 2);
    try {
      for (const file of pre0010) {
        const content = await readFile(`${migrationsDir}/${file}`, 'utf8');
        for (const stmt of content.split('--> statement-breakpoint')) {
          if (stmt.trim()) await migConn.client.unsafe(stmt);
        }
      }
      const userId = crypto.randomUUID();
      const wsId = crypto.randomUUID();
      const destId = crypto.randomUUID();
      await migConn.client.unsafe(`INSERT INTO users (id, name, email, password_hash) VALUES ('${userId}', 'Mig User', 'mig0011@example.invalid', 'hash')`);
      await migConn.client.unsafe(`INSERT INTO workspaces (id, owner_id, kind, name) VALUES ('${wsId}', '${userId}', 'ACCOUNT', 'Mig Test')`);
      await migConn.client.unsafe(`INSERT INTO erp_destinations (id, workspace_id, config_key, endpoint_origin, state) VALUES ('${destId}', '${wsId}', 'MIG-KEY', 'http://mock-erp-mig:3002', 'ACTIVE')`);

      for (const migFile of post0009) {
        const migSql = await readFile(`${migrationsDir}/${migFile}`, 'utf8');
        for (const stmt of migSql.split('--> statement-breakpoint')) {
          if (stmt.trim()) await migConn.client.unsafe(stmt);
        }
      }

      const rows = await migConn.client.unsafe<{ id: string; reconcile_lease_token: string | null; reconcile_lease_until: Date | null; reconcile_epoch: number }[]>(
        `SELECT id, reconcile_lease_token, reconcile_lease_until, reconcile_epoch FROM erp_destinations WHERE id = '${destId}'`,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]!.reconcile_lease_token).toBeNull();
      expect(rows[0]!.reconcile_lease_until).toBeNull();
      expect(rows[0]!.reconcile_epoch).toBe(0);

      // Check constraints rejeitam par incompleto de lease e epoch negativo!
      let tokenOnlyRejected = false;
      try {
        await migConn.client.unsafe(`UPDATE erp_destinations SET reconcile_lease_token = '${crypto.randomUUID()}', reconcile_lease_until = NULL WHERE id = '${destId}'`);
      } catch {
        tokenOnlyRejected = true;
      }
      expect(tokenOnlyRejected).toBe(true);

      let untilOnlyRejected = false;
      try {
        await migConn.client.unsafe(`UPDATE erp_destinations SET reconcile_lease_token = NULL, reconcile_lease_until = now() + interval '30 seconds' WHERE id = '${destId}'`);
      } catch {
        untilOnlyRejected = true;
      }
      expect(untilOnlyRejected).toBe(true);

      let negativeEpochRejected = false;
      try {
        await migConn.client.unsafe(`UPDATE erp_destinations SET reconcile_epoch = -1 WHERE id = '${destId}'`);
      } catch {
        negativeEpochRejected = true;
      }
      expect(negativeEpochRejected).toBe(true);
    } finally {
      await migConn.client.end();
      await conn.client.unsafe(`DROP DATABASE IF EXISTS "${tempDbName}"`);
    }
  });

  test('TASK-018 Fase Operacional (negócio LOCAL_FIXTURE isolado com catálogo multi-produto): duplicatas, atraso/503/3 tentativas, reserva ativa em falha, concorrência, cancelamento + reposição HMAC, restart/reconcile/lease/epoch e isolamento', async () => {
    const prevAllowed = process.env.ERP_ALLOWED_ORIGINS;
    const suffix = crypto.randomUUID().slice(0, 8);

    async function seedLocalFixtureBusiness(label: string) {
      const [user] = await conn.db.insert(users).values({
        name: `Operador Local ${label}`,
        email: `local-fixture-${label}-${suffix}@example.invalid`,
        passwordHash: 'argon2id-test-hash',
      }).returning();
      createdUsers.push(user!.id);

      const [workspace] = await conn.db.insert(workspaces).values({
        ownerId: user!.id,
        kind: 'ACCOUNT',
        name: `Negócio Local ${label} ${suffix}`,
      }).returning();
      createdWorkspaces.push(workspace!.id);

      const [connection] = await conn.db.insert(connections).values({
        workspaceId: workspace!.id,
        platform: 'MERCADO_LIVRE',
        transportMode: 'LOCAL_FIXTURE',
        state: 'ACTIVE',
        credentialState: 'CONNECTED',
        name: `Loja Local ${label}`,
        externalAccountId: `local:${workspace!.id}`,
      }).returning();

      const erpDestinationId = crypto.randomUUID();
      const configKey = `LOCAL-ERP-${label.toUpperCase()}-${suffix}`;
      const endpointOrigin = `http://mock-erp-local-${label}-${suffix}:3002`;
      const adminToken = `local-admin-token-${label}-${suffix}-`.repeat(3);
      const webhookSecret = `local-hmac-secret-${label}-${suffix}-`.repeat(3);

      const summary = await applyBusinessProvisioning(conn.db, {
        workspaceId: workspace!.id,
        verifiedOwnerId: user!.id,
        connectionId: connection!.id,
        expectedSellerId: `local:${workspace!.id}`,
        erpDestinationId,
        erpConfigKey: configKey,
        erpEndpointOrigin: endpointOrigin,
        allowedErpOrigins: endpointOrigin,
        allowLocalFixtureForTesting: true,
      });

      return {
        userId: user!.id,
        workspaceId: workspace!.id,
        connectionId: connection!.id,
        erpDestinationId,
        configKey,
        endpointOrigin,
        adminToken,
        webhookSecret,
        sku1: summary.product.sku,
        product1Id: summary.product.id!,
        workerContext: {
          workspaceId: workspace!.id,
          connectionId: connection!.id,
          source: 'MERCADO_LIVRE' as const,
          transportMode: 'LOCAL_FIXTURE' as const,
          erpDestinationId,
        },
      };
    }

    const bizMain = await seedLocalFixtureBusiness('main');
    const bizOther = await seedLocalFixtureBusiness('other');
    process.env.ERP_ALLOWED_ORIGINS = `${bizMain.endpointOrigin},${bizOther.endpointOrigin}`;

    try {
      // Adiciona um segundo SKU auditável no negócio LOCAL_FIXTURE (sem tocar qualquer negócio OFFICIAL_TEST_USER)
      const sku2 = 'SKU-MELI-TESTE-02';
      const [prod2] = await conn.db.insert(products).values({
        workspaceId: bizMain.workspaceId,
        sku: sku2,
        title: 'Segundo Item de Teste Local - Não Ofertar',
        basePriceCents: 2000,
        currentStock: 4,
        reservedStock: 0,
        safetyStock: 0,
      }).returning();
      await conn.db.insert(inventoryLedger).values({
        workspaceId: bizMain.workspaceId,
        erpDestinationId: bizMain.erpDestinationId,
        productId: prod2!.id,
        orderId: null,
        delta: 4,
        reason: 'MANUAL_ADJUST',
        availableAfter: 4,
      });

      let mainErpRef!: ReturnType<typeof createMockErp>;
      const mainTarget: ErpTargetBinding = {
        workspaceId: bizMain.workspaceId,
        erpDestinationId: bizMain.erpDestinationId,
        configKey: bizMain.configKey,
        url: bizMain.endpointOrigin,
        adminToken: bizMain.adminToken,
        webhookSecret: bizMain.webhookSecret,
        transport: req => mainErpRef.handle(req),
      };
      const otherErp = createMockErp({
        adminToken: bizOther.adminToken,
        webhookSecret: bizOther.webhookSecret,
        hubWebhookUrl: `http://localhost/api/webhooks/erp-stock/${bizOther.erpDestinationId}`,
        warehouse: new Map([[bizOther.sku1, 5]]),
        chaos: { minMs: 0, maxMs: 0, failureRate: 0 },
        sleep: async () => {},
      });
      const otherTarget: ErpTargetBinding = {
        workspaceId: bizOther.workspaceId,
        erpDestinationId: bizOther.erpDestinationId,
        configKey: bizOther.configKey,
        url: bizOther.endpointOrigin,
        adminToken: bizOther.adminToken,
        webhookSecret: bizOther.webhookSecret,
        transport: req => otherErp.handle(req),
      };

      const app = createApp({
        db: conn.db,
        runtime: {
          erpTargets: [mainTarget, otherTarget],
          adminToken: 'hub-operator-token-min-32-chars-local-fixture',
          webhookSecret: bizMain.webhookSecret,
          erpUrl: bizMain.endpointOrigin,
          mockAdminToken: bizMain.adminToken,
        },
      });

      mainErpRef = createMockErp({
        adminToken: bizMain.adminToken,
        webhookSecret: bizMain.webhookSecret,
        hubWebhookUrl: `http://localhost/api/webhooks/erp-stock/${bizMain.erpDestinationId}`,
        warehouse: new Map([[bizMain.sku1, 5], [sku2, 4]]),
        chaos: { minMs: 0, maxMs: 0, failureRate: 0 },
        sleep: async () => {},
        transport: (input, init) => app.handle(new Request(String(input), init)),
      });

      const ingestionMain = new OrderIngestionService(conn.db, { workspaceId: bizMain.workspaceId, connectionId: bizMain.connectionId });
      const sleepDelaysMs: number[] = [];
      const dispatchMain = new ErpDispatchService(conn.db, bizMain.workerContext, {
        configKey: bizMain.configKey,
        url: bizMain.endpointOrigin,
        adminToken: bizMain.adminToken,
        transport: req => mainErpRef.handle(req),
        sleep: async (ms) => { sleepDelaysMs.push(ms); },
        random: () => 0.5,
      });

      // 1. Duplicatas: 1ª ingestão reserva 1 unidade de SKU-1 (5/1/4); 2ª ingestão do mesmo externalOrderId retorna 200 duplicate:true sem nova baixa!
      const ordDup = makeCanonicalOrder(bizMain.sku1, 1, '7001001');
      const ing1 = await ingestionMain.ingest(ordDup, { step: 'dup-1' });
      expect(ing1).toMatchObject({ status: 201, duplicate: false });
      const ing1Dup = await ingestionMain.ingest(makeCanonicalOrder(bizMain.sku1, 1, '7001001'), { step: 'dup-2' });
      expect(ing1Dup).toMatchObject({ status: 200, duplicate: true });
      expect(ing1Dup.order.id).toBe(ordDup.id);

      // 2. Atraso / 503 transitório + sucesso na 3ª tentativa ([503, 503, 200]) -> faturamento consome reserva (5/1/4 -> 4/0/4) e registra 3 tentativas!
      await mainErpRef.handle(new Request('http://localhost/api/v1/erp/chaos-config', {
        method: 'POST',
        headers: { authorization: `Bearer ${bizMain.adminToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ sequence: [503, 503, 200] }),
      }));
      const emitted1 = emitCanonicalOrderToLegacyErp(ordDup, `oh:${bizMain.workspaceId}:${bizMain.connectionId}:${ordDup.externalOrderId}`);
      await conn.db.insert(erpDispatches).values({
        workspaceId: bizMain.workspaceId,
        erpDestinationId: bizMain.erpDestinationId,
        externalIdempotencyKey: emitted1.codigo_pedido,
        orderId: ordDup.id,
        payload: jsonValue(emitted1),
      });
      await dispatchMain.dispatch(ordDup.id);
      const [disp1] = await conn.db.select().from(erpDispatches).where(eq(erpDispatches.orderId, ordDup.id));
      expect(disp1!.state).toBe('CONFIRMED');
      expect(disp1!.protocol).toMatch(/^FAT-/);
      expect(sleepDelaysMs).toHaveLength(2);
      expect(await conn.db.select().from(erpAttempts).where(eq(erpAttempts.orderId, ordDup.id))).toHaveLength(3);
      const [p1AfterConfirm] = await conn.db.select().from(products).where(eq(products.id, bizMain.product1Id));
      expect(p1AfterConfirm).toMatchObject({ currentStock: 4, reservedStock: 0, safetyStock: 0 });

      // 3. Reserva ativa em falha ERP (3x 503 no SKU-2) + bloqueio de cancelamento sem conciliação:
      await mainErpRef.handle(new Request('http://localhost/api/v1/erp/chaos-config', {
        method: 'POST',
        headers: { authorization: `Bearer ${bizMain.adminToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ sequence: [503, 503, 503] }),
      }));
      const ordExhausted = makeCanonicalOrder(sku2, 1, '7001002');
      await ingestionMain.ingest(ordExhausted, { step: 'exhausted' });
      const emittedEx = emitCanonicalOrderToLegacyErp(ordExhausted, `oh:${bizMain.workspaceId}:${bizMain.connectionId}:${ordExhausted.externalOrderId}`);
      await conn.db.insert(erpDispatches).values({
        workspaceId: bizMain.workspaceId,
        erpDestinationId: bizMain.erpDestinationId,
        externalIdempotencyKey: emittedEx.codigo_pedido,
        orderId: ordExhausted.id,
        payload: jsonValue(emittedEx),
      });
      await expect(dispatchMain.dispatch(ordExhausted.id)).rejects.toMatchObject({ code: 'ERP_RETRIES_EXHAUSTED' });
      const [p2Exhausted] = await conn.db.select().from(products).where(eq(products.id, prod2!.id));
      expect(p2Exhausted).toMatchObject({ currentStock: 4, reservedStock: 1 }); // Reserva ativa preservada!
      await expect(ingestionMain.cancel('MERCADO_LIVRE', ordExhausted.externalOrderId))
        .rejects.toMatchObject({ status: 409, code: 'ORDER_DISPATCH_RECONCILIATION_REQUIRED' });

      // 4. Concorrência no SKU-1 (saldo disponível = 4): 10 pedidos concorrentes de 1 unidade -> exatamente 4 Created (201) e 6 Conflict (409)!
      const concurrentOrders = Array.from({ length: 10 }, (_, idx) => makeCanonicalOrder(bizMain.sku1, 1, `70020${idx}`));
      const settled = await Promise.allSettled(concurrentOrders.map((o, idx) => ingestionMain.ingest(o, { conc: idx })));
      const createdResults = settled.filter((r): r is PromiseFulfilledResult<{ status: 200 | 201; duplicate: boolean; order: ReturnType<typeof makeCanonicalOrder> }> => r.status === 'fulfilled' && r.value.status === 201);
      const conflictResults = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected' && (r.reason as HubError)?.status === 409 && (r.reason as HubError)?.code === 'INSUFFICIENT_CANONICAL_STOCK');
      expect(createdResults).toHaveLength(4);
      expect(conflictResults).toHaveLength(6);
      const [p1AfterConc] = await conn.db.select().from(products).where(eq(products.id, bizMain.product1Id));
      expect(p1AfterConc).toMatchObject({ currentStock: 4, reservedStock: 4 });

      // 5. Cancelamento idempotente das 4 reservas não despachadas do SKU-1 + reposição via webhook HMAC (ERP_SYNC):
      for (const winner of createdResults) {
        const cancel1 = await ingestionMain.cancel('MERCADO_LIVRE', winner.value.order.externalOrderId);
        expect(cancel1).toMatchObject({ status: 200, duplicate: false });
        const cancelDup = await ingestionMain.cancel('MERCADO_LIVRE', winner.value.order.externalOrderId);
        expect(cancelDup).toMatchObject({ status: 200, duplicate: true });
      }
      const [p1AfterCancel] = await conn.db.select().from(products).where(eq(products.id, bizMain.product1Id));
      expect(p1AfterCancel).toMatchObject({ currentStock: 4, reservedStock: 0 });

      // HMAC inválido no webhook de estoque deve ser recusado com 403 sem alterar saldo:
      const badHmacRes = await app.handle(new Request(`http://localhost/api/webhooks/erp-stock/${bizMain.erpDestinationId}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-erp-signature': 'sha256=' + '0'.repeat(64) },
        body: JSON.stringify({ movementId: crypto.randomUUID(), sku: bizMain.sku1, quantity: 3 }),
      }));
      expect(badHmacRes.status).toBe(403);

      // Reposição válida (+1 em SKU-1 -> saldo vai de 4 para 5) entregue com HMAC válido pelo Mock ERP:
      const restockMovId = crypto.randomUUID();
      const restockRes = await mainErpRef.handle(new Request('http://localhost/api/v1/erp/stock/adjust', {
        method: 'POST',
        headers: { authorization: `Bearer ${bizMain.adminToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ movementId: restockMovId, sku: bizMain.sku1, delta: 1 }),
      }));
      expect(restockRes.status).toBe(200);
      expect((await conn.db.select().from(products).where(eq(products.id, bizMain.product1Id)))[0]!.currentStock).toBe(5);

      // 6. Reinício/Reconcile/Lease/Epoch e Isolamento:
      // Enquanto ordExhausted de SKU-2 continua EXHAUSTED/reservado, reconcile em bizMain é bloqueado com 409 ERP_WORK_IN_PROGRESS, mas bizOther reconcilia livremente!
      await expect(executeFencedErpReconciliation(conn.db, bizMain.workspaceId, bizMain.erpDestinationId, p =>
        remoteReconcileOnMock(mainErpRef, bizMain.adminToken, p))).rejects.toMatchObject({ status: 409, code: 'ERP_WORK_IN_PROGRESS' });
      const otherRec = await executeFencedErpReconciliation(conn.db, bizOther.workspaceId, bizOther.erpDestinationId, p =>
        remoteReconcileOnMock(otherErp, bizOther.adminToken, p));
      expect(otherRec.result.status).toBe('RECONCILIADO');

      // Após conciliar manualmente o despacho EXHAUSTED de SKU-2 (zerando attempts para permitir cancelamento e liberando a reserva),
      // simula restart de mainErpRef (voltando à memória zerada) e executa executeFencedErpReconciliation validando epoch monotônico!
      await conn.db.delete(erpAttempts).where(eq(erpAttempts.orderId, ordExhausted.id));
      await conn.db.delete(erpDispatches).where(eq(erpDispatches.orderId, ordExhausted.id));
      await ingestionMain.cancel('MERCADO_LIVRE', ordExhausted.externalOrderId);

      mainErpRef = createMockErp({
        adminToken: bizMain.adminToken,
        webhookSecret: bizMain.webhookSecret,
        hubWebhookUrl: `http://localhost/api/webhooks/erp-stock/${bizMain.erpDestinationId}`,
        warehouse: new Map([[bizMain.sku1, 99], [sku2, 99]]),
        chaos: { minMs: 0, maxMs: 0, failureRate: 0 },
        sleep: async () => {},
      });
      const recMain = await executeFencedErpReconciliation(conn.db, bizMain.workspaceId, bizMain.erpDestinationId, p =>
        remoteReconcileOnMock(mainErpRef, bizMain.adminToken, p));
      expect(recMain.payload.fencing?.epoch).toBe(1);
      expect(recMain.result).toMatchObject({ status: 'RECONCILIADO', warehouse: { [bizMain.sku1]: 5, [sku2]: 4 } });

      const [destMainAfter] = await conn.db.select().from(erpDestinations).where(eq(erpDestinations.id, bizMain.erpDestinationId));
      expect(destMainAfter!.reconcileLeaseToken).toBeNull();
      expect(destMainAfter!.reconcileLeaseUntil).toBeNull();
      expect(destMainAfter!.reconcileEpoch).toBe(1);

      const [otherProdAfter] = await conn.db.select().from(products).where(eq(products.id, bizOther.product1Id));
      expect(otherProdAfter).toMatchObject({ currentStock: 5, reservedStock: 0, safetyStock: 0 });
    } finally {
      if (prevAllowed === undefined) delete process.env.ERP_ALLOWED_ORIGINS;
      else process.env.ERP_ALLOWED_ORIGINS = prevAllowed;
    }
  });

  test('TASK-018 (Diagnóstico Publicação): executeMeliListingOperatorAction valida list-items, dry-run vs /items/validate (400 cause), asset de imagem do Hub, bloqueio de duplicata e recusa de bind de outro vendedor sob ConnectionCredentialStore', async () => {
    const sellerId = '3840099111';
    const appId = '777888999';
    const setup = await seedProvisionedBusiness('diag-pub', sellerId);

    const realDistLogoPath = fileURLToPath(new URL('../../web-dashboard/dist/assets/omnihub-logo-CX7a0rgN.png', import.meta.url));
    const realLogoBytes = new Uint8Array(await readFile(realDistLogoPath));

    let sellerItemIds: string[] = [];
    let validateAttempts = 0;
    let publishAttempts = 0;

    const meliTransport = async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      if (url.pathname === '/users/me') {
        return Response.json({
          id: Number(sellerId),
          site_id: 'MLB',
          tags: ['test_user', 'user_product_seller', 'normal'],
        });
      }
      if (url.pathname === '/categories/MLB9198') {
        return Response.json({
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
        return Response.json([
          { id: 'BRAND', name: 'Marca', value_type: 'string', tags: { required: true, catalog_required: true } },
          { id: 'MODEL', name: 'Modelo', value_type: 'string', tags: { required: true, catalog_required: true } },
          { id: 'EMPTY_GTIN_REASON', name: 'Motivo de GTIN vazio', value_type: 'list', tags: { conditional_required: true } },
        ]);
      }
      if (url.pathname === `/users/${sellerId}/items/search`) {
        return Response.json({
          seller_id: sellerId,
          results: sellerItemIds,
          paging: { total: sellerItemIds.length, limit: 20, offset: 0 },
        });
      }
      if (url.pathname === '/items/MLB8889990001') {
        return Response.json({
          id: 'MLB8889990001',
          seller_id: Number(sellerId),
          family_name: 'Item de Teste - Por Favor, Não Ofertar',
          category_id: 'MLB9198',
          status: 'active',
          price: 10,
          currency_id: 'BRL',
          available_quantity: 5,
          user_product_id: 'MLBU44556677',
          pictures: [{ id: 'PIC-1' }],
          attributes: [{ id: 'SELLER_SKU', value_name: setup.sku }],
        });
      }
      if (url.pathname === '/user-products/MLBU44556677/stock') {
        return new Response(
          JSON.stringify({ id: 'MLBU44556677', user_id: Number(sellerId), locations: [{ type: 'selling_address', quantity: 5 }] }),
          { status: 200, headers: { 'x-version': '3' } },
        );
      }
      if (url.pathname === '/items/MLB9990009999') {
        // Anúncio pertencente a OUTRO vendedor (deve ser recusado no bind-item / inspect-item)
        return Response.json({
          id: 'MLB9990009999',
          seller_id: 777777777,
          family_name: 'Item de Teste - Por Favor, Não Ofertar',
          category_id: 'MLB9198',
          status: 'active',
          price: 10,
          currency_id: 'BRL',
          available_quantity: 5,
        });
      }
      if (url.pathname === '/items/validate' && request.method === 'POST') {
        validateAttempts++;
        const body = await request.json() as Record<string, unknown>;
        if (!Array.isArray(body.pictures) || body.pictures.length === 0) {
          return Response.json({
            message: 'body.invalid_fields para APP_USR-leaked-token',
            error: 'validation_error',
            status: 400,
            cause: [{
              department: 'items',
              cause_id: 145,
              type: 'error',
              code: 'item.pictures.without_main',
              references: ['item.pictures'],
              message: 'The pictures field is required in category MLB9198',
            }],
          }, { status: 400 });
        }
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/items' && request.method === 'POST') {
        publishAttempts++;
        sellerItemIds = ['MLB8889990001'];
        return Response.json({
          id: 'MLB8889990001',
          seller_id: Number(sellerId),
          status: 'active',
          category_id: 'MLB9198',
          price: 10,
          currency_id: 'BRL',
          available_quantity: 5,
          user_product_id: 'MLBU44556677',
          permalink: 'https://produto.mercadolivre.com.br/MLB-8889990001-item-de-teste-_JM',
        }, { status: 201 });
      }
      return Response.json({}, { status: 404 });
    };

    const pictureTransport = async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      if (url.origin === 'https://hub-public.example.com' && url.pathname.startsWith('/assets/omnihub-logo-')) {
        return new Response(realLogoBytes, { status: 200, headers: { 'Content-Type': 'image/png' } });
      }
      return new Response('Not Found', { status: 404 });
    };

    const store = new ConnectionCredentialStore(conn.db, cipher, {
      clientId: appId,
      clientSecret: 'meli-client-secret-test-value-ok',
      redirectUri: 'https://hub-public.example.com/api/oauth/meli/callback',
      publicHubUrl: 'https://hub-public.example.com',
      returnUrl: 'https://hub-public.example.com/connections',
      transport: meliTransport,
    });

    const baseOp = {
      workspaceId: setup.workspaceId,
      ownerId: setup.userId,
      connectionId: setup.connectionId,
      expectedSellerId: sellerId,
      sku: setup.sku,
      categoryId: 'MLB9198',
      attributes: [
        { id: 'BRAND', value_name: 'Genérica' },
        { id: 'MODEL', value_name: 'Item de Teste' },
        { id: 'EMPTY_GTIN_REASON', value_id: '17055160', value_name: 'O produto não tem código cadastrado' },
        { id: 'SELLER_SKU', value_name: setup.sku },
      ],
      dashboardDistDir: fileURLToPath(new URL('../../web-dashboard/dist', import.meta.url)),
      pictureTransport,
    };

    // 1. list-items inicial: nenhum item criado ainda
    const listBefore = await executeMeliListingOperatorAction(conn.db, store, {
      ...baseOp,
      action: 'list-items',
    }) as { hasExistingMatchingItem: boolean; selectedItem: unknown; items: unknown[] };
    expect(listBefore.hasExistingMatchingItem).toBe(false);
    expect(listBefore.selectedItem).toBeNull();
    expect(listBefore.items).toHaveLength(0);

    // 2. dry-run-publish sem imagem sinaliza missingPictures=true e provesOfficialAcceptance=false mesmo com missingRequiredAttributes=[]
    const dryRunNoPic = await executeMeliListingOperatorAction(conn.db, store, {
      ...baseOp,
      action: 'dry-run-publish',
    }) as {
      category: { missingRequiredAttributes: unknown[] };
      localReadiness: { provesOfficialAcceptance: boolean; missingPictures: boolean; readyForOfficialValidate: boolean };
    };
    expect(dryRunNoPic.category.missingRequiredAttributes).toEqual([]);
    expect(dryRunNoPic.localReadiness.provesOfficialAcceptance).toBe(false);
    expect(dryRunNoPic.localReadiness.missingPictures).toBe(true);
    expect(dryRunNoPic.localReadiness.readyForOfficialValidate).toBe(false);

    // 3. validate-publish sem imagem chama POST /items/validate e preserva status 400 + cause item.pictures.without_main (sem invalidar OAuth 401!)
    let errValidateNoPic: AdapterError | undefined;
    try {
      await executeMeliListingOperatorAction(conn.db, store, {
        ...baseOp,
        action: 'validate-publish',
      });
    } catch (e) {
      errValidateNoPic = e as AdapterError;
    }
    expect(errValidateNoPic).toBeInstanceOf(AdapterError);
    expect(errValidateNoPic!.status).toBe(400);
    expect(errValidateNoPic!.diagnostics?.causes[0]?.code).toBe('item.pictures.without_main');
    expect(JSON.stringify(errValidateNoPic!.diagnostics)).not.toContain('APP_USR-leaked-token');
    expect(validateAttempts).toBe(1);
    expect(publishAttempts).toBe(0);

    // Credencial continua CONNECTED / READY após erro 400 de validação
    const [credAfter400] = await conn.db.select().from(connectionCredentials).where(eq(connectionCredentials.connectionId, setup.connectionId));
    expect(credAfter400?.phase).toBe('READY');
    expect(credAfter400?.leaseToken).toBeNull();

    // 4. publish sem imagem é barrado localmente com 422 PICTURE_REQUIRED_BY_CATEGORY antes de qualquer POST /items
    await expect(
      executeMeliListingOperatorAction(conn.db, store, {
        ...baseOp,
        action: 'publish',
        confirmPublish: true,
      }),
    ).rejects.toMatchObject({ status: 422, code: 'PICTURE_REQUIRED_BY_CATEGORY' });
    expect(publishAttempts).toBe(0);

    // 5. validate-publish e publish com useAppTestPicture verificam o asset PNG real (1254x1254 >= 500x500), aprovam /items/validate (204) e publicam 1 item
    const validPlan = await executeMeliListingOperatorAction(conn.db, store, {
      ...baseOp,
      action: 'validate-publish',
      useAppTestPicture: true,
    }) as {
      pictureVerification: { width: number; height: number; meetsMinimum500x500: boolean };
      officialValidation: { valid: boolean; httpStatus: number };
    };
    expect(validPlan.pictureVerification.width).toBe(1254);
    expect(validPlan.pictureVerification.height).toBe(1254);
    expect(validPlan.pictureVerification.meetsMinimum500x500).toBe(true);
    expect(validPlan.officialValidation.valid).toBe(true);
    expect(validPlan.officialValidation.httpStatus).toBe(204);
    expect(publishAttempts).toBe(0);

    const publishedRes = await executeMeliListingOperatorAction(conn.db, store, {
      ...baseOp,
      action: 'publish',
      useAppTestPicture: true,
      confirmPublish: true,
    }) as {
      published: { id: string; modelUsed: string };
      inspected: { stockModel: string; sellerSku: string };
      recommendedSyncEnabled: string;
    };
    expect(publishedRes.published.id).toBe('MLB8889990001');
    expect(publishedRes.published.modelUsed).toBe('user_products_family_name');
    expect(publishedRes.inspected.stockModel).toBe('user_product_selling_address');
    expect(publishedRes.inspected.sellerSku).toBe(setup.sku);
    expect(publishedRes.recommendedSyncEnabled).toBe('Y');
    expect(publishAttempts).toBe(1);

    // 6. Nova chamada list-items detecta o item existente pelo SKU e bloqueia segunda tentativa de publish com 409 EXISTING_MELI_ITEM_FOUND (publishAttempts continua 1!)
    const listAfter = await executeMeliListingOperatorAction(conn.db, store, {
      ...baseOp,
      action: 'list-items',
    }) as { hasExistingMatchingItem: boolean; selectedItem: { id: string; sellerSku: string } };
    expect(listAfter.hasExistingMatchingItem).toBe(true);
    expect(listAfter.selectedItem.id).toBe('MLB8889990001');
    expect(listAfter.selectedItem.sellerSku).toBe(setup.sku);

    await expect(
      executeMeliListingOperatorAction(conn.db, store, {
        ...baseOp,
        action: 'publish',
        useAppTestPicture: true,
        confirmPublish: true,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'EXISTING_MELI_ITEM_FOUND' });
    expect(publishAttempts).toBe(1);

    // 7. bind-item recusa item pertencente a outro vendedor (403 ADAPTER_RESOURCE_MISMATCH) e ID sintético (422 SYNTHETIC_ITEM_FORBIDDEN)
    await expect(
      executeMeliListingOperatorAction(conn.db, store, {
        ...baseOp,
        action: 'bind-item',
        itemId: 'MLB9990009999',
      }),
    ).rejects.toMatchObject({ status: 403, code: 'ADAPTER_RESOURCE_MISMATCH' });

    await expect(
      executeMeliListingOperatorAction(conn.db, store, {
        ...baseOp,
        action: 'bind-item',
        itemId: 'MLB1234567890',
      }),
    ).rejects.toMatchObject({ status: 422, code: 'SYNTHETIC_ITEM_FORBIDDEN' });

    expect(await conn.db.select().from(spokeMappings).where(eq(spokeMappings.workspaceId, setup.workspaceId))).toHaveLength(0);

    // 8. bind-item vincula o anúncio verificado do próprio vendedor e reaplicação é idempotente (PRESERVED_EXISTING)
    const bind1 = await executeMeliListingOperatorAction(conn.db, store, {
      ...baseOp,
      action: 'bind-item',
      itemId: 'MLB8889990001',
    }) as { action: string; mapping: { externalItemId: string; syncEnabled: string } };
    expect(bind1.action).toBe('CREATED');
    expect(bind1.mapping.externalItemId).toBe('MLB8889990001');
    expect(bind1.mapping.syncEnabled).toBe('Y');

    const bind2 = await executeMeliListingOperatorAction(conn.db, store, {
      ...baseOp,
      action: 'bind-item',
      itemId: 'MLB8889990001',
    }) as { action: string };
    expect(bind2.action).toBe('PRESERVED_EXISTING');
  });

  test('TASK-018 (Ativação Custodiada e Avisos /items/validate): executeMeliListingOperatorAction permite validate-publish/publish com warnings-only (400 preservado, sem SkipValidate), diagnostica shipping not_specified e ativa item paused voluntário com idempotência e guardas de spoofing/moderação', async () => {
    const sellerId = '3840099222';
    const appId = '777888999';
    const setup = await seedProvisionedBusiness('act-warn', sellerId);

    const realDistLogoPath = fileURLToPath(new URL('../../web-dashboard/dist/assets/omnihub-logo-CX7a0rgN.png', import.meta.url));
    const realLogoBytes = new Uint8Array(await readFile(realDistLogoPath));

    let sellerItemIds: string[] = [];
    let validateScenario: 'warnings_only' | 'mixed_error_warning' | 'empty_causes_400' | 'unknown_cause_400' = 'warnings_only';
    let publishCalls = 0;
    let putItemCalls = 0;
    let itemStatus = 'paused';
    let itemSubStatus: string[] = [];
    let itemAvailableQty = 5;

    const meliTransport = async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      if (url.pathname === '/users/me') {
        return Response.json({
          id: Number(sellerId),
          site_id: 'MLB',
          tags: ['test_user', 'user_product_seller', 'normal'],
          status: {
            site_status: 'active',
            mercadoenvios: 'not_accepted',
            required_action: '',
            sell: { allow: true, codes: [] },
          },
        });
      }
      if (url.pathname === '/categories/MLB9198') {
        return Response.json({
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
        return Response.json([
          { id: 'BRAND', name: 'Marca', value_type: 'string', tags: { required: true, catalog_required: true } },
          { id: 'MODEL', name: 'Modelo', value_type: 'string', tags: { required: true, catalog_required: true } },
          { id: 'EMPTY_GTIN_REASON', name: 'Motivo de GTIN vazio', value_type: 'list', tags: { conditional_required: true } },
        ]);
      }
      if (url.pathname === `/users/${sellerId}/items/search`) {
        return Response.json({
          seller_id: sellerId,
          results: sellerItemIds,
          paging: { total: sellerItemIds.length, limit: 20, offset: 0 },
        });
      }
      if (url.pathname === '/items/MLB8889990002' && request.method === 'GET') {
        return Response.json({
          id: 'MLB8889990002',
          seller_id: Number(sellerId),
          family_name: 'Item de Teste - Por Favor, Não Ofertar',
          category_id: 'MLB9198',
          status: itemStatus,
          sub_status: itemSubStatus,
          tags: ['test_item', 'user_product_listing', 'good_quality_thumbnail'],
          channels: ['marketplace'],
          buying_mode: 'buy_it_now',
          listing_type_id: 'gold_special',
          condition: 'new',
          price: 10,
          currency_id: 'BRL',
          available_quantity: itemAvailableQty,
          sold_quantity: 0,
          user_product_id: 'MLBU44556678',
          pictures: [{ id: 'PIC-1' }],
          attributes: [{ id: 'SELLER_SKU', value_name: setup.sku }],
          shipping: {
            mode: 'not_specified',
            logistic_type: 'not_specified',
            local_pick_up: false,
            free_shipping: false,
            store_pick_up: false,
            tags: ['adoption_required'],
          },
        });
      }
      if (url.pathname === '/items/MLB8889990002' && request.method === 'PUT') {
        putItemCalls++;
        const body = await request.json() as Record<string, unknown>;
        expect(body).toEqual({ status: 'active' });
        itemStatus = 'active';
        itemSubStatus = [];
        return Response.json({
          id: 'MLB8889990002',
          seller_id: Number(sellerId),
          status: 'active',
          sub_status: [],
        });
      }
      if (url.pathname === '/user-products/MLBU44556678/stock') {
        return new Response(
          JSON.stringify({ id: 'MLBU44556678', user_id: Number(sellerId), locations: [{ type: 'selling_address', quantity: itemAvailableQty }] }),
          { status: 200, headers: { 'x-version': '4' } },
        );
      }
      if (url.pathname === '/items/MLB9990008888') {
        return Response.json({
          id: 'MLB9990008888',
          seller_id: 666666666,
          family_name: 'Item de Teste - Por Favor, Não Ofertar',
          category_id: 'MLB9198',
          status: 'paused',
          sub_status: [],
          price: 10,
          currency_id: 'BRL',
          available_quantity: 5,
        });
      }
      if (url.pathname === '/items/validate' && request.method === 'POST') {
        const shippingWarnings = [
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
        ];
        if (validateScenario === 'warnings_only') {
          return Response.json({
            message: 'Validation error',
            error: 'validation_error',
            status: 400,
            cause: shippingWarnings,
          }, { status: 400 });
        }
        if (validateScenario === 'mixed_error_warning') {
          return Response.json({
            message: 'Validation error',
            error: 'validation_error',
            status: 400,
            cause: [
              ...shippingWarnings,
              {
                department: 'items',
                cause_id: 145,
                type: 'error',
                code: 'item.pictures.without_main',
                references: ['item.pictures'],
                message: 'The pictures field is required',
              },
            ],
          }, { status: 400 });
        }
        if (validateScenario === 'empty_causes_400') {
          return Response.json({
            message: 'Validation error',
            error: 'validation_error',
            status: 400,
            cause: [],
          }, { status: 400 });
        }
        return Response.json({
          message: 'Validation error',
          error: 'validation_error',
          status: 400,
          cause: [{ department: 'shipping', cause_id: 9999, type: 'unknown_severity', code: 'shipping.unknown_rule' }],
        }, { status: 400 });
      }
      if (url.pathname === '/items' && request.method === 'POST') {
        publishCalls++;
        sellerItemIds = ['MLB8889990002'];
        return Response.json({
          id: 'MLB8889990002',
          seller_id: Number(sellerId),
          status: 'paused',
          category_id: 'MLB9198',
          price: 10,
          currency_id: 'BRL',
          available_quantity: 5,
          user_product_id: 'MLBU44556678',
          permalink: 'https://produto.mercadolivre.com.br/MLB-8889990002-item-de-teste-_JM',
        }, { status: 201 });
      }
      return Response.json({}, { status: 404 });
    };

    const pictureTransport = async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      if (url.origin === 'https://hub-public.example.com' && url.pathname.startsWith('/assets/omnihub-logo-')) {
        return new Response(realLogoBytes, { status: 200, headers: { 'Content-Type': 'image/png' } });
      }
      return new Response('Not Found', { status: 404 });
    };

    const store = new ConnectionCredentialStore(conn.db, cipher, {
      clientId: appId,
      clientSecret: 'meli-client-secret-test-value-ok',
      redirectUri: 'https://hub-public.example.com/api/oauth/meli/callback',
      publicHubUrl: 'https://hub-public.example.com',
      returnUrl: 'https://hub-public.example.com/connections',
      transport: meliTransport,
    });

    const baseOp = {
      workspaceId: setup.workspaceId,
      ownerId: setup.userId,
      connectionId: setup.connectionId,
      expectedSellerId: sellerId,
      sku: setup.sku,
      categoryId: 'MLB9198',
      shippingMode: 'me2' as const,
      attributes: [
        { id: 'BRAND', value_name: 'Genérica' },
        { id: 'MODEL', value_name: 'Item de Teste' },
        { id: 'EMPTY_GTIN_REASON', value_id: '17055160', value_name: 'O produto não tem código cadastrado' },
        { id: 'SELLER_SKU', value_name: setup.sku },
      ],
      dashboardDistDir: fileURLToPath(new URL('../../web-dashboard/dist', import.meta.url)),
      pictureTransport,
    };

    // 1. Mistura error+warning, 400 vazio e tipo unknown continuam bloqueando validate-publish e publish
    for (const badScenario of ['mixed_error_warning', 'empty_causes_400', 'unknown_cause_400'] as const) {
      validateScenario = badScenario;
      await expect(
        executeMeliListingOperatorAction(conn.db, store, {
          ...baseOp,
          action: 'validate-publish',
          useAppTestPicture: true,
        }),
      ).rejects.toMatchObject({ status: 400, code: 'MELI_HTTP_ERROR' });

      await expect(
        executeMeliListingOperatorAction(conn.db, store, {
          ...baseOp,
          action: 'publish',
          useAppTestPicture: true,
          confirmPublish: true,
        }),
      ).rejects.toMatchObject({ status: 400, code: 'MELI_HTTP_ERROR' });
      expect(publishCalls).toBe(0);
    }

    // 2. Com warnings-only (4053/4029), validate-publish preserva httpStatus=400 e causes, e publish sucede SEM exigir skipValidate!
    validateScenario = 'warnings_only';
    const validatedWarningsOnly = await executeMeliListingOperatorAction(conn.db, store, {
      ...baseOp,
      action: 'validate-publish',
      useAppTestPicture: true,
    }) as {
      officialValidation: {
        httpStatus: number;
        outcome: string;
        valid: boolean;
        canProceedToPublish: boolean;
        warningsOnly: boolean;
        warningsCount: number;
      };
      officialValidationWarnings: { code: string; type: string }[];
    };
    expect(validatedWarningsOnly.officialValidation.httpStatus).toBe(400);
    expect(validatedWarningsOnly.officialValidation.outcome).toBe('VALID_WITH_WARNINGS');
    expect(validatedWarningsOnly.officialValidation.valid).toBe(true);
    expect(validatedWarningsOnly.officialValidation.canProceedToPublish).toBe(true);
    expect(validatedWarningsOnly.officialValidation.warningsOnly).toBe(true);
    expect(validatedWarningsOnly.officialValidation.warningsCount).toBe(2);
    expect(validatedWarningsOnly.officialValidationWarnings.map(w => w.code)).toEqual([
      'shipping.lost_me1_by_user',
      'shipping.me2_adoption_mandatory',
    ]);

    const publishedWithWarnings = await executeMeliListingOperatorAction(conn.db, store, {
      ...baseOp,
      action: 'publish',
      useAppTestPicture: true,
      confirmPublish: true,
    }) as {
      officialValidation: { httpStatus: number; outcome: string; warningsOnly: boolean };
      officialValidationWarnings: { code: string }[];
      published: { id: string; status: string };
      inspected: { status: string; shippingMode: string; shippingTags: string[]; stateDiagnosis: { category: string; irAddressReadiness: string } };
    };
    expect(publishCalls).toBe(1);
    expect(publishedWithWarnings.officialValidation.httpStatus).toBe(400);
    expect(publishedWithWarnings.officialValidation.outcome).toBe('VALID_WITH_WARNINGS');
    expect(publishedWithWarnings.officialValidation.warningsOnly).toBe(true);
    expect(publishedWithWarnings.published.id).toBe('MLB8889990002');
    expect(publishedWithWarnings.inspected.status).toBe('paused');
    expect(publishedWithWarnings.inspected.shippingMode).toBe('not_specified');
    expect(publishedWithWarnings.inspected.shippingTags).toEqual(['adoption_required']);
    expect(publishedWithWarnings.inspected.stateDiagnosis.category).toBe('PAUSED_VOLUNTARY');
    expect(publishedWithWarnings.inspected.stateDiagnosis.irAddressReadiness).toBe('NOT_SPECIFIED_RISK_NO_RECEIVER_ADDRESS');

    // 3. Vincula o anúncio e inspeciona diagnóstico detalhado
    await executeMeliListingOperatorAction(conn.db, store, {
      ...baseOp,
      action: 'bind-item',
      itemId: 'MLB8889990002',
    });

    const inspectOut = await executeMeliListingOperatorAction(conn.db, store, {
      ...baseOp,
      action: 'inspect-item',
      itemId: 'MLB8889990002',
    }) as {
      stateDiagnosis: { category: string; canActivate: boolean };
      shippingAndIrDiagnosis: {
        itemShippingMode: string;
        sellerMercadoEnviosStatus: string;
        irAddressReadiness: string;
        requiresSellerPanelForMe2: boolean;
      };
      boundMapping: { externalItemId: string; syncEnabled: string } | null;
    };
    expect(inspectOut.stateDiagnosis.category).toBe('PAUSED_VOLUNTARY');
    expect(inspectOut.stateDiagnosis.canActivate).toBe(true);
    expect(inspectOut.shippingAndIrDiagnosis).toMatchObject({
      itemShippingMode: 'not_specified',
      sellerMercadoEnviosStatus: 'not_accepted',
      irAddressReadiness: 'NOT_SPECIFIED_RISK_NO_RECEIVER_ADDRESS',
      requiresSellerPanelForMe2: true,
    });
    expect(inspectOut.boundMapping?.externalItemId).toBe('MLB8889990002');

    // 4. Guardas de activate: exige confirmActivate, recusa ID sintético, outro vendedor, under_review e bloqueio
    await expect(
      executeMeliListingOperatorAction(conn.db, store, {
        ...baseOp,
        action: 'activate',
        itemId: 'MLB8889990002',
      }),
    ).rejects.toMatchObject({ status: 422, code: 'CONFIRMATION_REQUIRED' });

    await expect(
      executeMeliListingOperatorAction(conn.db, store, {
        ...baseOp,
        action: 'activate',
        itemId: 'MLB1234567890',
        confirmActivate: true,
      }),
    ).rejects.toMatchObject({ status: 422, code: 'SYNTHETIC_ITEM_FORBIDDEN' });

    await expect(
      executeMeliListingOperatorAction(conn.db, store, {
        ...baseOp,
        action: 'activate',
        itemId: 'MLB9990008888',
        allowExistingMapping: true,
        confirmActivate: true,
      }),
    ).rejects.toMatchObject({ status: 403, code: 'ADAPTER_RESOURCE_MISMATCH' });

    itemSubStatus = ['picture_downloading_pending'];
    await expect(
      executeMeliListingOperatorAction(conn.db, store, {
        ...baseOp,
        action: 'activate',
        itemId: 'MLB8889990002',
        confirmActivate: true,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'MELI_ITEM_UNDER_REVIEW' });
    expect(putItemCalls).toBe(0);

    itemSubStatus = ['forbidden'];
    await expect(
      executeMeliListingOperatorAction(conn.db, store, {
        ...baseOp,
        action: 'activate',
        itemId: 'MLB8889990002',
        confirmActivate: true,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'MELI_ITEM_BLOCKED_OR_MODERATED' });
    expect(putItemCalls).toBe(0);

    // 5. Ativa item paused voluntário (1 PUT + releitura) e confirma idempotência quando já active (0 novos PUTs)
    itemSubStatus = [];
    const act1 = await executeMeliListingOperatorAction(conn.db, store, {
      ...baseOp,
      action: 'activate',
      itemId: 'MLB8889990002',
      confirmActivate: true,
    }) as {
      activation: { action: string; putExecuted: boolean; previousStatus: string; currentStatus: string };
    };
    expect(putItemCalls).toBe(1);
    expect(act1.activation).toMatchObject({
      action: 'ACTIVATED',
      putExecuted: true,
      previousStatus: 'paused',
      currentStatus: 'active',
    });

    const act2 = await executeMeliListingOperatorAction(conn.db, store, {
      ...baseOp,
      action: 'activate',
      itemId: 'MLB8889990002',
      confirmActivate: true,
    }) as {
      activation: { action: string; putExecuted: boolean; previousStatus: string; currentStatus: string };
    };
    expect(putItemCalls).toBe(1);
    expect(act2.activation).toMatchObject({
      action: 'ALREADY_ACTIVE',
      putExecuted: false,
      previousStatus: 'active',
      currentStatus: 'active',
    });
  });
});
