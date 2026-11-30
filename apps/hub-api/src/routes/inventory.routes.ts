import {
  CanonicalStockMovementSchema,
  CatalogProvenanceSourceSchema,
  ProductStatusSchema,
} from '@omnihub/canonical-ir';
import { Elysia, t } from 'elysia';
import { HubError } from '../errors';
import type { InventoryProduct, InventoryService, InventoryStatusFilter } from '../services/inventory.service';

const uuid = t.String({ format: 'uuid' });
const nullableString = t.Nullable(t.String());

const listQuery = t.Object({
  limit: t.Optional(t.Numeric({ minimum: 1, maximum: 100, default: 50 })),
  offset: t.Optional(t.Numeric({ minimum: 0, maximum: 2_147_483_647, default: 0 })),
  q: t.Optional(t.String({ maxLength: 150 })),
  status: t.Optional(t.Union([
    t.Literal('ALL'), t.Literal('OPEN'), t.Literal('ACTIVE'), t.Literal('DRAFT'), t.Literal('ARCHIVED'),
  ])),
});

const ledgerQuery = t.Object({
  limit: t.Optional(t.Numeric({ minimum: 1, maximum: 100, default: 50 })),
  offset: t.Optional(t.Numeric({ minimum: 0, maximum: 2_147_483_647, default: 0 })),
});

const provenanceSchema = t.Object({
  source: CatalogProvenanceSourceSchema,
  sourceId: t.Nullable(uuid),
  externalRef: nullableString,
  recordedAt: t.String({ format: 'date-time' }),
});

const inventorySchema = t.Object({
  id: uuid,
  sku: t.String({ minLength: 1, maxLength: 100 }),
  title: t.String({ minLength: 1, maxLength: 500 }),
  status: ProductStatusSchema,
  description: nullableString,
  imageUrl: nullableString,
  variantGroup: nullableString,
  variantLabel: nullableString,
  basePriceCents: t.Integer({ minimum: 0 }),
  currentStock: t.Integer({ minimum: 0 }),
  reservedStock: t.Integer({ minimum: 0 }),
  safetyStock: t.Integer({ minimum: 0 }),
  availableStock: t.Integer({ minimum: 0 }),
  revision: t.Integer({ minimum: 1 }),
  archivedAt: t.Nullable(t.String({ format: 'date-time' })),
  provenance: provenanceSchema,
  mappingsCount: t.Integer({ minimum: 0 }),
  activeSyncMappingsCount: t.Integer({ minimum: 0 }),
  updatedAt: t.String({ format: 'date-time' }),
});

const movementSchema = t.Object({
  ...CanonicalStockMovementSchema.properties,
  timestamp: t.String({ format: 'date-time' }),
});

const page = <T extends typeof inventorySchema | typeof movementSchema>(item: T) => t.Object({
  data: t.Array(item), limit: t.Integer(), offset: t.Integer(),
});

const createBody = t.Object({
  sku: t.String({ minLength: 1, maxLength: 100 }),
  title: t.String({ minLength: 1, maxLength: 500 }),
  basePriceCents: t.Integer({ minimum: 0, maximum: 2_147_483_647 }),
  initialStock: t.Optional(t.Integer({ minimum: 0, maximum: 2_147_483_647 })),
  safetyStock: t.Optional(t.Integer({ minimum: 0, maximum: 2_147_483_647 })),
  status: t.Optional(t.Union([t.Literal('DRAFT'), t.Literal('ACTIVE')])),
  description: t.Optional(t.Nullable(t.String({ maxLength: 4000 }))),
  imageUrl: t.Optional(t.Nullable(t.String({ maxLength: 1000 }))),
  variantGroup: t.Optional(t.Nullable(t.String({ maxLength: 120 }))),
  variantLabel: t.Optional(t.Nullable(t.String({ maxLength: 120 }))),
}, { additionalProperties: false });

const updateBody = t.Object({
  expectedRevision: t.Integer({ minimum: 1, maximum: 2_147_483_647 }),
  sku: t.Optional(t.String({ minLength: 1, maxLength: 100 })),
  title: t.Optional(t.String({ minLength: 1, maxLength: 500 })),
  basePriceCents: t.Optional(t.Integer({ minimum: 0, maximum: 2_147_483_647 })),
  safetyStock: t.Optional(t.Integer({ minimum: 0, maximum: 2_147_483_647 })),
  status: t.Optional(t.Union([t.Literal('DRAFT'), t.Literal('ACTIVE')])),
  description: t.Optional(t.Nullable(t.String({ maxLength: 4000 }))),
  imageUrl: t.Optional(t.Nullable(t.String({ maxLength: 1000 }))),
  variantGroup: t.Optional(t.Nullable(t.String({ maxLength: 120 }))),
  variantLabel: t.Optional(t.Nullable(t.String({ maxLength: 120 }))),
}, { additionalProperties: false });

const adjustBody = t.Object({
  movementId: uuid,
  delta: t.Integer({ minimum: -2_147_483_647, maximum: 2_147_483_647 }),
  expectedRevision: t.Integer({ minimum: 1, maximum: 2_147_483_647 }),
  note: t.Optional(t.Nullable(t.String({ maxLength: 200 }))),
}, { additionalProperties: false });

const archiveBody = t.Object({
  expectedRevision: t.Integer({ minimum: 1, maximum: 2_147_483_647 }),
  disableActiveSyncs: t.Optional(t.Boolean()),
}, { additionalProperties: false });

const restoreBody = t.Object({
  expectedRevision: t.Integer({ minimum: 1, maximum: 2_147_483_647 }),
  status: t.Optional(t.Union([t.Literal('DRAFT'), t.Literal('ACTIVE')])),
}, { additionalProperties: false });

function serializeProduct(product: InventoryProduct) {
  return {
    ...product,
    archivedAt: product.archivedAt ? product.archivedAt.toISOString() : null,
    provenance: {
      ...product.provenance,
      recordedAt: product.provenance.recordedAt.toISOString(),
    },
    updatedAt: product.updatedAt.toISOString(),
  };
}

function rejectUnknownKeys(body: unknown, allowed: Record<string, unknown>) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return;
  if (Object.keys(body).some(key => !Object.hasOwn(allowed, key))) {
    throw new HubError(422, 'VALIDATION_ERROR', 'Parâmetros incompatíveis com o contrato da API.');
  }
}

const readSecurity: Record<string, string[]>[] = [{ sessionCookie: [] }, { bearerAuth: [], workspaceTarget: [] }];
const mutationSecurity: Record<string, string[]>[] = [{ sessionCookie: [], csrfHeader: [], turnstileHeader: [] }, { bearerAuth: [], workspaceTarget: [] }];

export const inventoryRoutes = (
  inventory: (request: Request) => Pick<
    InventoryService,
    'listInventory' | 'getLedger' | 'getProductById' | 'getProductBySku' | 'createProduct' | 'updateProduct' | 'adjustPhysicalStock' | 'archiveProduct' | 'restoreProduct'
  >,
  actorId: (request: Request) => string | null = () => null,
  onProductMutated?: (request: Request, productId: string) => Promise<void>,
) => new Elysia({ prefix: '/api/v1/inventory' })
  .onTransform(({ request, body }) => {
    if (!['POST', 'PATCH'].includes(request.method)) return;
    const path = new URL(request.url).pathname.replace(/\/+$/, '');
    if (request.method === 'POST' && path === '/api/v1/inventory') rejectUnknownKeys(body, createBody.properties);
    else if (request.method === 'PATCH' && /^\/api\/v1\/inventory\/items\/[^/]+$/.test(path)) rejectUnknownKeys(body, updateBody.properties);
    else if (request.method === 'POST' && path.endsWith('/stock-adjustments')) rejectUnknownKeys(body, adjustBody.properties);
    else if (request.method === 'POST' && path.endsWith('/archive')) rejectUnknownKeys(body, archiveBody.properties);
    else if (request.method === 'POST' && path.endsWith('/restore')) rejectUnknownKeys(body, restoreBody.properties);
  })
  .get('/', async ({ query, request }) => {
    const result = await inventory(request).listInventory(query.limit ?? 50, query.offset ?? 0, {
      q: query.q,
      status: query.status as InventoryStatusFilter | undefined,
    });
    return { ...result, data: result.data.map(serializeProduct) };
  }, {
    query: listQuery,
    response: { 200: page(inventorySchema) },
    detail: { tags: ['Inventory'], security: readSecurity, summary: 'Consultar estoque e catálogo canônico consolidado (workspace da sessão)' },
  })
  .post('/', async ({ body, request, status }) => {
    const created = await inventory(request).createProduct(body, actorId(request));
    return status(201, serializeProduct(created));
  }, {
    body: createBody,
    response: { 201: inventorySchema },
    detail: { tags: ['Inventory'], security: mutationSecurity, summary: 'Cadastrar produto canônico com linha de base auditada no ledger' },
  })
  .get('/by-sku/:sku', async ({ params, request }) => {
    const product = await inventory(request).getProductBySku(params.sku);
    return serializeProduct(product);
  }, {
    params: t.Object({ sku: t.String({ minLength: 1, maxLength: 100 }) }),
    response: { 200: inventorySchema },
    detail: { tags: ['Inventory'], security: readSecurity, summary: 'Consultar produto canônico por SKU' },
  })
  .get('/:sku/ledger', async ({ params, query, request }) => {
    const result = await inventory(request).getLedger(params.sku, query.limit ?? 50, query.offset ?? 0);
    return { ...result, data: result.data.map((movement) => ({ ...movement, timestamp: movement.timestamp.toISOString() })) };
  }, {
    params: t.Object({ sku: t.String({ minLength: 1, maxLength: 100 }) }),
    query: ledgerQuery,
    response: { 200: page(movementSchema) },
    detail: { tags: ['Inventory'], security: readSecurity, summary: 'Consultar histórico de movimentações por SKU (workspace da sessão)' },
  })
  .get('/items/:id', async ({ params, request }) => {
    const product = await inventory(request).getProductById(params.id);
    return serializeProduct(product);
  }, {
    params: t.Object({ id: uuid }),
    response: { 200: inventorySchema },
    detail: { tags: ['Inventory'], security: readSecurity, summary: 'Consultar produto canônico por ID' },
  })
  .patch('/items/:id', async ({ params, body, request }) => {
    const updated = await inventory(request).updateProduct(params.id, body, actorId(request));
    if (onProductMutated) {
      try { await onProductMutated(request, updated.id); } catch { /* Falha externa nunca reverte edição canônica. */ }
    }
    return serializeProduct(updated);
  }, {
    params: t.Object({ id: uuid }),
    body: updateBody,
    response: { 200: inventorySchema },
    detail: { tags: ['Inventory'], security: mutationSecurity, summary: 'Editar metadados de produto canônico com controle otimista de revisão' },
  })
  .post('/items/:id/stock-adjustments', async ({ params, body, request, status }) => {
    const result = await inventory(request).adjustPhysicalStock(params.id, body, actorId(request));
    if (!result.idempotent && onProductMutated) {
      try { await onProductMutated(request, result.product.id); } catch { /* Falha externa nunca reverte ajuste canônico. */ }
    }
    return status(result.idempotent ? 200 : 201, {
      product: serializeProduct(result.product),
      movement: { ...result.movement, timestamp: result.movement.timestamp.toISOString() },
      idempotent: result.idempotent,
    });
  }, {
    params: t.Object({ id: uuid }),
    body: adjustBody,
    response: {
      200: t.Object({ product: inventorySchema, movement: movementSchema, idempotent: t.Boolean() }),
      201: t.Object({ product: inventorySchema, movement: movementSchema, idempotent: t.Boolean() }),
    },
    detail: { tags: ['Inventory'], security: mutationSecurity, summary: 'Registrar movimentação manual auditada de estoque físico' },
  })
  .post('/items/:id/archive', async ({ params, body, request }) => {
    const result = await inventory(request).archiveProduct(params.id, body);
    return {
      product: serializeProduct(result.product),
      channelMappingsCount: result.channelMappingsCount,
      disabledSyncCount: result.disabledSyncCount,
    };
  }, {
    params: t.Object({ id: uuid }),
    body: archiveBody,
    response: {
      200: t.Object({
        product: inventorySchema,
        channelMappingsCount: t.Integer({ minimum: 0 }),
        disabledSyncCount: t.Integer({ minimum: 0 }),
      }),
    },
    detail: { tags: ['Inventory'], security: mutationSecurity, summary: 'Arquivar produto preservando histórico, pedidos e ledger' },
  })
  .post('/items/:id/restore', async ({ params, body, request }) => {
    const product = await inventory(request).restoreProduct(params.id, body);
    return serializeProduct(product);
  }, {
    params: t.Object({ id: uuid }),
    body: restoreBody,
    response: { 200: inventorySchema },
    detail: { tags: ['Inventory'], security: mutationSecurity, summary: 'Restaurar produto arquivado para rascunho ou ativo' },
  });
