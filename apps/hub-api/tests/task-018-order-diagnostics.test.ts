import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { SignJWT } from 'jose';
import {
  authSessions,
  canonicalOrders,
  connectionCredentials,
  connections,
  createDatabase,
  erpAttempts,
  erpDispatches,
  erpDestinations,
  inventoryLedger,
  pipelineJobs,
  products,
  spokeMappings,
  users,
  workspaces,
} from '@omnihub/database';
import { requireTestDatabaseUrl } from '@omnihub/database/testing';
import type { MeliTokens } from '@omnihub/marketplace-adapters';
import enriched from '../../../packages/marketplace-adapters/tests/fixtures/meli-order-enriched.json';
import noShipping403 from '../../../packages/marketplace-adapters/tests/fixtures/meli-order-no-shipping-403.json';
import { createMockErp } from '../../mock-erp/src/app';
import { createApp } from '../src/app';
import type { ErpTargetBinding } from '../src/config/runtime';
import { loadSecurityEnv } from '../src/config/security';
import { AuthService } from '../src/plugins/auth';
import { applyBusinessProvisioning, DEFAULT_TASK018_SCENARIO } from '../src/services/business-provisioning.service';
import { ConnectionCredentialStore, type ConnectionSettings } from '../src/services/connection-credentials';
import { ConnectionRuntime } from '../src/services/connection-runtime';
import { ConnectionsService } from '../src/services/connections.service';
import { CredentialCipher } from '../src/services/credential-cipher';
import { executeMeliListingOperatorAction } from '../src/services/meli-listing-ops.service';
import { testDatabaseUrl } from './helpers';

const origin = 'https://hub-diag-test.example.invalid';
const security = loadSecurityEnv({
  NODE_ENV: 'development',
  PUBLIC_HUB_URL: origin,
  CORS_ORIGINS: origin,
  JWT_SECRET: 'task018-order-diag-jwt-secret-32-chars-ok',
  CLOUDFLARE_TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA',
});
const meliSettings: ConnectionSettings = {
  clientId: '777888999',
  clientSecret: 'task018-synthetic-meli-client-secret',
  redirectUri: `${origin}/api/oauth/meli/callback`,
  publicHubUrl: origin,
  returnUrl: `${origin}/connections`,
};
const cipher = new CredentialCipher('v1', new Map([['v1', randomBytes(32)]]));
const migrationsDir = fileURLToPath(new URL('../../../packages/database/drizzle', import.meta.url));

describe.skipIf(!testDatabaseUrl)('TASK-018 — Diagnóstico seguro de pedido oficial (403 PolicyAgent / ADAPTER_ENRICHMENT_REQUIRED / retomada idempotente)', () => {
  let conn: ReturnType<typeof createDatabase>;
  const createdUsers: string[] = [];
  const createdWorkspaces: string[] = [];

  beforeAll(async () => {
    conn = createDatabase(requireTestDatabaseUrl(testDatabaseUrl!, process.env.DATABASE_URL), 10);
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

  async function seedAccount(tag: string, sellerId: string) {
    const suffix = crypto.randomUUID().slice(0, 8);
    const [user] = await conn.db.insert(users).values({
      name: `Operador ${tag}`,
      email: `diag-${tag}-${suffix}@example.invalid`,
      passwordHash: 'argon2id-test-hash-not-used-for-login',
    }).returning();
    createdUsers.push(user!.id);

    const [workspace] = await conn.db.insert(workspaces).values({
      ownerId: user!.id,
      kind: 'ACCOUNT',
      name: `Negócio ${tag} ${suffix}`,
    }).returning();
    createdWorkspaces.push(workspace!.id);

    const [connection] = await conn.db.insert(connections).values({
      workspaceId: workspace!.id,
      platform: 'MERCADO_LIVRE',
      transportMode: 'OFFICIAL_TEST_USER',
      state: 'ACTIVE',
      credentialState: 'CONNECTED',
      name: `Loja Oficial ${tag}`,
      externalAccountId: sellerId,
    }).returning();

    const tokens: MeliTokens = {
      accessToken: `APP_USR-synthetic-access-${tag}-${suffix}`,
      refreshToken: `TG-synthetic-refresh-${tag}-${suffix}`,
      userId: sellerId,
      expiresAt: Date.now() + 3_600_000,
    };
    const envelope = cipher.seal(tokens, {
      workspaceId: workspace!.id,
      connectionId: connection!.id,
      appId: meliSettings.clientId,
      purpose: 'tokens',
    });
    await conn.db.insert(connectionCredentials).values({
      connectionId: connection!.id,
      workspaceId: workspace!.id,
      appId: meliSettings.clientId,
      envelope,
      phase: 'READY',
    });

    const erpDestinationId = crypto.randomUUID();
    const configKey = `MELI-DIAG-${tag.toUpperCase()}-${suffix}`;
    const endpointOrigin = `http://mock-erp-diag-${tag}-${suffix}:3002`;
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

    const now = Math.floor(Date.now() / 1000);
    const sid = Bun.randomUUIDv7();
    await conn.db.insert(authSessions).values({
      id: sid,
      userId: user!.id,
      issuedAt: new Date(now * 1000),
      expiresAt: new Date((now + 3600) * 1000),
    });
    const jwt = await new SignJWT({ sid })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(user!.id)
      .setIssuer(security.issuer)
      .setAudience(security.audience)
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .sign(new TextEncoder().encode(security.jwtSecret));
    const cookie = `omnihub_session=${jwt}`;
    const session = await new AuthService(conn.db, security).authenticate(new Request(origin, { headers: { cookie } }));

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
      cookie,
      csrf: session.account.csrfToken,
    };
  }

  test('403 PolicyAgent -> MELI_HTTP_ERROR com diagnóstico seguro + rawSnapshot sem PII, anti-bypass, ADAPTER_ENRICHMENT_REQUIRED pós-liberação, retomada idempotente 4/0/4 e inspect-order', async () => {
    const prevAllowed = process.env.ERP_ALLOWED_ORIGINS;
    const sellerId = '930000101';
    const otherSellerId = '930000102';
    const biz = await seedAccount('main', sellerId);
    const otherBiz = await seedAccount('other', otherSellerId);
    process.env.ERP_ALLOWED_ORIGINS = `${biz.endpointOrigin},${otherBiz.endpointOrigin}`;

    try {
      const realItemId = 'MLB5575700001';
      const externalOrderId = String(noShipping403.order.id);
      const foreignOrderId = '2000000000000098';
      const stockSyncCalls: { quantity: number; version: string | null }[] = [];

      // Estado simulado evolutivo do provedor ML:
      // 1) 'billing_403_no_shipping': espelho exato do caso real (GET /orders/:id 200 sem shipping/email + /billing-info 403 PA_UNAUTHORIZED_RESULT_FROM_POLICIES)
      // 2) 'billing_403_full_fields': mesmo com endereço+email presentes, 403 em /billing-info NÃO pode virar bypass!
      // 3) 'billing_200_no_shipping': após liberar faturamento no DevCenter, pedido no_shipping ainda falha honestamente com ADAPTER_ENRICHMENT_REQUIRED
      // 4) 'full_authorized': pedido autorizado com /shipments/:id + /billing-info 200 + email conclui ciclo completo 5/0/5 -> 5/1/4 -> 4/0/4
      let mode: 'billing_403_no_shipping' | 'billing_403_full_fields' | 'billing_200_no_shipping' | 'full_authorized' = 'billing_403_no_shipping';

      const meliTransport = async (request: Request): Promise<Response> => {
        const url = new URL(request.url);
        if (url.pathname === '/users/me') {
          return Response.json({ id: Number(sellerId), site_id: 'MLB', tags: ['test_user', 'user_product_seller'] });
        }
        if (url.pathname === `/users/${sellerId}/applications/${meliSettings.clientId}`) {
          return Response.json({
            user_id: Number(sellerId),
            app_id: Number(meliSettings.clientId),
            scopes: ['read', 'write', 'offline_access', 'urn:ml:mktp:orders-shipments:/read-only'],
          });
        }
        if (url.pathname === `/orders/${foreignOrderId}`) {
          return Response.json({ ...noShipping403.order, id: foreignOrderId, seller: { id: Number(otherSellerId) } });
        }
        if (url.pathname === `/orders/${externalOrderId}`) {
          const baseOrder = {
            ...noShipping403.order,
            seller: { id: Number(sellerId) },
            order_items: [{
              ...noShipping403.order.order_items[0]!,
              item: {
                ...noShipping403.order.order_items[0]!.item,
                id: realItemId,
              },
            }],
          };
          if (mode === 'billing_403_full_fields' || mode === 'full_authorized') {
            return Response.json({
              ...baseOrder,
              buyer: {
                ...baseOrder.buyer,
                email: 'comprador.oficial.sintetico@example.invalid',
              },
              shipping: { id: '800000001' },
            });
          }
          return Response.json(baseOrder);
        }
        if (url.pathname === '/shipments/800000001') {
          return Response.json(enriched.shipment);
        }
        if (url.pathname === `/orders/billing-info/MLB/${noShipping403.order.buyer.billing_info.id}`) {
          if (mode === 'billing_403_no_shipping' || mode === 'billing_403_full_fields') {
            return Response.json(noShipping403.billingInfoForbidden.body, { status: 403 });
          }
          return Response.json({
            ...noShipping403.billingInfoAuthorized,
            seller: { cust_id: Number(sellerId) },
          });
        }
        if (url.pathname === `/items/${realItemId}` && request.method === 'GET') {
          return Response.json({ id: realItemId, seller_id: Number(sellerId), user_product_id: 'MLBU112233' });
        }
        if (url.pathname === `/items/${realItemId}` && request.method === 'PUT') {
          return Response.json({ message: 'Use user-products endpoint' }, { status: 400 });
        }
        if (url.pathname === '/user-products/MLBU112233/stock' && request.method === 'GET') {
          return new Response(JSON.stringify({
            id: 'MLBU112233',
            user_id: Number(sellerId),
            locations: [{ type: 'selling_address', quantity: 5 }],
          }), { status: 200, headers: { 'x-version': '11' } });
        }
        if (url.pathname === '/user-products/MLBU112233/stock/type/selling_address' && request.method === 'PUT') {
          const body = await request.json() as { quantity: number };
          stockSyncCalls.push({ quantity: body.quantity, version: request.headers.get('x-version') });
          return Response.json({}, { status: 200 });
        }
        return Response.json({}, { status: 404 });
      };

      await conn.db.insert(spokeMappings).values({
        workspaceId: biz.workspaceId,
        connectionId: biz.connectionId,
        productId: biz.productId,
        marketplace: 'MERCADO_LIVRE',
        externalItemId: realItemId,
        externalVariantId: '',
        externalSku: biz.sku,
        syncEnabled: 'Y',
      });

      const store = new ConnectionCredentialStore(conn.db, cipher, { ...meliSettings, transport: meliTransport });
      const pipelines: ConstructorParameters<typeof ConnectionRuntime>[2] = [];
      const connectionRuntime = new ConnectionRuntime(conn.db, new ConnectionsService(conn.db, store), pipelines, [biz.target, otherBiz.target]);
      await connectionRuntime.reconcile();

      const app = createApp({
        db: conn.db,
        corsOrigins: [origin],
        security,
        siteverifyFetch: async () => Response.json({ success: true, hostname: 'example.com' }),
        runtime: {
          adminToken: 'hub-operator-token-min-32-chars-diag-ok',
          webhookSecret: '',
          erpUrl: biz.endpointOrigin,
          mockAdminToken: '',
          pipelines,
          erpTargets: [biz.target, otherBiz.target],
          connectionRuntime,
        },
      });

      const officialPipeline = pipelines.find(p => p.context.connectionId === biz.connectionId)!;

      // 1. Notificação oficial com estado real: GET /orders/:id 200 + GET /orders/billing-info/MLB/:id 403 PA_UNAUTHORIZED_RESULT_FROM_POLICIES
      const webhookRes = await app.handle(new Request(`${origin}/api/webhooks/meli`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          topic: 'orders_v2',
          resource: `/orders/${externalOrderId}`,
          user_id: Number(sellerId),
          application_id: Number(meliSettings.clientId),
          sent: '2026-11-18T07:51:04.000Z',
        }),
      }));
      expect(webhookRes.status).toBe(200);
      const { processingId: job1Id } = await webhookRes.json() as { accepted: boolean; processingId: string };

      expect(await officialPipeline.runOnce()).toBe(true);

      const [job1] = await conn.db.select().from(pipelineJobs).where(eq(pipelineJobs.id, job1Id));
      expect(job1!.state).toBe('FAILED');
      expect(job1!.outcome).toBe('REJECTED');
      expect(job1!.errorCode).toBe('MELI_HTTP_ERROR');

      // OAuth credentials NÃO são invalidadas por 403 PolicyAgent (só 401 invalida!)
      const [connAfter403] = await conn.db.select().from(connections).where(eq(connections.id, biz.connectionId));
      expect(connAfter403!.credentialState).toBe('CONNECTED');
      const [credAfter403] = await conn.db.select().from(connectionCredentials).where(eq(connectionCredentials.connectionId, biz.connectionId));
      expect(credAfter403!.phase).toBe('READY');

      // Saldo permanece 5/0/5 e zero pedidos canônicos
      const [prodAfter403] = await conn.db.select().from(products).where(eq(products.id, biz.productId));
      expect(prodAfter403).toMatchObject({ currentStock: 5, reservedStock: 0, safetyStock: 0 });
      expect(await conn.db.select().from(canonicalOrders).where(eq(canonicalOrders.workspaceId, biz.workspaceId))).toHaveLength(0);

      // Rotas autenticadas expõem diagnóstico sanitizado sem vazar PII ou tokens; outro workspace recebe 404
      const listRes = await app.handle(new Request(`${origin}/api/v1/dashboard/processings`, { headers: { Cookie: biz.cookie } }));
      expect(listRes.status).toBe(200);
      const listJson = await listRes.json() as { data: { id: string; errorCode: string; diagnostics: { httpStatus: number; logicalEndpoint: string; externalCode: string; blockedBy: string } | null }[] };
      expect(listJson.data[0]?.id).toBe(job1Id);
      expect(listJson.data[0]?.diagnostics).toMatchObject({
        httpStatus: 403,
        logicalEndpoint: '/orders/billing-info/MLB/:id',
        externalCode: 'PA_UNAUTHORIZED_RESULT_FROM_POLICIES',
        blockedBy: 'PolicyAgent',
      });

      const traceRes = await app.handle(new Request(`${origin}/api/v1/dashboard/processings/${job1Id}`, { headers: { Cookie: biz.cookie } }));
      expect(traceRes.status).toBe(200);
      const traceText = await traceRes.text();
      expect(traceText).not.toContain('APP_USR-synthetic-access');
      expect(traceText).not.toContain('TG-synthetic-refresh');
      const traceJson = JSON.parse(traceText) as {
        errorCode: string;
        diagnostics: { httpStatus: number; logicalEndpoint: string; externalCode: string; blockedBy: string; causes: { code: string }[] };
        snapshots: { raw: { order: { id: unknown; buyer: { redacted: boolean }; seller: { redacted: boolean }; shipping: { redacted: boolean } }; diagnostics: { externalCode: string } } };
      };
      expect(traceJson.errorCode).toBe('MELI_HTTP_ERROR');
      expect(traceJson.diagnostics.httpStatus).toBe(403);
      expect(traceJson.diagnostics.logicalEndpoint).toBe('/orders/billing-info/MLB/:id');
      expect(traceJson.diagnostics.externalCode).toBe('PA_UNAUTHORIZED_RESULT_FROM_POLICIES');
      expect(traceJson.diagnostics.blockedBy).toBe('PolicyAgent');
      expect(traceJson.diagnostics.causes.map(c => c.code)).toEqual([
        'billing_info.http_403_forbidden',
        'shipping.no_shipping_address_in_order',
        'customer.document_number_missing',
        'customer.email_missing',
      ]);
      expect(traceJson.snapshots.raw.order.buyer).toEqual({ redacted: true });
      expect(traceJson.snapshots.raw.order.seller).toEqual({ redacted: true });
      expect(traceJson.snapshots.raw.order.shipping).toEqual({ redacted: true });
      expect(traceJson.snapshots.raw.diagnostics.externalCode).toBe('PA_UNAUTHORIZED_RESULT_FROM_POLICIES');

      const foreignTrace = await app.handle(new Request(`${origin}/api/v1/dashboard/processings/${job1Id}`, { headers: { Cookie: otherBiz.cookie } }));
      expect(foreignTrace.status).toBe(404);

      // Ação custodiada inspect-order via ConnectionCredentialStore confirma o diagnóstico 403 e recusa pedido de outro vendedor
      const insp403 = await executeMeliListingOperatorAction(conn.db, store, {
        action: 'inspect-order',
        workspaceId: biz.workspaceId,
        ownerId: biz.userId,
        connectionId: biz.connectionId,
        expectedSellerId: sellerId,
        orderId: externalOrderId,
      }) as {
        orderInspection: {
          billingInfoProbe: { httpStatus: number; ok: boolean };
          applicationScopes: string[];
          irReadiness: { readyForDirectCanonicalIr: boolean; missingCanonicalFields: string[] };
        };
        hubOrders: unknown[];
        hubJobs: { id: string; errorCode: string }[];
      };
      expect(insp403.orderInspection.billingInfoProbe.httpStatus).toBe(403);
      expect(insp403.orderInspection.billingInfoProbe.ok).toBe(false);
      expect(insp403.orderInspection.applicationScopes).toContain('urn:ml:mktp:orders-shipments:/read-only');
      expect(insp403.orderInspection.irReadiness.readyForDirectCanonicalIr).toBe(false);
      expect(insp403.hubOrders).toHaveLength(0);
      expect(insp403.hubJobs[0]?.id).toBe(job1Id);

      await expect(executeMeliListingOperatorAction(conn.db, store, {
        action: 'inspect-order',
        workspaceId: biz.workspaceId,
        ownerId: biz.userId,
        connectionId: biz.connectionId,
        expectedSellerId: sellerId,
        orderId: foreignOrderId,
      })).rejects.toMatchObject({ status: 403, code: 'ADAPTER_RESOURCE_MISMATCH' });

      // Helper para solicitar retry autenticado no navegador (Origin + CSRF + Turnstile)
      const browserRetry = async (targetJobId: string) => {
        const res = await app.handle(new Request(`${origin}/api/v1/dashboard/processings/${targetJobId}/retry`, {
          method: 'POST',
          headers: {
            Origin: origin,
            Cookie: biz.cookie,
            'X-CSRF-Token': biz.csrf,
            'X-Turnstile-Token': 'XXXX.DUMMY.TOKEN.XXXX',
          },
        }));
        expect(res.status).toBe(200);
        return (await res.json()) as { processingId: string; retryOf: string };
      };

      // 2. Anti-bypass no pipeline: mesmo com shipping + email presentes, 403 em /billing-info continua falhando com MELI_HTTP_ERROR
      mode = 'billing_403_full_fields';
      const retryAntiBypass = await browserRetry(job1Id);
      expect(await officialPipeline.runOnce()).toBe(true);
      const [jobAntiBypass] = await conn.db.select().from(pipelineJobs).where(eq(pipelineJobs.id, retryAntiBypass.processingId));
      expect(jobAntiBypass!.state).toBe('FAILED');
      expect(jobAntiBypass!.errorCode).toBe('MELI_HTTP_ERROR');
      expect(await conn.db.select().from(canonicalOrders).where(eq(canonicalOrders.workspaceId, biz.workspaceId))).toHaveLength(0);

      // 3. Após permissão DevCenter liberada (billing-info 200), pedido sem shipping/email falha honestamente com ADAPTER_ENRICHMENT_REQUIRED
      mode = 'billing_200_no_shipping';
      const retryAfterGrant = await browserRetry(retryAntiBypass.processingId);
      expect(await officialPipeline.runOnce()).toBe(true);
      const [jobNoShip] = await conn.db.select().from(pipelineJobs).where(eq(pipelineJobs.id, retryAfterGrant.processingId));
      expect(jobNoShip!.state).toBe('FAILED');
      expect(jobNoShip!.errorCode).toBe('ADAPTER_ENRICHMENT_REQUIRED');

      const traceNoShip = await (await app.handle(new Request(`${origin}/api/v1/dashboard/processings/${retryAfterGrant.processingId}`, {
        headers: { Cookie: biz.cookie },
      }))).json() as { diagnostics: { httpStatus: number; causes: { code: string }[] } };
      expect(traceNoShip.diagnostics.httpStatus).toBe(422);
      expect(traceNoShip.diagnostics.causes.map(c => c.code)).toEqual([
        'shipping.no_shipping_address_in_order',
        'customer.email_missing',
      ]);

      // 4. Quando o pedido autorizado completo (shipment + billing-info 200 + email) é reprocessado via retry,
      // conclui todo o ciclo 5/0/5 -> 5/1/4 -> 4/0/4 sem duplicidade, preservando histórico dos retries anteriores!
      mode = 'full_authorized';
      const retrySuccess = await browserRetry(retryAfterGrant.processingId);
      expect(await officialPipeline.runOnce()).toBe(true);

      const [jobOk] = await conn.db.select().from(pipelineJobs).where(eq(pipelineJobs.id, retrySuccess.processingId));
      expect(jobOk!.state).toBe('SUCCEEDED');
      expect(jobOk!.outcome).toBe('CREATED');

      // Jobs anteriores permanecem preservados em FAILED
      const [job1Preserved] = await conn.db.select().from(pipelineJobs).where(eq(pipelineJobs.id, job1Id));
      expect(job1Preserved!.state).toBe('FAILED');

      const [finalProd] = await conn.db.select().from(products).where(eq(products.id, biz.productId));
      expect(finalProd).toMatchObject({ currentStock: 4, reservedStock: 0, safetyStock: 0 });

      const orders = await conn.db.select().from(canonicalOrders).where(eq(canonicalOrders.workspaceId, biz.workspaceId));
      expect(orders).toHaveLength(1);
      expect(orders[0]!.externalOrderId).toBe(externalOrderId);
      expect(orders[0]!.status).toBe('INVOICED');

      const ledger = await conn.db.select().from(inventoryLedger)
        .where(eq(inventoryLedger.productId, biz.productId))
        .orderBy(asc(inventoryLedger.timestamp), asc(inventoryLedger.id));
      expect(ledger.map(l => ({ reason: l.reason, delta: l.delta, availableAfter: l.availableAfter }))).toEqual([
        { reason: 'MANUAL_ADJUST', delta: 5, availableAfter: 5 },
        { reason: 'SALE', delta: -1, availableAfter: 4 },
        { reason: 'FULFILLMENT', delta: 0, availableAfter: 4 },
      ]);

      const [dispatch] = await conn.db.select().from(erpDispatches).where(eq(erpDispatches.orderId, orders[0]!.id));
      expect(dispatch!.state).toBe('CONFIRMED');
      expect(dispatch!.protocol).toMatch(/^FAT-/);
      expect(stockSyncCalls.some(c => c.quantity === 4 && c.version === '11')).toBe(true);

      // Reentrega / retry de outro job antigo falho para o MESMO externalOrderId resulta em DUPLICATE sem nova baixa!
      const dupRetry = await browserRetry(job1Id);
      expect(await officialPipeline.runOnce()).toBe(true);
      const [dupJob] = await conn.db.select().from(pipelineJobs).where(eq(pipelineJobs.id, dupRetry.processingId));
      expect(dupJob!.state).toBe('SUCCEEDED');
      expect(dupJob!.outcome).toBe('DUPLICATE');

      const [prodAfterDup] = await conn.db.select().from(products).where(eq(products.id, biz.productId));
      expect(prodAfterDup).toMatchObject({ currentStock: 4, reservedStock: 0 });
      expect(await conn.db.select().from(canonicalOrders).where(eq(canonicalOrders.workspaceId, biz.workspaceId))).toHaveLength(1);
      expect(biz.sku).toBe(DEFAULT_TASK018_SCENARIO.product.sku);
    } finally {
      if (prevAllowed === undefined) delete process.env.ERP_ALLOWED_ORIGINS;
      else process.env.ERP_ALLOWED_ORIGINS = prevAllowed;
    }
  });
});
