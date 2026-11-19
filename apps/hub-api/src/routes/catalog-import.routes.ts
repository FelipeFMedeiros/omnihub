import {
  CatalogImportConflictCodeSchema,
  CatalogImportItemOutcomeSchema,
  CatalogImportJobModeSchema,
  CatalogImportJobStatusSchema,
  CatalogImportPlanActionSchema,
  ExternalCatalogItemSchema,
  ExternalCatalogSourceKindSchema,
  ExternalCatalogStockSemanticsSchema,
} from '@omnihub/canonical-ir';
import type { Database } from '@omnihub/database';
import { Elysia, t } from 'elysia';
import type { PipelineRuntime } from '../config/runtime';
import { HubError } from '../errors';
import type { AuthenticatedSession } from '../plugins/auth';
import { CatalogImportService } from '../services/catalog-import.service';
import type { WorkspaceContext } from '../services/context';

const uuid = t.String({ format: 'uuid' });
const nullable = t.Nullable(t.String());
const read = { tags: ['Catalog Import'], security: [{ sessionCookie: [] }] };
const mutation = { tags: ['Catalog Import'], security: [{ sessionCookie: [], csrfHeader: [], turnstileHeader: [] }] };

const statusFilterSchema = t.Union([t.Literal('ALL'), t.Literal('ACTIVE'), t.Literal('PAUSED'), t.Literal('CLOSED')]);

const sourceViewSchema = t.Object({
  kind: ExternalCatalogSourceKindSchema,
  id: uuid,
  name: t.String(),
  platform: t.Optional(t.String()),
  transportMode: t.Optional(t.String()),
  providerKind: t.Optional(t.Union([t.Literal('OPERATOR_EXTERNAL'), t.Literal('MANAGED_MOCK_TEMPLATE')])),
  state: t.Union([t.Literal('ACTIVE'), t.Literal('DISABLED')]),
  supported: t.Boolean(),
  unsupportedCode: nullable,
  unsupportedReason: nullable,
  isPrimaryReference: t.Boolean(),
  stockSemantics: ExternalCatalogStockSemanticsSchema,
  stockSemanticsNotice: t.String(),
});

const matchedProductSchema = t.Object({
  id: uuid,
  sku: t.String(),
  title: t.String(),
  status: t.Union([t.Literal('DRAFT'), t.Literal('ACTIVE'), t.Literal('ARCHIVED')]),
  basePriceCents: t.Number(),
  currentStock: t.Number(),
  reservedStock: t.Number(),
  revision: t.Number(),
});

const evaluatedItemSchema = t.Object({
  item: ExternalCatalogItemSchema,
  effectiveSku: nullable,
  plan: CatalogImportPlanActionSchema,
  conflictCode: t.Nullable(CatalogImportConflictCodeSchema),
  conflictMessage: nullable,
  matchedProduct: t.Nullable(matchedProductSchema),
  existingMappingId: t.Nullable(uuid),
  proposedInitialStock: t.Number(),
  warnings: t.Array(t.String()),
});

const selectedItemInputSchema = t.Object({
  externalItemId: t.String({ minLength: 1, maxLength: 150 }),
  externalVariantId: t.Optional(t.String({ maxLength: 100 })),
  expectedRemoteRevision: t.String({ minLength: 8, maxLength: 64 }),
  skuOverride: t.Optional(t.Nullable(t.String({ maxLength: 100 }))),
}, { additionalProperties: false });

const previewBodySchema = t.Object({
  sourceKind: ExternalCatalogSourceKindSchema,
  sourceId: uuid,
  mode: CatalogImportJobModeSchema,
  applyInitialStock: t.Optional(t.Boolean()),
  statusFilter: t.Optional(statusFilterSchema),
  selectedItems: t.Optional(t.Array(selectedItemInputSchema, { maxItems: 100 })),
  limit: t.Optional(t.Integer({ minimum: 1, maximum: 50 })),
  offset: t.Optional(t.Integer({ minimum: 0, maximum: 1000 })),
}, { additionalProperties: false });

const startJobBodySchema = t.Object({
  idempotencyKey: t.String({ minLength: 8, maxLength: 120 }),
  sourceKind: ExternalCatalogSourceKindSchema,
  sourceId: uuid,
  mode: CatalogImportJobModeSchema,
  applyInitialStock: t.Optional(t.Boolean()),
  statusFilter: t.Optional(statusFilterSchema),
  selectedItems: t.Optional(t.Array(selectedItemInputSchema, { maxItems: 100 })),
  maxItems: t.Optional(t.Integer({ minimum: 1, maximum: 1000 })),
  pageSize: t.Optional(t.Integer({ minimum: 1, maximum: 50 })),
}, { additionalProperties: false });

const resumeBodySchema = t.Object({
  pageSize: t.Optional(t.Integer({ minimum: 1, maximum: 50 })),
}, { additionalProperties: false });

const jobItemViewSchema = t.Object({
  id: uuid,
  externalItemId: t.String(),
  externalVariantId: t.String(),
  externalSku: nullable,
  effectiveSku: nullable,
  title: t.String(),
  remoteRevision: t.String(),
  plannedAction: CatalogImportPlanActionSchema,
  outcome: CatalogImportItemOutcomeSchema,
  conflictCode: t.Nullable(CatalogImportConflictCodeSchema),
  errorMessage: nullable,
  productId: t.Nullable(uuid),
  mappingId: t.Nullable(uuid),
  updatedAt: t.String(),
});

const jobViewSchema = t.Object({
  id: uuid,
  idempotencyKey: t.String(),
  sourceKind: ExternalCatalogSourceKindSchema,
  sourceId: uuid,
  sourceName: t.String(),
  mode: CatalogImportJobModeSchema,
  status: CatalogImportJobStatusSchema,
  applyInitialStock: t.Boolean(),
  nextCursor: nullable,
  currentOffset: t.Number(),
  pagesProcessed: t.Number(),
  totalDiscovered: t.Number(),
  eligibleCount: t.Number(),
  processedCount: t.Number(),
  createdCount: t.Number(),
  linkedCount: t.Number(),
  updatedCount: t.Number(),
  skippedCount: t.Number(),
  conflictCount: t.Number(),
  failedCount: t.Number(),
  resumable: t.Boolean(),
  errorCode: nullable,
  errorMessage: nullable,
  createdAt: t.String(),
  updatedAt: t.String(),
  finishedAt: nullable,
  items: t.Optional(t.Array(jobItemViewSchema)),
});

export function catalogImportRoutes(
  db: Database,
  runtime: PipelineRuntime,
  scope: (request: Request) => WorkspaceContext,
  session: (request: Request) => AuthenticatedSession,
) {
  const service = new CatalogImportService(db, runtime);

  return new Elysia()
    .onTransform(({ request, body }) => {
      if (request.method !== 'POST' || !body || typeof body !== 'object' || Array.isArray(body)) return;
      const path = new URL(request.url).pathname.replace(/\/+$/, '');
      const schema =
        path === '/api/v1/catalog-import/preview'
          ? previewBodySchema
          : path === '/api/v1/catalog-import/jobs'
            ? startJobBodySchema
            : path.endsWith('/resume')
              ? resumeBodySchema
              : t.Object({});
      if (Object.keys(body).some(key => !Object.hasOwn(schema.properties, key))) {
        throw new HubError(422, 'VALIDATION_ERROR', 'Parâmetros incompatíveis com o contrato da API.');
      }
    })
    .get('/api/v1/catalog-import/sources', ({ request }) => service.listSources(scope(request)), {
      response: {
        200: t.Object({
          primaryReference: t.Nullable(t.Object({ kind: ExternalCatalogSourceKindSchema, id: uuid })),
          sources: t.Array(sourceViewSchema),
        }),
      },
      detail: { ...read, summary: 'Listar origens disponíveis e capacidades de importação de catálogo' },
    })
    .get(
      '/api/v1/catalog-import/sources/:sourceKind/:sourceId/items',
      ({ request, params, query }) =>
        service.browseRemoteCatalog(scope(request), params.sourceKind, params.sourceId, {
          limit: query.limit,
          offset: query.offset,
          cursor: query.cursor,
          status: query.status,
          q: query.q,
          applyInitialStock: query.applyInitialStock === 'true',
        }),
      {
        params: t.Object({
          sourceKind: ExternalCatalogSourceKindSchema,
          sourceId: uuid,
        }),
        query: t.Object({
          limit: t.Optional(t.Integer({ minimum: 1, maximum: 50 })),
          offset: t.Optional(t.Integer({ minimum: 0, maximum: 1000 })),
          cursor: t.Optional(t.String({ maxLength: 300 })),
          status: t.Optional(statusFilterSchema),
          q: t.Optional(t.String({ maxLength: 150 })),
          applyInitialStock: t.Optional(t.Union([t.Literal('true'), t.Literal('false')])),
        }),
        response: {
          200: t.Object({
            source: t.Object({
              kind: ExternalCatalogSourceKindSchema,
              id: uuid,
              name: t.String(),
              stockSemantics: ExternalCatalogStockSemanticsSchema,
            }),
            items: t.Array(evaluatedItemSchema),
            paging: t.Object({
              total: t.Nullable(t.Number()),
              limit: t.Number(),
              offset: t.Number(),
              nextCursor: nullable,
              hasMore: t.Boolean(),
            }),
            summary: t.Object({
              totalOnPage: t.Number(),
              createCount: t.Number(),
              linkCount: t.Number(),
              updateCount: t.Number(),
              skipCount: t.Number(),
              conflictCount: t.Number(),
            }),
            warnings: t.Array(t.String()),
          }),
        },
        detail: { ...read, summary: 'Consultar página de catálogo remoto e avaliar plano de importação sem gravar no banco' },
      },
    )
    .post('/api/v1/catalog-import/preview', ({ request, body }) => service.previewImport(scope(request), body), {
      body: previewBodySchema,
      response: {
        200: t.Object({
          mode: CatalogImportJobModeSchema,
          source: t.Object({ kind: ExternalCatalogSourceKindSchema, id: uuid, name: t.String() }),
          applyInitialStock: t.Boolean(),
          items: t.Array(evaluatedItemSchema),
          paging: t.Optional(t.Object({
            total: t.Nullable(t.Number()),
            limit: t.Number(),
            offset: t.Number(),
            nextCursor: nullable,
            hasMore: t.Boolean(),
          })),
          missingExternalRefs: t.Array(t.String()),
          summary: t.Object({
            evaluatedCount: t.Number(),
            createCount: t.Number(),
            linkCount: t.Number(),
            updateCount: t.Number(),
            skipCount: t.Number(),
            conflictCount: t.Number(),
          }),
        }),
      },
      detail: { ...mutation, summary: 'Gerar prévia somente leitura de importação selecionada ou completa' },
    })
    .get('/api/v1/catalog-import/jobs', ({ request, query }) => service.listJobs(scope(request), query.limit), {
      query: t.Object({ limit: t.Optional(t.Integer({ minimum: 1, maximum: 50 })) }),
      response: { 200: t.Object({ data: t.Array(jobViewSchema) }) },
      detail: { ...read, summary: 'Listar execuções de importação de catálogo do negócio' },
    })
    .post('/api/v1/catalog-import/jobs', ({ request, body }) => service.startOrResumeJob(scope(request), session(request).account.user.id, body), {
      body: startJobBodySchema,
      response: { 200: jobViewSchema },
      detail: { ...mutation, summary: 'Confirmar e executar importação de catálogo (selecionados ou todos) de forma idempotente' },
    })
    .get('/api/v1/catalog-import/jobs/:id', ({ request, params }) => service.getJob(scope(request), params.id), {
      params: t.Object({ id: uuid }),
      response: { 200: jobViewSchema },
      detail: { ...read, summary: 'Consultar detalhes e resultados por item de uma importação de catálogo' },
    })
    .post('/api/v1/catalog-import/jobs/:id/resume', ({ request, params, body }) => service.resumeJob(scope(request), session(request).account.user.id, params.id, body ?? {}), {
      params: t.Object({ id: uuid }),
      body: t.Optional(resumeBodySchema),
      response: { 200: jobViewSchema },
      detail: { ...mutation, summary: 'Retomar uma importação de catálogo interrompida ou com falhas parciais' },
    });
}
