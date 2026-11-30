import {
  CatalogChannelMetadataSchema,
  CatalogChannelOverridesSchema,
  CatalogDestinationCapabilitiesSchema,
  CatalogDestinationKindSchema,
  CatalogExternalStatusNullableSchema,
  CatalogSyncOperationTypeSchema,
  CatalogSyncSafeActionSchema,
  CatalogSyncStatusSchema,
} from '@omnihub/canonical-ir';
import type { Database } from '@omnihub/database';
import { Elysia, t } from 'elysia';
import type { PipelineRuntime } from '../config/runtime';
import { HubError } from '../errors';
import type { AuthenticatedSession } from '../plugins/auth';
import { CatalogSyncService } from '../services/catalog-sync.service';
import type { WorkspaceContext } from '../services/context';

const uuid = t.String({ format: 'uuid' });
const nullable = t.Nullable(t.String());
const read = { tags: ['Catalog Sync'], security: [{ sessionCookie: [] }] };
const mutation = { tags: ['Catalog Sync'], security: [{ sessionCookie: [], csrfHeader: [], turnstileHeader: [] }] };

const publishActionSchema = t.Union([
  t.Literal('LINK_EXISTING'),
  t.Literal('PUBLISH_NEW'),
  t.Literal('UPDATE_CATALOG'),
  t.Literal('SYNC_STOCK'),
]);

const publishTargetSchema = t.Object({
  destinationKind: CatalogDestinationKindSchema,
  destinationId: uuid,
  action: publishActionSchema,
  externalItemId: t.Optional(t.Nullable(t.String({ maxLength: 150 }))),
  externalVariantId: t.Optional(t.Nullable(t.String({ maxLength: 100 }))),
  autoSyncCatalog: t.Optional(t.Boolean()),
  autoSyncStock: t.Optional(t.Boolean()),
  overrides: t.Optional(CatalogChannelOverridesSchema),
  channelMetadata: t.Optional(CatalogChannelMetadataSchema),
  forceOverwriteConflict: t.Optional(t.Boolean()),
}, { additionalProperties: false });

const publishBodySchema = t.Object({
  idempotencyKey: t.String({ minLength: 8, maxLength: 120 }),
  consentConfirmed: t.Boolean(),
  targets: t.Array(publishTargetSchema, { minItems: 1, maxItems: 20 }),
}, { additionalProperties: false });

const configPatchBodySchema = t.Object({
  autoSyncCatalog: t.Optional(t.Boolean()),
  autoSyncStock: t.Optional(t.Boolean()),
  overrides: t.Optional(CatalogChannelOverridesSchema),
  channelMetadata: t.Optional(CatalogChannelMetadataSchema),
}, { additionalProperties: false });

const retryBodySchema = t.Object({
  forceOverwriteConflict: t.Optional(t.Boolean()),
}, { additionalProperties: false });

const operationViewSchema = t.Object({
  id: uuid,
  idempotencyKey: t.String(),
  productId: uuid,
  destinationKind: CatalogDestinationKindSchema,
  destinationId: uuid,
  destinationName: t.String(),
  operationType: CatalogSyncOperationTypeSchema,
  productRevision: t.Number(),
  status: CatalogSyncStatusSchema,
  safeAction: CatalogSyncSafeActionSchema,
  externalItemId: nullable,
  externalVariantId: t.String(),
  correlationId: t.String(),
  attempts: t.Number(),
  errorCode: nullable,
  errorMessage: nullable,
  resultSnapshot: t.Unknown(),
  createdAt: t.String(),
  updatedAt: t.String(),
  finishedAt: nullable,
});

const destinationBindingSchema = t.Object({
  destinationKind: CatalogDestinationKindSchema,
  destinationId: uuid,
  destinationName: t.String(),
  platform: nullable,
  transportMode: nullable,
  providerKind: t.Nullable(t.Union([t.Literal('OPERATOR_EXTERNAL'), t.Literal('MANAGED_MOCK_TEMPLATE')])),
  destinationState: t.Union([t.Literal('ACTIVE'), t.Literal('DISABLED')]),
  capabilities: CatalogDestinationCapabilitiesSchema,
  linked: t.Boolean(),
  mappingId: t.Nullable(uuid),
  externalItemId: nullable,
  externalVariantId: t.String(),
  externalStatus: CatalogExternalStatusNullableSchema,
  autoSyncCatalog: t.Boolean(),
  autoSyncStock: t.Boolean(),
  consentRecordedAt: nullable,
  overrides: CatalogChannelOverridesSchema,
  channelMetadata: CatalogChannelMetadataSchema,
  lastPublishedProductRevision: t.Nullable(t.Number()),
  lastKnownRemoteRevision: nullable,
  lastOperationId: t.Nullable(uuid),
  lastOperationStatus: t.Nullable(CatalogSyncStatusSchema),
  lastSafeAction: CatalogSyncSafeActionSchema,
  lastSyncedAt: nullable,
  lastErrorCode: nullable,
  lastErrorMessage: nullable,
  outOfDate: t.Boolean(),
});

function rejectUnknownKeys(body: unknown, allowed: Record<string, unknown>) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return;
  if (Object.keys(body).some(key => !Object.hasOwn(allowed, key))) {
    throw new HubError(422, 'VALIDATION_ERROR', 'Parâmetros incompatíveis com o contrato da API.');
  }
}

export function catalogSyncRoutes(
  db: Database,
  runtime: PipelineRuntime,
  scope: (request: Request) => WorkspaceContext,
  session: (request: Request) => AuthenticatedSession,
) {
  const service = runtime.catalogSync ?? new CatalogSyncService(db, runtime);

  return new Elysia()
    .onTransform(({ request, body }) => {
      if (!['POST', 'PATCH'].includes(request.method) || !body || typeof body !== 'object' || Array.isArray(body)) return;
      const path = new URL(request.url).pathname.replace(/\/+$/, '');
      if (request.method === 'POST' && /^\/api\/v1\/catalog-sync\/products\/[^/]+\/publish$/.test(path)) {
        rejectUnknownKeys(body, publishBodySchema.properties);
      } else if (request.method === 'PATCH' && /^\/api\/v1\/catalog-sync\/products\/[^/]+\/destinations\/[^/]+\/[^/]+\/config$/.test(path)) {
        rejectUnknownKeys(body, configPatchBodySchema.properties);
      } else if (request.method === 'POST' && /^\/api\/v1\/catalog-sync\/operations\/[^/]+\/retry$/.test(path)) {
        rejectUnknownKeys(body, retryBodySchema.properties);
      }
    })
    .get('/api/v1/catalog-sync/products/:productId/destinations', ({ request, params }) => {
      return service.listProductDestinations(scope(request), params.productId);
    }, {
      params: t.Object({ productId: uuid }),
      response: {
        200: t.Object({
          product: t.Object({
            id: uuid,
            sku: t.String(),
            title: t.String(),
            status: t.Union([t.Literal('DRAFT'), t.Literal('ACTIVE'), t.Literal('ARCHIVED')]),
            basePriceCents: t.Number(),
            availableStock: t.Number(),
            revision: t.Number(),
          }),
          destinations: t.Array(destinationBindingSchema),
          recentOperations: t.Array(operationViewSchema),
        }),
      },
      detail: { ...read, summary: 'Consultar matriz de capacidades, vínculos, overrides e operações de sincronização por produto' },
    })
    .get('/api/v1/catalog-sync/connections/:connectionId/seller-capabilities', ({ request, params }) => {
      return service.inspectSellerCapabilities(scope(request), params.connectionId);
    }, {
      params: t.Object({ connectionId: uuid }),
      detail: { ...read, summary: 'Consultar capacidades e modelo (clássico vs User Products) da conta Mercado Livre conectada' },
    })
    .get('/api/v1/catalog-sync/connections/:connectionId/categories/predict', ({ request, params, query }) => {
      return service.predictCategories(scope(request), params.connectionId, query.q);
    }, {
      params: t.Object({ connectionId: uuid }),
      query: t.Object({ q: t.String({ minLength: 1, maxLength: 120 }) }),
      detail: { ...read, summary: 'Sugerir categorias MLB compatíveis para publicação no Mercado Livre' },
    })
    .get('/api/v1/catalog-sync/connections/:connectionId/categories/:categoryId', ({ request, params }) => {
      return service.inspectCategory(scope(request), params.connectionId, params.categoryId);
    }, {
      params: t.Object({ connectionId: uuid, categoryId: t.String({ pattern: '^MLB[0-9]+$' }) }),
      detail: { ...read, summary: 'Consultar regras e atributos obrigatórios de uma categoria MLB sem inventar dados' },
    })
    .post('/api/v1/catalog-sync/products/:productId/publish', ({ request, params, body }) => {
      const s = session(request);
      return service.publishToDestinations(scope(request), s.account.user.id, params.productId, body);
    }, {
      params: t.Object({ productId: uuid }),
      body: publishBodySchema,
      response: {
        200: t.Object({
          productId: uuid,
          productRevision: t.Number(),
          summary: t.Object({
            applied: t.Number(),
            pending: t.Number(),
            requiresData: t.Number(),
            unsupported: t.Number(),
            conflict: t.Number(),
            uncertain: t.Number(),
            failed: t.Number(),
          }),
          operations: t.Array(operationViewSchema),
        }),
      },
      detail: { ...mutation, summary: 'Publicar, vincular ou sincronizar produto nos destinos selecionados com outbox durável e resultado independente por destino' },
    })
    .patch('/api/v1/catalog-sync/products/:productId/destinations/:destinationKind/:destinationId/config', ({ request, params, body }) => {
      const s = session(request);
      return service.updateDestinationConfig(scope(request), s.account.user.id, params.productId, params.destinationKind, params.destinationId, body);
    }, {
      params: t.Object({
        productId: uuid,
        destinationKind: CatalogDestinationKindSchema,
        destinationId: uuid,
      }),
      body: configPatchBodySchema,
      response: { 200: destinationBindingSchema },
      detail: { ...mutation, summary: 'Configurar política de atualização e overrides específicos por destino sem alterar o produto canônico' },
    })
    .post('/api/v1/catalog-sync/operations/:operationId/retry', ({ request, params, body }) => {
      const s = session(request);
      return service.retryOperation(scope(request), s.account.user.id, params.operationId, body ?? {});
    }, {
      params: t.Object({ operationId: uuid }),
      body: t.Optional(retryBodySchema),
      response: { 200: operationViewSchema },
      detail: { ...mutation, summary: 'Retentar operação falha ou resolver conflito com confirmação explícita (recusa operações incertas)' },
    })
    .post('/api/v1/catalog-sync/operations/:operationId/reconcile', ({ request, params }) => {
      const s = session(request);
      return service.reconcileUncertainOperation(scope(request), s.account.user.id, params.operationId);
    }, {
      params: t.Object({ operationId: uuid }),
      response: { 200: operationViewSchema },
      detail: { ...mutation, summary: 'Verificar na origem uma publicação com resultado incerto sem repetir POST' },
    });
}
