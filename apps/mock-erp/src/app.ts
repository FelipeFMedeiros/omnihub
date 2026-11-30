import { Elysia, t } from 'elysia';
import { createHash, timingSafeEqual } from 'node:crypto';
import { decodeLegacyErpOrder, hashLegacyErpOrder, LegacyErpOrderSchema, signInternalBody, type LegacyErpOrderPayload } from '@omnihub/marketplace-adapters';

export function computeMockErpCatalogRevision(item: {
  readonly sku: string;
  readonly title: string;
  readonly description: string | null;
  readonly imageUrl: string | null;
  readonly basePriceCents: number;
  readonly status: 'ACTIVE' | 'INACTIVE';
  readonly variantGroup: string | null;
  readonly variantLabel: string | null;
}): string {
  return createHash('sha256').update(JSON.stringify({
    sku: item.sku,
    title: item.title,
    description: item.description,
    imageUrl: item.imageUrl,
    basePriceCents: item.basePriceCents,
    status: item.status,
    variantGroup: item.variantGroup,
    variantLabel: item.variantLabel,
  })).digest('hex');
}

export interface ChaosConfig { minMs: number; maxMs: number; failureRate: number; sequence: (200 | 503)[] }
export interface MockErpReceiptSummary {
  readonly codigoPedido: string;
  readonly protocoloErp: string;
  readonly origemCanal: string;
  readonly ufEntrega: string | null;
  readonly valorTotal: number;
  readonly itens: readonly { codigo_sku: string; quantidade: number; preco_unitario: number }[];
  readonly confirmedAt: string;
}
export interface MockErpCatalogItem {
  readonly id: string;
  readonly sku: string;
  readonly title: string;
  readonly description: string | null;
  readonly imageUrl: string | null;
  readonly basePriceCents: number;
  readonly status: 'ACTIVE' | 'INACTIVE';
  readonly variantGroup: string | null;
  readonly variantLabel: string | null;
  readonly revision: number;
  readonly updatedAt: string;
  readonly lastHubRevision?: number | null;
  readonly lastIdempotencyKey?: string | null;
  readonly hubAvailableMirror?: number | null;
}
export type MockErpTransport = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
export interface MockErpOptions {
  adminToken: string; webhookSecret: string; hubWebhookUrl: string;
  warehouse?: ReadonlyMap<string, number>;
  catalog?: readonly Omit<MockErpCatalogItem, 'revision' | 'updatedAt'>[];
  chaos?: Partial<ChaosConfig>;
  sleep?: (ms: number) => Promise<void>; random?: () => number; transport?: MockErpTransport;
}
export function validChaos(config: ChaosConfig): boolean {
  return Number.isInteger(config.minMs) && config.minMs >= 0 && Number.isInteger(config.maxMs) && config.maxMs >= config.minMs && config.maxMs <= 10000 && config.failureRate >= 0 && config.failureRate <= 1 && config.sequence.length <= 100 && config.sequence.every(s => s === 200 || s === 503);
}
export function createMockErp(options: MockErpOptions) {
  const instanceStartedAt = new Date().toISOString();
  const warehouse = new Map(options.warehouse ?? [['SKU-FONTE-600W', 20], ['SKU-SSD-NVME-1TB', 30], ['SKU-MEM-DDR5-16GB', 40]]);
  const catalog = new Map<string, MockErpCatalogItem>();
  if (options.catalog) {
    for (const entry of options.catalog) {
      catalog.set(entry.sku, { ...entry, revision: 1, updatedAt: instanceStartedAt });
      if (!warehouse.has(entry.sku)) warehouse.set(entry.sku, 0);
    }
  } else if (!options.warehouse) {
    for (const [sku, title, basePriceCents] of [
      ['SKU-FONTE-600W', 'Fonte ATX 600W 80 Plus Bronze', 34990],
      ['SKU-SSD-NVME-1TB', 'SSD NVMe 1TB', 49990],
      ['SKU-MEM-DDR5-16GB', 'Memória DDR5 16GB', 29990],
    ] as const) {
      catalog.set(sku, {
        id: `ERP-${sku}`,
        sku,
        title,
        description: null,
        imageUrl: null,
        basePriceCents,
        status: 'ACTIVE',
        variantGroup: null,
        variantLabel: null,
        revision: 1,
        updatedAt: instanceStartedAt,
      });
    }
  }
  const receipts = new Map<string, { digest: string; protocol: string; summary: MockErpReceiptSummary }>();
  const adjustments = new Map<string, { sku: string; delta: number; balance: number; delivered: boolean }>();
  let inFlightOrders = 0, inFlightAdjustments = 0;
  let lastFencingEpoch: number | null = null, lastFencingToken: string | null = null;
  let config: ChaosConfig = { minMs: 250, maxMs: 600, failureRate: 0.05, sequence: [], ...options.chaos };
  if (!validChaos(config) || options.adminToken.length < 32 || options.webhookSecret.length < 32) throw new Error('Configure credenciais locais e parametros validos do Mock ERP.');
  const sleep = options.sleep ?? Bun.sleep, random = options.random ?? Math.random, transport = options.transport ?? fetch;
  const authorized = (header: string | null) => {
    const expected = Buffer.from(`Bearer ${options.adminToken}`), received = Buffer.from(header ?? '');
    return expected.length === received.length && timingSafeEqual(expected, received);
  };
  // Sem await entre checagem idempotente e baixa: commit síncrono em memória.
  const app = new Elysia().onError(({ code, status }) => status(code === 'NOT_FOUND' ? 404 : 422, { error: { code: 'MOCK_ERP_INVALID_REQUEST', message: 'Requisicao invalida.' } }))
    .get('/health', () => ({ status: 'ok', mode: 'in_memory_simulator', instanceStartedAt, processedOrders: receipts.size, warehouseSkusCount: warehouse.size, catalogCount: catalog.size }))
    .onBeforeHandle(({ request, status }) => {
      if (new URL(request.url).pathname !== '/health' && !authorized(request.headers.get('authorization'))) return status(401, { error: { code: 'UNAUTHORIZED', message: 'Credencial local exigida.' } });
    })
    .post('/api/legacy/orders', async ({ body, status }) => {
      inFlightOrders += 1;
      try {
        let payload: LegacyErpOrderPayload;
        try { payload = decodeLegacyErpOrder(body); } catch { return status(422, { error: { code: 'INVALID_ERP_ORDER', message: 'Pedido legado invalido.' } }); }
        const digest = hashLegacyErpOrder(payload);
        const previous = receipts.get(payload.codigo_pedido);
        if (previous) return previous.digest === digest ? { status: 'SUCESSO', protocoloErp: previous.protocol, duplicate: true } : status(409, { error: { code: 'ERP_IDEMPOTENCY_CONFLICT', message: 'Pedido com outro conteudo.' } });
        const delay = config.minMs + Math.floor(random() * (config.maxMs - config.minMs + 1));
        const decision = config.sequence.shift() ?? (random() < config.failureRate ? 503 : 200);
        await sleep(delay);
        // Outra requisição pode ter confirmado enquanto esta aguardava a latência.
        const afterWait = receipts.get(payload.codigo_pedido);
        if (afterWait) return afterWait.digest === digest ? { status: 'SUCESSO', protocoloErp: afterWait.protocol, duplicate: true } : status(409, { error: { code: 'ERP_IDEMPOTENCY_CONFLICT', message: 'Pedido com outro conteudo.' } });
        if (decision === 503) return status(503, { error: { code: 'ERP_TEMPORARY_OUTAGE', message: 'Falha simulada.' } });
        const quantities = new Map<string, number>();
        for (const line of payload.itens_pedido) quantities.set(line.codigo_sku, (quantities.get(line.codigo_sku) ?? 0) + line.quantidade);
        if ([...quantities].some(([sku, qty]) => (warehouse.get(sku) ?? 0) < qty)) return status(409, { error: { code: 'ERP_INSUFFICIENT_STOCK', message: 'Saldo ERP insuficiente.' } });
        for (const [sku, qty] of quantities) warehouse.set(sku, warehouse.get(sku)! - qty);
        const protocol = `FAT-${crypto.randomUUID()}`;
        // Projeção sanitizada: nunca armazena documento_cliente ou cep_entrega na consulta administrativa.
        const summary: MockErpReceiptSummary = {
          codigoPedido: payload.codigo_pedido, protocoloErp: protocol, origemCanal: payload.origem_canal,
          ufEntrega: payload.uf_entrega, valorTotal: payload.valor_total,
          itens: payload.itens_pedido.map(item => ({ codigo_sku: item.codigo_sku, quantidade: item.quantidade, preco_unitario: item.preco_unitario })),
          confirmedAt: new Date().toISOString(),
        };
        receipts.set(payload.codigo_pedido, { digest, protocol, summary });
        return { status: 'SUCESSO', protocoloErp: protocol, duplicate: false };
      } finally {
        inFlightOrders -= 1;
      }
    }, { body: LegacyErpOrderSchema })
    .get('/api/v1/erp/inventory', () => ({ warehouse: Object.fromEntries(warehouse), instanceStartedAt, mode: 'in_memory_simulator' }))
    .get('/api/v1/erp/catalog', ({ query }) => {
      const limit = query.limit ?? 20;
      const offset = query.offset ?? 0;
      const needle = (query.q ?? '').trim().toLowerCase();
      const all = [...catalog.values()]
        .sort((a, b) => a.sku.localeCompare(b.sku))
        .filter(item => !needle || item.sku.toLowerCase().includes(needle) || item.title.toLowerCase().includes(needle));
      const slice = all.slice(offset, offset + limit).map(item => ({
        ...item,
        warehouseStock: warehouse.get(item.sku) ?? 0,
      }));
      return {
        data: slice,
        paging: { total: all.length, limit, offset, hasMore: offset + slice.length < all.length },
        instanceStartedAt,
        mode: 'in_memory_simulator' as const,
      };
    }, {
      query: t.Object({
        limit: t.Optional(t.Numeric({ minimum: 1, maximum: 100, default: 20 })),
        offset: t.Optional(t.Numeric({ minimum: 0, maximum: 2_147_483_647, default: 0 })),
        q: t.Optional(t.String({ maxLength: 150 })),
      }),
    })
    .post('/api/v1/erp/catalog', ({ body, status }) => {
      const sku = body.sku.trim();
      const title = body.title.trim();
      if (!sku || sku.length > 100 || /\s/.test(sku) || !title || title.length > 500) {
        return status(422, { error: { code: 'INVALID_ERP_CATALOG_ITEM', message: 'SKU ou titulo invalido no catalogo do Mock ERP.' } });
      }
      let imageUrl: string | null = null;
      if (body.imageUrl != null && body.imageUrl.trim()) {
        try {
          const parsed = new URL(body.imageUrl.trim());
          if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
            return status(422, { error: { code: 'INVALID_ERP_CATALOG_ITEM', message: 'URL de imagem invalida.' } });
          }
          imageUrl = parsed.href;
        } catch {
          return status(422, { error: { code: 'INVALID_ERP_CATALOG_ITEM', message: 'URL de imagem invalida.' } });
        }
      }
      const existing = catalog.get(sku);
      const now = new Date().toISOString();
      const item: MockErpCatalogItem = {
        id: existing?.id ?? `ERP-${sku}`,
        sku,
        title,
        description: body.description?.trim() ? body.description.trim() : null,
        imageUrl,
        basePriceCents: body.basePriceCents,
        status: body.status ?? 'ACTIVE',
        variantGroup: body.variantGroup?.trim() ? body.variantGroup.trim() : null,
        variantLabel: body.variantLabel?.trim() ? body.variantLabel.trim() : null,
        revision: (existing?.revision ?? 0) + 1,
        updatedAt: now,
      };
      catalog.set(sku, item);
      if (body.warehouseStock !== undefined) {
        warehouse.set(sku, body.warehouseStock);
      } else if (!warehouse.has(sku)) {
        warehouse.set(sku, 0);
      }
      return status(existing ? 200 : 201, { ...item, warehouseStock: warehouse.get(sku) ?? 0 });
    }, {
      body: t.Object({
        sku: t.String({ minLength: 1, maxLength: 100 }),
        title: t.String({ minLength: 1, maxLength: 500 }),
        basePriceCents: t.Integer({ minimum: 0, maximum: 2_147_483_647 }),
        warehouseStock: t.Optional(t.Integer({ minimum: 0, maximum: 2_147_483_647 })),
        description: t.Optional(t.Nullable(t.String({ maxLength: 4000 }))),
        imageUrl: t.Optional(t.Nullable(t.String({ maxLength: 1000 }))),
        variantGroup: t.Optional(t.Nullable(t.String({ maxLength: 120 }))),
        variantLabel: t.Optional(t.Nullable(t.String({ maxLength: 120 }))),
        status: t.Optional(t.Union([t.Literal('ACTIVE'), t.Literal('INACTIVE')])),
      }, { additionalProperties: false }),
    })
    .get('/api/v1/erp/catalog/:sku', ({ params, status }) => {
      const sku = decodeURIComponent(params.sku).trim();
      const existing = catalog.get(sku);
      if (!existing) {
        return status(404, { error: { code: 'ERP_CATALOG_ITEM_NOT_FOUND', message: 'Item nao encontrado no catalogo do Mock ERP.' } });
      }
      return {
        ...existing,
        remoteRevision: computeMockErpCatalogRevision(existing),
        warehouseStock: warehouse.get(sku) ?? 0,
        instanceStartedAt,
        mode: 'in_memory_simulator' as const,
      };
    }, {
      params: t.Object({ sku: t.String({ minLength: 1, maxLength: 120 }) }),
    })
    .put('/api/v1/erp/catalog/:sku', ({ params, body, status }) => {
      const sku = decodeURIComponent(params.sku).trim();
      const title = body.title.trim();
      if (!sku || sku.length > 100 || /\s/.test(sku) || !title || title.length > 500) {
        return status(422, { error: { code: 'INVALID_ERP_CATALOG_ITEM', message: 'SKU ou titulo invalido no catalogo do Mock ERP.' } });
      }
      let imageUrl: string | null = null;
      if (body.imageUrl != null && body.imageUrl.trim()) {
        try {
          const parsed = new URL(body.imageUrl.trim());
          if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
            return status(422, { error: { code: 'INVALID_ERP_CATALOG_ITEM', message: 'URL de imagem invalida.' } });
          }
          imageUrl = parsed.href;
        } catch {
          return status(422, { error: { code: 'INVALID_ERP_CATALOG_ITEM', message: 'URL de imagem invalida.' } });
        }
      }

      const existing = catalog.get(sku);
      if (existing && existing.lastIdempotencyKey === body.idempotencyKey) {
        return status(200, {
          ...existing,
          remoteRevision: computeMockErpCatalogRevision(existing),
          warehouseStock: warehouse.get(sku) ?? 0,
          idempotent: true,
        });
      }
      if (existing && existing.lastHubRevision != null && body.hubRevision < existing.lastHubRevision) {
        return status(409, {
          error: {
            code: 'STALE_HUB_REVISION',
            message: `Revisao do Hub (${body.hubRevision}) e anterior a ultima aplicada no Mock ERP (${existing.lastHubRevision}).`,
          },
        });
      }
      if (existing && body.expectedRemoteRevision && !body.forceOverwrite) {
        const currentRemoteRevision = computeMockErpCatalogRevision(existing);
        if (currentRemoteRevision !== body.expectedRemoteRevision) {
          return status(409, {
            error: {
              code: 'ERP_REMOTE_CONFLICT',
              message: 'O cadastro no Mock ERP foi alterado externamente desde a ultima sincronizacao.',
            },
            currentRemoteRevision,
            currentItem: {
              ...existing,
              warehouseStock: warehouse.get(sku) ?? 0,
            },
          });
        }
      }

      // Endpoint dedicado de catalogo: nunca altera o saldo fisico warehouse nem emite callback /api/webhooks/erp-stock (ERP_SYNC).
      const now = new Date().toISOString();
      const item: MockErpCatalogItem = {
        id: existing?.id ?? `ERP-${sku}`,
        sku,
        title,
        description: body.description?.trim() ? body.description.trim() : null,
        imageUrl,
        basePriceCents: body.basePriceCents,
        status: body.status ?? 'ACTIVE',
        variantGroup: body.variantGroup?.trim() ? body.variantGroup.trim() : null,
        variantLabel: body.variantLabel?.trim() ? body.variantLabel.trim() : null,
        revision: (existing?.revision ?? 0) + 1,
        updatedAt: now,
        lastHubRevision: body.hubRevision,
        lastIdempotencyKey: body.idempotencyKey,
        hubAvailableMirror: body.availableStockMirror ?? existing?.hubAvailableMirror ?? null,
      };
      catalog.set(sku, item);
      return status(existing ? 200 : 201, {
        ...item,
        remoteRevision: computeMockErpCatalogRevision(item),
        warehouseStock: warehouse.get(sku) ?? 0,
        idempotent: false,
      });
    }, {
      params: t.Object({ sku: t.String({ minLength: 1, maxLength: 120 }) }),
      body: t.Object({
        idempotencyKey: t.String({ minLength: 8, maxLength: 150 }),
        hubRevision: t.Integer({ minimum: 1, maximum: 2_147_483_647 }),
        expectedRemoteRevision: t.Optional(t.Nullable(t.String({ maxLength: 64 }))),
        forceOverwrite: t.Optional(t.Boolean()),
        title: t.String({ minLength: 1, maxLength: 500 }),
        basePriceCents: t.Integer({ minimum: 0, maximum: 2_147_483_647 }),
        description: t.Optional(t.Nullable(t.String({ maxLength: 4000 }))),
        imageUrl: t.Optional(t.Nullable(t.String({ maxLength: 1000 }))),
        variantGroup: t.Optional(t.Nullable(t.String({ maxLength: 120 }))),
        variantLabel: t.Optional(t.Nullable(t.String({ maxLength: 120 }))),
        status: t.Optional(t.Union([t.Literal('ACTIVE'), t.Literal('INACTIVE')])),
        availableStockMirror: t.Optional(t.Nullable(t.Integer({ minimum: 0, maximum: 2_147_483_647 }))),
      }, { additionalProperties: false }),
    })
    .get('/api/v1/erp/orders', () => ({
      data: [...receipts.values()].map(entry => entry.summary),
      adjustments: [...adjustments.entries()].map(([movementId, item]) => ({ movementId, ...item })),
      chaos: { ...config, sequence: [...config.sequence] },
    }))
    .post('/api/v1/erp/reconcile', ({ body, status }) => {
      if (inFlightOrders > 0 || inFlightAdjustments > 0 || [...adjustments.values()].some(item => !item.delivered)) {
        return status(409, { error: { code: 'ERP_WORK_IN_PROGRESS', message: 'Operacao em voo ou callback pendente no Mock ERP; aguarde a conclusao.' } });
      }
      if (body.fencing) {
        const expiresAtMs = Date.parse(body.fencing.expiresAt);
        if (!Number.isFinite(expiresAtMs)) {
          return status(422, { error: { code: 'INVALID_RECONCILIATION_FENCING', message: 'Expiracao do fence de reconciliacao invalida.' } });
        }
        if (Date.now() > expiresAtMs) {
          return status(409, { error: { code: 'ERP_RECONCILIATION_LEASE_EXPIRED', message: 'Lease de reconciliacao expirado antes da aplicacao.' } });
        }
        if (lastFencingEpoch !== null && (body.fencing.epoch < lastFencingEpoch || (body.fencing.epoch === lastFencingEpoch && body.fencing.token !== lastFencingToken))) {
          return status(409, { error: { code: 'ERP_RECONCILIATION_STALE', message: 'Snapshot de reconciliacao obsoleto.' } });
        }
      }
      const nextWarehouse = new Map<string, number>();
      for (const [sku, qty] of Object.entries(body.warehouse)) {
        if (!sku.trim() || sku !== sku.trim() || sku.length > 100 || !Number.isInteger(qty) || qty < 0 || qty > 2147483647) {
          return status(422, { error: { code: 'INVALID_RECONCILIATION_WAREHOUSE', message: 'Saldo de reconciliacao invalido.' } });
        }
        nextWarehouse.set(sku, qty);
      }
      const nextReceipts = new Map<string, { digest: string; protocol: string; summary: MockErpReceiptSummary }>();
      const seenOrders = new Set<string>(), seenProtocols = new Set<string>();
      for (const item of body.receipts ?? []) {
        if (seenOrders.has(item.codigoPedido)) return status(409, { error: { code: 'ERP_RECONCILIATION_CONFLICT', message: 'Recibo duplicado na reconciliacao.' } });
        if (seenProtocols.has(item.protocoloErp)) return status(409, { error: { code: 'ERP_RECONCILIATION_CONFLICT', message: 'Protocolo ja associado a outro pedido.' } });
        seenOrders.add(item.codigoPedido);
        seenProtocols.add(item.protocoloErp);
        const current = receipts.get(item.codigoPedido);
        if (current && (current.digest !== item.digest || current.protocol !== item.protocoloErp)) {
          return status(409, { error: { code: 'ERP_RECONCILIATION_CONFLICT', message: 'Recibo diverge do historico em memoria.' } });
        }
        const { digest, ...summary } = item;
        nextReceipts.set(item.codigoPedido, { digest, protocol: item.protocoloErp, summary });
      }
      // Verificação bijetiva: proibido omitir recibos já confirmados em memória ao sobrescrever warehouse.
      for (const [existingCode, existingEntry] of receipts.entries()) {
        const incoming = nextReceipts.get(existingCode);
        if (!incoming || incoming.digest !== existingEntry.digest || incoming.protocol !== existingEntry.protocol) {
          return status(409, { error: { code: 'ERP_RECONCILIATION_CONFLICT', message: 'Snapshot omite ou diverge de recibo ja confirmado em memoria.' } });
        }
      }
      const nextAdjustments = new Map<string, { sku: string; delta: number; balance: number; delivered: boolean }>();
      const seenMovements = new Set<string>();
      for (const adj of body.adjustments ?? []) {
        if (seenMovements.has(adj.movementId)) return status(409, { error: { code: 'ERP_RECONCILIATION_CONFLICT', message: 'Movimentacao duplicada na reconciliacao.' } });
        seenMovements.add(adj.movementId);
        const current = adjustments.get(adj.movementId);
        if (current && (current.sku !== adj.sku || current.delta !== adj.delta)) {
          return status(409, { error: { code: 'ERP_RECONCILIATION_CONFLICT', message: 'Movimentacao diverge do historico em memoria.' } });
        }
        nextAdjustments.set(adj.movementId, { sku: adj.sku, delta: adj.delta, balance: current ? current.balance : adj.balance, delivered: true });
      }
      for (const [existingMovementId, existingAdj] of adjustments.entries()) {
        const incoming = nextAdjustments.get(existingMovementId);
        if (!incoming || incoming.sku !== existingAdj.sku || incoming.delta !== existingAdj.delta) {
          return status(409, { error: { code: 'ERP_RECONCILIATION_CONFLICT', message: 'Snapshot omite ou diverge de movimentacao ja confirmada em memoria.' } });
        }
      }
      warehouse.clear();
      for (const [sku, qty] of nextWarehouse) warehouse.set(sku, qty);
      receipts.clear();
      for (const [code, entry] of nextReceipts) receipts.set(code, entry);
      adjustments.clear();
      for (const [movementId, entry] of nextAdjustments) adjustments.set(movementId, entry);
      if (body.fencing) {
        lastFencingEpoch = body.fencing.epoch;
        lastFencingToken = body.fencing.token;
      }
      return { status: 'RECONCILIADO', warehouse: Object.fromEntries(warehouse), restoredReceipts: receipts.size, restoredAdjustments: adjustments.size };
    }, {
      body: t.Object({
        warehouse: t.Record(t.String({ minLength: 1, maxLength: 100 }), t.Integer({ minimum: 0, maximum: 2147483647 })),
        fencing: t.Optional(t.Object({
          token: t.String({ format: 'uuid' }),
          epoch: t.Integer({ minimum: 1, maximum: 2147483647 }),
          expiresAt: t.String({ minLength: 1 }),
        }, { additionalProperties: false })),
        receipts: t.Optional(t.Array(t.Object({
          codigoPedido: t.String({ minLength: 1, maxLength: 200 }),
          digest: t.String({ pattern: '^[0-9a-f]{64}$' }),
          protocoloErp: t.String({ pattern: '^FAT-[A-Za-z0-9-]{1,200}$' }),
          origemCanal: t.String({ minLength: 1 }),
          ufEntrega: t.Union([t.String({ pattern: '^[A-Z]{2}$' }),t.Null()]),
          valorTotal: t.Number({ minimum: 0 }),
          itens: t.Array(t.Object({
            codigo_sku: t.String({ minLength: 1, maxLength: 100 }),
            quantidade: t.Integer({ minimum: 1, maximum: 2147483647 }),
            preco_unitario: t.Number({ minimum: 0 }),
          }, { additionalProperties: false }), { minItems: 1 }),
          confirmedAt: t.String({ minLength: 1 }),
        }, { additionalProperties: false }), { maxItems: 1000 })),
        adjustments: t.Optional(t.Array(t.Object({
          movementId: t.String({ format: 'uuid' }),
          sku: t.String({ minLength: 1, maxLength: 100 }),
          delta: t.Integer({ minimum: 1, maximum: 2147483647 }),
          balance: t.Integer({ minimum: 0, maximum: 2147483647 }),
        }, { additionalProperties: false }), { maxItems: 1000 })),
      }, { additionalProperties: false }),
    })
    .post('/api/v1/erp/chaos-config', ({ body, status }) => {
      const candidate = { ...config, ...body };
      if (!validChaos(candidate)) return status(422, { error: { code: 'INVALID_CHAOS_CONFIG', message: 'Parametros de caos invalidos.' } });
      config = candidate; return { ...config };
    }, { body: t.Object({ minMs: t.Optional(t.Integer({ minimum: 0, maximum: 10000 })), maxMs: t.Optional(t.Integer({ minimum: 0, maximum: 10000 })), failureRate: t.Optional(t.Number({ minimum: 0, maximum: 1 })), sequence: t.Optional(t.Array(t.Union([t.Literal(200), t.Literal(503)]), { maxItems: 100 })) }) })
    .post('/api/v1/erp/stock/adjust', async ({ body, status }) => {
      inFlightAdjustments += 1;
      try {
        let adjustment = adjustments.get(body.movementId);
        if (adjustment && (adjustment.sku !== body.sku || adjustment.delta !== body.delta)) return status(409, { error: { code: 'ERP_ADJUSTMENT_CONFLICT', message: 'Movimentacao divergente.' } });
        if (!adjustment) {
          const balance = (warehouse.get(body.sku) ?? 0) + body.delta;
          if (balance > 2147483647) return status(422, { error: { code: 'STOCK_LIMIT_EXCEEDED', message: 'Limite de estoque.' } });
          warehouse.set(body.sku, balance); adjustment = { sku: body.sku, delta: body.delta, balance, delivered: false }; adjustments.set(body.movementId, adjustment);
        }
        if (!adjustment.delivered) {
          const raw = JSON.stringify({ movementId: body.movementId, sku: body.sku, quantity: body.delta });
          try {
            const result = await transport(options.hubWebhookUrl, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000), headers: { 'Content-Type': 'application/json', 'x-erp-signature': signInternalBody(raw, options.webhookSecret) }, body: raw });
            adjustment.delivered = result.ok; await result.body?.cancel();
          } catch { /* Mesmo movementId permite retentar a notificação sem nova entrada física. */ }
        }
        return { status: 'AJUSTADO', sku: body.sku, saldoAtual: adjustment.balance, notificationDelivered: adjustment.delivered, movementId: body.movementId };
      } finally {
        inFlightAdjustments -= 1;
      }
    }, { body: t.Object({ movementId: t.String({ format: 'uuid' }), sku: t.String({ minLength: 1, maxLength: 100 }), delta: t.Integer({ minimum: 1, maximum: 2147483647 }) }) });
  return app;
}
