import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { SignJWT } from 'jose';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { fileURLToPath } from 'node:url';
import {
  authSessions,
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
import type { MeliTokens } from '@omnihub/marketplace-adapters';
import enriched from '../../../packages/marketplace-adapters/tests/fixtures/meli-order-enriched.json';
import { createMockErp } from '../../mock-erp/src/app';
import { createApp } from '../src/app';
import type { ErpTargetBinding } from '../src/config/runtime';
import { loadSecurityEnv } from '../src/config/security';
import { AuthService } from '../src/plugins/auth';
import {
  applyBusinessProvisioning,
  DEFAULT_TASK018_SCENARIO,
  inspectHubErpCoherence,
  mergeAllowedOriginsSetting,
  mergeErpTargetRegistry,
  planBusinessProvisioning,
} from '../src/services/business-provisioning.service';
import { ConnectionCredentialStore, type ConnectionSettings } from '../src/services/connection-credentials';
import { ConnectionRuntime } from '../src/services/connection-runtime';
import { ConnectionsService } from '../src/services/connections.service';
import { CredentialCipher } from '../src/services/credential-cipher';
import { testDatabaseUrl } from './helpers';

const origin = 'https://hub-test-origin.example.invalid';
const security = loadSecurityEnv({
  NODE_ENV: 'development',
  PUBLIC_HUB_URL: origin,
  CORS_ORIGINS: origin,
  JWT_SECRET: 'task018-jwt-secret-min-32-chars-isolated-test',
  CLOUDFLARE_TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA',
});
const meliSettings: ConnectionSettings = {
  clientId: '777888999',
  clientSecret: 'task018-synthetic-meli-client-secret',
  redirectUri: `${origin}/api/oauth/meli/callback`,
  publicHubUrl: origin,
  returnUrl: `${origin}/connections`,
};
const keyBytes = randomBytes(32);
const cipher = new CredentialCipher('v1', new Map([['v1', keyBytes]]));
const adminTokenDemo = 'task018-demo-erp-admin-token-min-32-chars!!';
const hmacSecretDemo = 'task018-demo-erp-hmac-secret-min-32-chars!!';
const adminTokenMeli = 'task018-meli-erp-admin-token-min-32-chars!!';
const hmacSecretMeli = 'task018-meli-erp-hmac-secret-min-32-chars!!';

describe('TASK-018 — Registro privado de destinos ERP e origens permitidas (unitário)', () => {
  const demoTarget: ErpTargetBinding = {
    workspaceId: '019a0000-0000-7000-8000-000000000001',
    erpDestinationId: '019a0000-0000-7000-8000-000000000002',
    configKey: 'TASK015-MOCK',
    url: 'http://mock-erp:3002',
    adminToken: adminTokenDemo,
    webhookSecret: hmacSecretDemo,
  };
  const meliTarget: ErpTargetBinding = {
    workspaceId: '019a0000-0000-7000-8000-000000000011',
    erpDestinationId: '019a0000-0000-7000-8000-000000000012',
    configKey: 'MELI-DEDICATED-MOCK',
    url: 'http://mock-erp-meli:3002',
    adminToken: adminTokenMeli,
    webhookSecret: hmacSecretMeli,
  };
  const allowed = 'http://mock-erp:3002,http://mock-erp-meli:3002';

  test('mergeAllowedOriginsSetting preserva mock-erp existente e é idempotente', () => {
    const first = mergeAllowedOriginsSetting('http://mock-erp:3002', 'http://mock-erp-meli:3002');
    expect(first).toEqual({ changed: true, value: 'http://mock-erp:3002,http://mock-erp-meli:3002' });
    const repeat = mergeAllowedOriginsSetting(first.value, 'http://mock-erp-meli:3002');
    expect(repeat).toEqual({ changed: false, value: first.value });
  });

  test('mergeErpTargetRegistry preserva destino da demo, é idempotente na repetição e bloqueia colisão/reuso', () => {
    const merged = mergeErpTargetRegistry([demoTarget], meliTarget, allowed);
    expect(merged.changed).toBe(true);
    expect(merged.preservedOtherCount).toBe(1);
    expect(merged.targets).toHaveLength(2);
    expect(merged.targets[0]).toEqual(demoTarget);

    // Reexecução idêntica não altera nem sobrescreve
    const repeated = mergeErpTargetRegistry(merged.targets, meliTarget, allowed);
    expect(repeated.changed).toBe(false);
    expect(repeated.preservedOtherCount).toBe(1);
    expect(repeated.targets).toEqual(merged.targets);

    // Proibido compartilhar endpoint, segredo HMAC, token admin ou configKey da demo
    expect(() => mergeErpTargetRegistry([demoTarget], { ...meliTarget, url: 'http://mock-erp:3002' }, allowed)).toThrow();
    expect(() => mergeErpTargetRegistry([demoTarget], { ...meliTarget, configKey: 'TASK015-MOCK' }, allowed)).toThrow();
    expect(() => mergeErpTargetRegistry([demoTarget], { ...meliTarget, webhookSecret: hmacSecretDemo }, allowed)).toThrow();
    expect(() => mergeErpTargetRegistry([demoTarget], { ...meliTarget, adminToken: adminTokenDemo }, allowed)).toThrow();
    expect(() => mergeErpTargetRegistry(merged.targets, { ...meliTarget, configKey: 'CHANGED-KEY' }, allowed)).toThrow();
  });
});

describe.skipIf(!testDatabaseUrl)('TASK-018 — Provisionador idempotente, ERP dedicado e primeiro ciclo oficial Mercado Livre', () => {
  let conn: ReturnType<typeof createDatabase>;
  const createdUsers: string[] = [];
  const createdWorkspaces: string[] = [];

  beforeAll(async () => {
    conn = createDatabase(requireTestDatabaseUrl(testDatabaseUrl!, process.env.DATABASE_URL), 10);
    await migrate(conn.db, { migrationsFolder: fileURLToPath(new URL('../../../packages/database/drizzle', import.meta.url)) });
  });

  afterEach(async () => {
    if (!conn || createdWorkspaces.length === 0) return;
    await conn.db.transaction(async (tx) => {
      await tx.delete(pipelineJobs).where(inArray(pipelineJobs.workspaceId, createdWorkspaces));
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

  async function createBusinessAccount(opts: { officialSellerId?: string; localOnly?: boolean; rotatingCredentials?: boolean } = {}) {
    const userId = Bun.randomUUIDv7();
    const workspaceId = Bun.randomUUIDv7();
    const connectionId = Bun.randomUUIDv7();
    createdUsers.push(userId);
    createdWorkspaces.push(workspaceId);

    await conn.db.insert(users).values({
      id: userId,
      name: 'Negócio Teste TASK-018',
      email: `${userId}@example.invalid`,
      passwordHash: 'not-used-for-password-login',
    });
    await conn.db.insert(workspaces).values({ id: workspaceId, ownerId: userId, kind: 'ACCOUNT', name: 'Negócio Oficial Teste' });

    if (opts.localOnly) {
      await conn.db.insert(connections).values({
        id: connectionId,
        workspaceId,
        platform: 'MERCADO_LIVRE',
        transportMode: 'LOCAL_FIXTURE',
        externalAccountId: `local:${connectionId}`,
        state: 'ACTIVE',
        credentialState: 'CONNECTED',
        name: 'Loja Sintética Demo',
      });
      return { userId, workspaceId, connectionId, sellerId: `local:${connectionId}` };
    }

    const sellerId = opts.officialSellerId ?? String(9100000000 + Math.floor(Math.random() * 80000000));
    await conn.db.insert(connections).values({
      id: connectionId,
      workspaceId,
      platform: 'MERCADO_LIVRE',
      transportMode: 'OFFICIAL_TEST_USER',
      externalAccountId: sellerId,
      state: 'ACTIVE',
      credentialState: 'CONNECTED',
      name: 'Mercado Livre Oficial Teste',
    });

    const tokens: MeliTokens = {
      accessToken: `access-${sellerId}`,
      refreshToken: `refresh-${sellerId}`,
      userId: sellerId,
      expiresAt: Date.now() + 3_600_000,
    };
    const envelope = cipher.seal(tokens, { workspaceId, connectionId, appId: meliSettings.clientId, purpose: 'tokens' });
    await conn.db.insert(connectionCredentials).values({
      connectionId,
      workspaceId,
      appId: meliSettings.clientId,
      envelope,
      phase: opts.rotatingCredentials ? 'ROTATING' : 'READY',
    });

    return { userId, workspaceId, connectionId, sellerId, envelope };
  }

  async function createSessionCookie(userId: string) {
    const now = Math.floor(Date.now() / 1000);
    const sid = Bun.randomUUIDv7();
    await conn.db.insert(authSessions).values({
      id: sid,
      userId,
      issuedAt: new Date(now * 1000),
      expiresAt: new Date((now + 3600) * 1000),
    });
    const jwt = await new SignJWT({ sid })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(userId)
      .setIssuer(security.issuer)
      .setAudience(security.audience)
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .sign(new TextEncoder().encode(security.jwtSecret));
    const cookie = `omnihub_session=${jwt}`;
    const session = await new AuthService(conn.db, security).authenticate(new Request(origin, { headers: { cookie } }));
    return { cookie, csrf: session.account.csrfToken };
  }

  test('dry-run valida alvo/proprietário/custódia sem mutar banco; divergências falham fechadas', async () => {
    const target = await createBusinessAccount();
    const other = await createBusinessAccount({ localOnly: true });
    const rotating = await createBusinessAccount({ rotatingCredentials: true });
    const legacyId = Bun.randomUUIDv7();
    createdWorkspaces.push(legacyId);
    await conn.db.insert(workspaces).values({ id: legacyId, ownerId: null, kind: 'LEGACY_CLOSED', name: 'Legado Fechado' });

    const erpDestId = Bun.randomUUIDv7();
    const allowedErpOrigins = 'http://mock-erp:3002,http://mock-erp-meli:3002';

    // 1. Dry-run válido retorna plano CREATE e não insere nada no banco
    const plan = await planBusinessProvisioning(conn.db, {
      workspaceId: target.workspaceId,
      verifiedOwnerId: target.userId,
      connectionId: target.connectionId,
      expectedSellerId: target.sellerId,
      erpDestinationId: erpDestId,
      allowedErpOrigins,
    });
    expect(plan.mode).toBe('DRY_RUN');
    expect(plan.productAction).toBe('CREATE');
    expect(plan.erpAction).toBe('CREATE');
    expect(plan.credentialCustodyVerified).toBe(true);
    expect(plan.product).toMatchObject({ currentStock: 5, reservedStock: 0, safetyStock: 0, availableStock: 5 });
    expect(await conn.db.select().from(products).where(eq(products.workspaceId, target.workspaceId))).toHaveLength(0);
    expect(await conn.db.select().from(erpDestinations).where(eq(erpDestinations.workspaceId, target.workspaceId))).toHaveLength(0);

    // 2. Identidades erradas, conexão local, credencial em rotação, legado fechado e ERP da demo falham fechados
    await expect(applyBusinessProvisioning(conn.db, {
      workspaceId: target.workspaceId, verifiedOwnerId: other.userId, connectionId: target.connectionId,
      expectedSellerId: target.sellerId, erpDestinationId: erpDestId, allowedErpOrigins,
    })).rejects.toMatchObject({ code: 'PROVISION_OWNER_MISMATCH' });

    await expect(applyBusinessProvisioning(conn.db, {
      workspaceId: target.workspaceId, verifiedOwnerId: target.userId, connectionId: other.connectionId,
      expectedSellerId: target.sellerId, erpDestinationId: erpDestId, allowedErpOrigins,
    })).rejects.toMatchObject({ code: 'PROVISION_CONNECTION_NOT_FOUND' });

    await expect(applyBusinessProvisioning(conn.db, {
      workspaceId: target.workspaceId, verifiedOwnerId: target.userId, connectionId: target.connectionId,
      expectedSellerId: '9999999999', erpDestinationId: erpDestId, allowedErpOrigins,
    })).rejects.toMatchObject({ code: 'PROVISION_SELLER_MISMATCH' });

    await expect(applyBusinessProvisioning(conn.db, {
      workspaceId: other.workspaceId, verifiedOwnerId: other.userId, connectionId: other.connectionId,
      expectedSellerId: '123456', erpDestinationId: erpDestId, allowedErpOrigins,
    })).rejects.toMatchObject({ code: 'PROVISION_TRANSPORT_MISMATCH' });

    await expect(applyBusinessProvisioning(conn.db, {
      workspaceId: rotating.workspaceId, verifiedOwnerId: rotating.userId, connectionId: rotating.connectionId,
      expectedSellerId: rotating.sellerId, erpDestinationId: erpDestId, allowedErpOrigins,
    })).rejects.toMatchObject({ code: 'PROVISION_CREDENTIALS_MISSING' });

    await expect(applyBusinessProvisioning(conn.db, {
      workspaceId: legacyId, verifiedOwnerId: target.userId, connectionId: target.connectionId,
      expectedSellerId: target.sellerId, erpDestinationId: erpDestId, allowedErpOrigins,
    })).rejects.toMatchObject({ code: 'PROVISION_LEGACY_FORBIDDEN' });

    await expect(applyBusinessProvisioning(conn.db, {
      workspaceId: target.workspaceId, verifiedOwnerId: target.userId, connectionId: target.connectionId,
      expectedSellerId: target.sellerId, erpDestinationId: erpDestId,
      erpConfigKey: 'TASK015-MOCK', erpEndpointOrigin: 'http://mock-erp:3002', allowedErpOrigins,
    })).rejects.toMatchObject({ code: 'PROVISION_DEMO_ERP_FORBIDDEN' });

    expect(await conn.db.select().from(products).where(eq(products.workspaceId, target.workspaceId))).toHaveLength(0);
    // Verifica que o envelope criptografado permaneceu byte a byte intacto
    const [credAfter] = await conn.db.select().from(connectionCredentials).where(eq(connectionCredentials.connectionId, target.connectionId));
    expect(credAfter!.envelope).toBe(target.envelope!);
  });

  test('ciclo oficial completo (5/0/5 -> 5/1/4 -> 4/0/4), bloqueio de MLB sintético, isolamento da demo, reexecução sem reset e reconciliação pós-restart do ERP', async () => {
    const demo = await createBusinessAccount({ localOnly: true });
    const official = await createBusinessAccount();
    const demoErpId = Bun.randomUUIDv7();
    const meliErpId = Bun.randomUUIDv7();
    const allowedOrigins = 'http://mock-erp:3002,http://mock-erp-meli:3002';
    const prevEnvOrigins = process.env.ERP_ALLOWED_ORIGINS;
    process.env.ERP_ALLOWED_ORIGINS = allowedOrigins;

    try {
      // Prepara negócio demo pré-existente (como na TASK-015)
      await conn.db.insert(erpDestinations).values({
        id: demoErpId, workspaceId: demo.workspaceId, configKey: `DEMO-${demoErpId.slice(0, 8)}`,
        endpointOrigin: 'http://127.0.0.1:35901', state: 'ACTIVE',
      });
      const [demoProd] = await conn.db.insert(products).values({
        workspaceId: demo.workspaceId, sku: 'SKU-FONTE-600W', title: 'Fonte Demo',
        basePriceCents: 34990, currentStock: 20, reservedStock: 0, safetyStock: 2,
      }).returning();

      // 1. Aplica provisionador no negócio oficial (primeira execução)
      const uniqueConfigKey = `MELI-DEDICATED-${meliErpId.slice(0, 8)}`;
      const uniqueOrigin = 'http://127.0.0.1:35902';
      const firstApply = await applyBusinessProvisioning(conn.db, {
        workspaceId: official.workspaceId,
        verifiedOwnerId: official.userId,
        connectionId: official.connectionId,
        expectedSellerId: official.sellerId,
        erpDestinationId: meliErpId,
        erpConfigKey: uniqueConfigKey,
        erpEndpointOrigin: uniqueOrigin,
        allowedErpOrigins: allowedOrigins,
      });
      expect(firstApply.productAction).toBe('CREATE');
      expect(firstApply.erpAction).toBe('CREATE');
      expect(firstApply.product).toMatchObject({
        sku: DEFAULT_TASK018_SCENARIO.product.sku,
        basePriceCents: 1000,
        currentStock: 5,
        reservedStock: 0,
        safetyStock: 0,
        availableStock: 5,
        ledgerEntriesCount: 1,
      });

      // Reexecução imediata antes de vendas preserva UUIDs e saldos sem duplicar ledger
      const secondApply = await applyBusinessProvisioning(conn.db, {
        workspaceId: official.workspaceId,
        verifiedOwnerId: official.userId,
        connectionId: official.connectionId,
        expectedSellerId: official.sellerId,
        erpDestinationId: meliErpId,
        erpConfigKey: uniqueConfigKey,
        erpEndpointOrigin: uniqueOrigin,
        allowedErpOrigins: allowedOrigins,
      });
      expect(secondApply.productAction).toBe('PRESERVE_EXISTING');
      expect(secondApply.balancesPreserved).toBe(true);
      expect(secondApply.product.id).toBe(firstApply.product.id);
      expect(secondApply.product.ledgerEntriesCount).toBe(1);

      // 2. Configura Mock ERP A (demo) e Mock ERP B (dedicado do negócio oficial, saldo 5, sem caos)
      const mockErpDemo = createMockErp({
        adminToken: adminTokenDemo, webhookSecret: hmacSecretDemo,
        hubWebhookUrl: `http://localhost/api/webhooks/erp-stock/${demoErpId}`,
        warehouse: new Map([['SKU-FONTE-600W', 20]]), chaos: { minMs: 0, maxMs: 0, failureRate: 0 }, sleep: async () => {},
      });
      const mockErpMeli = createMockErp({
        adminToken: adminTokenMeli, webhookSecret: hmacSecretMeli,
        hubWebhookUrl: `http://localhost/api/webhooks/erp-stock/${meliErpId}`,
        warehouse: new Map([[DEFAULT_TASK018_SCENARIO.product.sku, 5]]), chaos: { minMs: 0, maxMs: 0, failureRate: 0 }, sleep: async () => {},
      });

      const realItemId = 'MLB4455667788';
      const externalOrderId = '2000009876543210';
      const stockSyncSent: { path: string; quantity: number; version: string | null }[] = [];
      const midReservationsObserved: { currentStock: number; reservedStock: number; availableStock: number }[] = [];

      const meliTransport = async (request: Request): Promise<Response> => {
        const url = new URL(request.url);
        if (url.pathname === '/users/me') {
          return Response.json({ id: Number(official.sellerId), site_id: 'MLB', tags: ['test_user', 'user_product_seller', 'scalable_stock'] });
        }
        if (url.pathname === `/orders/${externalOrderId}`) {
          return Response.json({
            ...enriched.order,
            id: externalOrderId,
            status: 'paid',
            currency_id: 'BRL',
            total_amount: 10,
            seller: { id: Number(official.sellerId) },
            buyer: {
              ...enriched.order.buyer,
              email: 'comprador.teste@example.invalid',
            },
            order_items: [{
              item: { id: realItemId, title: 'Item de Teste - Por Favor, Não Ofertar', variation_id: null, seller_sku: null },
              quantity: 1,
              unit_price: 10,
              currency_id: 'BRL',
            }],
          });
        }
        if (url.pathname.startsWith('/shipments/')) return Response.json(enriched.shipment);
        if (url.pathname.startsWith('/orders/billing-info/')) {
          return Response.json({
            ...enriched.billingInfo,
            seller: { cust_id: Number(official.sellerId) },
          });
        }
        if (url.pathname === `/items/${realItemId}` && request.method === 'GET') {
          return Response.json({ id: realItemId, seller_id: Number(official.sellerId), user_product_id: 'MLBU77889900' });
        }
        if (url.pathname === `/items/${realItemId}` && request.method === 'PUT') {
          return Response.json({ message: 'User product stock managed via user-products' }, 400);
        }
        if (url.pathname === '/user-products/MLBU77889900/stock' && request.method === 'GET') {
          return new Response(JSON.stringify({
            id: 'MLBU77889900',
            user_id: Number(official.sellerId),
            locations: [{ type: 'selling_address', quantity: 5 }],
          }), { status: 200, headers: { 'x-version': '101' } });
        }
        if (url.pathname === '/user-products/MLBU77889900/stock/type/selling_address' && request.method === 'PUT') {
          const body = await request.json() as { quantity: number };
          stockSyncSent.push({ path: url.pathname, quantity: body.quantity, version: request.headers.get('x-version') });
          return Response.json({}, 200);
        }
        return Response.json({}, 404);
      };

      const store = new ConnectionCredentialStore(conn.db, cipher, { ...meliSettings, transport: meliTransport });
      const targets: ErpTargetBinding[] = [
        {
          workspaceId: demo.workspaceId, erpDestinationId: demoErpId, configKey: `DEMO-${demoErpId.slice(0, 8)}`,
          url: 'http://127.0.0.1:35901', adminToken: adminTokenDemo, webhookSecret: hmacSecretDemo,
          transport: r => mockErpDemo.handle(r), sleep: async () => {},
        },
        {
          workspaceId: official.workspaceId, erpDestinationId: meliErpId, configKey: uniqueConfigKey,
          url: uniqueOrigin, adminToken: adminTokenMeli, webhookSecret: hmacSecretMeli,
          transport: async (r) => {
            // Inspeciona o estado canônico APÓS o commit da reserva e ANTES da confirmação do ERP (marco 5 / 1 / 4)!
            const [mid] = await conn.db.select().from(products).where(eq(products.id, firstApply.product.id!));
            midReservationsObserved.push({
              currentStock: mid!.currentStock,
              reservedStock: mid!.reservedStock,
              availableStock: mid!.currentStock - mid!.reservedStock - mid!.safetyStock,
            });
            return mockErpMeli.handle(r);
          },
          sleep: async () => {},
        },
      ];
      const pipelines: ConstructorParameters<typeof ConnectionRuntime>[2] = [];
      const connectionRuntime = new ConnectionRuntime(conn.db, new ConnectionsService(conn.db, store), pipelines, targets);
      await connectionRuntime.reconcile();

      const app = createApp({
        db: conn.db,
        corsOrigins: [origin],
        security,
        siteverifyFetch: async () => Response.json({ success: true, hostname: 'example.com' }),
        runtime: {
          adminToken: 'task018-hub-operator-token-min-32-chars-ok',
          webhookSecret: '',
          erpUrl: uniqueOrigin,
          mockAdminToken: '',
          pipelines,
          erpTargets: targets,
          connectionRuntime,
        },
      });

      const officialAuth = await createSessionCookie(official.userId);
      const demoAuth = await createSessionCookie(demo.userId);
      const browserPost = (sessionAuth: { cookie: string; csrf: string }, path: string, body: unknown) =>
        app.handle(new Request(`${origin}${path}`, {
          method: 'POST',
          headers: {
            Origin: origin,
            Cookie: sessionAuth.cookie,
            'Content-Type': 'application/json',
            'X-CSRF-Token': sessionAuth.csrf,
            'X-Turnstile-Token': 'XXXX.DUMMY.TOKEN.XXXX',
          },
          body: JSON.stringify(body),
        }));

      // 3. Bloqueia tentativa de vincular MLB1234567890 da demo na conexão oficial, mas aceita na conexão LOCAL_FIXTURE
      const forbiddenMap = await browserPost(officialAuth, '/api/v1/dashboard/mappings', {
        connectionId: official.connectionId,
        productId: firstApply.product.id!,
        marketplace: 'MERCADO_LIVRE',
        externalItemId: 'MLB1234567890',
        syncEnabled: 'Y',
      });
      expect(forbiddenMap.status).toBe(422);
      expect(((await forbiddenMap.json()) as { error: { code: string } }).error.code).toBe('SYNTHETIC_ITEM_FORBIDDEN');

      const allowedDemoMap = await browserPost(demoAuth, '/api/v1/dashboard/mappings', {
        connectionId: demo.connectionId,
        productId: demoProd!.id,
        marketplace: 'MERCADO_LIVRE',
        externalItemId: 'MLB1234567890',
        syncEnabled: 'Y',
      });
      expect(allowedDemoMap.status).toBe(201);

      // Cria o vínculo real MLB4455667788 -> SKU-MELI-TESTE-01 na loja oficial (exigindo sessão, Origin, CSRF e Turnstile)
      const noCsrfMap = await app.handle(new Request(`${origin}/api/v1/dashboard/mappings`, {
        method: 'POST',
        headers: { Origin: origin, Cookie: officialAuth.cookie, 'Content-Type': 'application/json', 'X-Turnstile-Token': 'XXXX.DUMMY.TOKEN.XXXX' },
        body: JSON.stringify({ connectionId: official.connectionId, productId: firstApply.product.id!, marketplace: 'MERCADO_LIVRE', externalItemId: realItemId, syncEnabled: 'Y' }),
      }));
      expect(noCsrfMap.status).toBe(403);

      const realMapRes = await browserPost(officialAuth, '/api/v1/dashboard/mappings', {
        connectionId: official.connectionId,
        productId: firstApply.product.id!,
        marketplace: 'MERCADO_LIVRE',
        externalItemId: realItemId,
        syncEnabled: 'Y',
      });
      expect(realMapRes.status).toBe(201);

      // 4. Notificação oficial orders_v2 de 1 unidade comprada -> resolve loja oficial e processa ciclo ponta a ponta
      const webhookPayload = {
        topic: 'orders_v2',
        resource: `/orders/${externalOrderId}`,
        user_id: Number(official.sellerId),
        application_id: Number(meliSettings.clientId),
        sent: '2026-11-17T23:55:00.000Z',
      };
      const ack = await app.handle(new Request(`${origin}/api/webhooks/meli`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(webhookPayload),
      }));
      expect(ack.status).toBe(200);
      const { processingId } = await ack.json() as { accepted: boolean; processingId: string };

      const officialPipeline = pipelines.find(p => p.context.connectionId === official.connectionId)!;
      expect(await officialPipeline.runOnce()).toBe(true);

      // Marco intermediário pós-reserva: 5 físico / 1 reservado / 4 disponível
      expect(midReservationsObserved[0]).toEqual({ currentStock: 5, reservedStock: 1, availableStock: 4 });

      // Marco final pós-confirmação ERP: 4 físico / 0 reservado / 4 disponível
      const [finalProd] = await conn.db.select().from(products).where(eq(products.id, firstApply.product.id!));
      expect(finalProd!.currentStock).toBe(4);
      expect(finalProd!.reservedStock).toBe(0);
      expect(finalProd!.safetyStock).toBe(0);

      // Reentrega duplicada da notificação não cria novo pedido, nova reserva ou segunda baixa no ERP
      const dupAck = await app.handle(new Request(`${origin}/api/webhooks/meli`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...webhookPayload, sent: '2026-11-17T23:56:00.000Z' }),
      }));
      expect(dupAck.status).toBe(200);
      expect(await officialPipeline.runOnce()).toBe(true);

      const orders = await conn.db.select().from(canonicalOrders).where(eq(canonicalOrders.workspaceId, official.workspaceId));
      expect(orders).toHaveLength(1);
      expect(orders[0]!.status).toBe('INVOICED');
      expect(orders[0]!.totalAmountCents).toBe(1000);

      const ledger = await conn.db.select().from(inventoryLedger)
        .where(eq(inventoryLedger.productId, firstApply.product.id!))
        .orderBy(asc(inventoryLedger.timestamp), asc(inventoryLedger.id));
      expect(ledger.map(l => ({ reason: l.reason, delta: l.delta, availableAfter: l.availableAfter }))).toEqual([
        { reason: 'MANUAL_ADJUST', delta: 5, availableAfter: 5 },
        { reason: 'SALE', delta: -1, availableAfter: 4 },
        { reason: 'FULFILLMENT', delta: 0, availableAfter: 4 },
      ]);

      const [dispatch] = await conn.db.select().from(erpDispatches).where(eq(erpDispatches.orderId, orders[0]!.id));
      expect(dispatch!.state).toBe('CONFIRMED');
      expect(dispatch!.protocol).toMatch(/^FAT-/);
      const attempts = await conn.db.select().from(erpAttempts).where(eq(erpAttempts.orderId, orders[0]!.id));
      expect(attempts).toHaveLength(1);

      // Sincronização de saldo 4 enviada ao Mercado Livre via User Products
      expect(stockSyncSent.some(s => s.quantity === 4 && s.version === '101')).toBe(true);

      // Trace no navegador mascarado sem PII e isolado contra a conta demo
      const traceRes = await app.handle(new Request(`${origin}/api/v1/dashboard/processings/${processingId}`, { headers: { Cookie: officialAuth.cookie } }));
      expect(traceRes.status).toBe(200);
      const traceText = await traceRes.text();
      expect(traceText).not.toContain('comprador.teste@example.invalid');
      expect(traceText).not.toContain('12345678901');
      const traceJson = JSON.parse(traceText) as { orderId: string; dispatchState: string; reservationState: string };
      expect(traceJson).toMatchObject({ orderId: orders[0]!.id, dispatchState: 'CONFIRMED', reservationState: 'CONSUMED' });

      const crossTrace = await app.handle(new Request(`${origin}/api/v1/dashboard/processings/${processingId}`, { headers: { Cookie: demoAuth.cookie } }));
      expect(crossTrace.status).toBe(404);

      // Demo account e Mock ERP Demo permaneceram 100% isolados e intocados
      const [demoProdAfter] = await conn.db.select().from(products).where(eq(products.id, demoProd!.id));
      expect(demoProdAfter!.currentStock).toBe(20);
      const demoErpHealth = await (await mockErpDemo.handle(new Request('http://localhost/health'))).json() as { processedOrders: number };
      expect(demoErpHealth.processedOrders).toBe(0);

      // 5. Reexecutar o provisionador APÓS a venda conserva IDs, saldo 4/0/4 e ledger (NUNCA reseta para 5!)
      const postSaleApply = await applyBusinessProvisioning(conn.db, {
        workspaceId: official.workspaceId,
        verifiedOwnerId: official.userId,
        connectionId: official.connectionId,
        expectedSellerId: official.sellerId,
        erpDestinationId: meliErpId,
        erpConfigKey: uniqueConfigKey,
        erpEndpointOrigin: uniqueOrigin,
        allowedErpOrigins: allowedOrigins,
      });
      expect(postSaleApply.productAction).toBe('PRESERVE_EXISTING');
      expect(postSaleApply.balancesPreserved).toBe(true);
      expect(postSaleApply.product).toMatchObject({
        id: firstApply.product.id,
        currentStock: 4,
        reservedStock: 0,
        safetyStock: 0,
        availableStock: 4,
        ledgerEntriesCount: 3,
      });

      // 6. Coerência Hub <-> ERP dedicado antes e após restart do simulador em memória
      const authHeader = { authorization: `Bearer ${adminTokenMeli}`, 'content-type': 'application/json' };
      const liveInv = await (await mockErpMeli.handle(new Request('http://localhost/api/v1/erp/inventory', { headers: authHeader }))).json() as { warehouse: Record<string, number> };
      const liveOrders = await (await mockErpMeli.handle(new Request('http://localhost/api/v1/erp/orders', { headers: authHeader }))).json() as { data: { codigoPedido: string; protocoloErp: string }[] };
      const coherentBefore = await inspectHubErpCoherence(conn.db, official.workspaceId, meliErpId, liveInv.warehouse, liveOrders.data);
      expect(coherentBefore.coherent).toBe(true);

      // Simula restart do container mock-erp-meli voltando ao warehouse inicial (5) e 0 recibos
      const restartedErpMeli = createMockErp({
        adminToken: adminTokenMeli, webhookSecret: hmacSecretMeli,
        hubWebhookUrl: `http://localhost/api/webhooks/erp-stock/${meliErpId}`,
        warehouse: new Map([[DEFAULT_TASK018_SCENARIO.product.sku, 5]]), chaos: { minMs: 0, maxMs: 0, failureRate: 0 }, sleep: async () => {},
      });
      const afterRestartInv = await (await restartedErpMeli.handle(new Request('http://localhost/api/v1/erp/inventory', { headers: authHeader }))).json() as { warehouse: Record<string, number> };
      const afterRestartOrders = await (await restartedErpMeli.handle(new Request('http://localhost/api/v1/erp/orders', { headers: authHeader }))).json() as { data: { codigoPedido: string; protocoloErp: string }[] };
      const diverged = await inspectHubErpCoherence(conn.db, official.workspaceId, meliErpId, afterRestartInv.warehouse, afterRestartOrders.data);
      expect(diverged.coherent).toBe(false);
      expect(diverged.missingErpReceiptsCount).toBe(1);
      expect(diverged.products[0]).toMatchObject({ hubPhysicalStock: 4, erpWarehouseStock: 5, matches: false });

      // Reconciliação explícita restaura o ERP em memória para 4 + recibo, sem alterar o PostgreSQL
      const recRes = await restartedErpMeli.handle(new Request('http://localhost/api/v1/erp/reconcile', {
        method: 'POST', headers: authHeader, body: JSON.stringify(diverged.reconciliationPayload),
      }));
      expect(recRes.status).toBe(200);
      const reconciledInv = await (await restartedErpMeli.handle(new Request('http://localhost/api/v1/erp/inventory', { headers: authHeader }))).json() as { warehouse: Record<string, number> };
      const reconciledOrders = await (await restartedErpMeli.handle(new Request('http://localhost/api/v1/erp/orders', { headers: authHeader }))).json() as { data: { codigoPedido: string; protocoloErp: string }[] };
      const coherentAfter = await inspectHubErpCoherence(conn.db, official.workspaceId, meliErpId, reconciledInv.warehouse, reconciledOrders.data);
      expect(coherentAfter.coherent).toBe(true);
      expect((await conn.db.select().from(products).where(eq(products.id, firstApply.product.id!)))[0]!.currentStock).toBe(4);
    } finally {
      if (prevEnvOrigins === undefined) delete process.env.ERP_ALLOWED_ORIGINS;
      else process.env.ERP_ALLOWED_ORIGINS = prevEnvOrigins;
    }
  });
});
