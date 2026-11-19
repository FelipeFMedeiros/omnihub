import { Elysia, t } from 'elysia';
import type { Database } from '@omnihub/database';
import type { PipelineRuntime } from '../config/runtime';
import { HubError } from '../errors';
import type { AuthenticatedSession } from '../plugins/auth';
import { ConnectionsService } from '../services/connections.service';
import type { WorkspaceContext } from '../services/context';

const uuid = t.String({ format: 'uuid' }), nullable = t.Nullable(t.String());
const item = t.Object({ id: uuid, name: t.String(), platform: t.String(), transportMode: t.String(), state: t.String(), status: t.String(), createdAt: t.String(), checkedAt: nullable, checkStatus: nullable, latencyMs: t.Nullable(t.Number()) });
const params = t.Object({ id: uuid });
const mutation = { tags: ['Connections'], security: [{ sessionCookie: [], csrfHeader: [], turnstileHeader: [] }] };
const read = { tags: ['Connections'], security: [{ sessionCookie: [] }] };
const erpItemSchema = t.Object({
  id: uuid,
  name: t.String(),
  state: t.String(),
  contract: t.String(),
  providerKind: t.Optional(t.Union([t.Literal('OPERATOR_EXTERNAL'), t.Literal('MANAGED_MOCK_TEMPLATE')])),
  inMemorySimulator: t.Optional(t.Boolean()),
});
const erpList = t.Object({ data: t.Array(erpItemSchema) });
const erpStatusSchema = t.Object({
  destinationId: uuid,
  name: t.String(),
  state: t.Union([t.Literal('ACTIVE'), t.Literal('DISABLED')]),
  providerKind: t.Union([t.Literal('OPERATOR_EXTERNAL'), t.Literal('MANAGED_MOCK_TEMPLATE')]),
  contract: t.Literal('MOCK_ERP_V1'),
  reachable: t.Boolean(),
  inMemorySimulator: t.Literal(true),
  inMemoryLimitNotice: t.String(),
  instanceStartedAt: nullable,
  catalogCount: t.Number(),
  warehouseSkuCount: t.Number(),
  receiptsCount: t.Number(),
  coherent: t.Nullable(t.Boolean()),
  quiescent: t.Boolean(),
  missingErpReceiptsCount: t.Number(),
  unexpectedErpReceiptsCount: t.Number(),
  unexpectedWarehouseSkusCount: t.Number(),
  mismatchedSkusCount: t.Number(),
  needsReconciliation: t.Boolean(),
});
const erpCatalogEntrySchema = t.Object({
  id: t.String(),
  sku: t.String(),
  title: t.String(),
  description: nullable,
  imageUrl: nullable,
  basePriceCents: t.Number(),
  status: t.Union([t.Literal('ACTIVE'), t.Literal('INACTIVE')]),
  variantGroup: nullable,
  variantLabel: nullable,
  revision: t.Number(),
  updatedAt: t.String(),
  warehouseStock: t.Number(),
});
const erpCatalogItemBody = t.Object({
  sku: t.String({ minLength: 1, maxLength: 100 }),
  title: t.String({ minLength: 1, maxLength: 500 }),
  basePriceCents: t.Integer({ minimum: 1, maximum: 2_147_483_647 }),
  warehouseStock: t.Optional(t.Integer({ minimum: 0, maximum: 2_147_483_647 })),
  description: t.Optional(t.Nullable(t.String({ maxLength: 4000 }))),
  imageUrl: t.Optional(t.Nullable(t.String({ maxLength: 1000 }))),
  variantGroup: t.Optional(t.Nullable(t.String({ maxLength: 120 }))),
  variantLabel: t.Optional(t.Nullable(t.String({ maxLength: 120 }))),
  status: t.Optional(t.Union([t.Literal('ACTIVE'), t.Literal('INACTIVE')])),
}, { additionalProperties: false });
const createBody = t.Object({ name: t.String({ minLength: 1, maxLength: 120 }), platform: t.Union([t.Literal('MERCADO_LIVRE'), t.Literal('AMAZON'), t.Literal('SHOPEE')]), transportMode: t.Union([t.Literal('LOCAL_FIXTURE'), t.Literal('OFFICIAL_TEST_USER')]) }, { additionalProperties: false });
const confirmBody = t.Object({ attemptId: uuid }, { additionalProperties: false });
const simulationBody = t.Object({ scenario: t.Union([t.Literal('PAID'), t.Literal('INVALID_TOTAL')]) }, { additionalProperties: false });
const selectBody = t.Object({ destinationId: uuid }, { additionalProperties: false });
export function connectionRoutes(db: Database, runtime: PipelineRuntime, scope: (request: Request) => WorkspaceContext, session: (request: Request) => AuthenticatedSession) {
  const service = runtime.connectionRuntime?.service ?? new ConnectionsService(db);
  const manager = () => { if (!runtime.connectionRuntime) throw new HubError(503, 'CONNECTION_RUNTIME_UNAVAILABLE', 'Runtime de conexões indisponível.'); return runtime.connectionRuntime; };
  const erpPool = () => { if (!runtime.managedMockErp) throw new HubError(503, 'ERP_POOL_UNAVAILABLE', 'Gerenciador de Mock ERP indisponível.'); return runtime.managedMockErp; };
  return new Elysia()
    .onTransform(({ request, body }) => {
      // Elysia normally cleans additional properties; these mutation contracts reject
      // them before normalization, retaining the existing TASK-005/013 behavior elsewhere.
      if (request.method !== 'POST' || !body || typeof body !== 'object' || Array.isArray(body)) return;
      const path = new URL(request.url).pathname.replace(/\/+$/, '');
      const schema =
        path === '/api/v1/connections' ? createBody
          : path.endsWith('/oauth/confirm') ? confirmBody
          : path.endsWith('/simulate') ? simulationBody
          : path === '/api/v1/erp-destinations/select' ? selectBody
          : /^\/api\/v1\/erp-destinations\/[^/]+\/catalog$/.test(path) ? erpCatalogItemBody
          : t.Object({});
      if (Object.keys(body).some(key => !Object.hasOwn(schema.properties, key))) throw new HubError(422, 'VALIDATION_ERROR', 'Parâmetros incompatíveis com o contrato da API.');
    })
    .get('/api/v1/connections', ({ request }) => service.list(scope(request)), { response: { 200: t.Object({ data: t.Array(item) }) }, detail: read })
    .post('/api/v1/connections', async ({ request, body, status }) => { const result = await service.create(scope(request), body); await runtime.connectionRuntime?.reconcile(); return status(201, result); }, {
      body: createBody, response: { 201: item }, detail: mutation,
    })
    .post('/api/v1/connections/:id/oauth/start', ({ request, params }) => service.start(session(request), params.id), { params, response: { 200: t.Object({ attemptId: uuid, authorizationUrl: t.String(), expiresAt: t.String() }) }, detail: mutation })
    .post('/api/v1/connections/:id/reconnect', ({ request, params }) => service.start(session(request), params.id), { params, response: { 200: t.Object({ attemptId: uuid, authorizationUrl: t.String(), expiresAt: t.String() }) }, detail: mutation })
    .get('/api/v1/connections/:id/oauth', ({ request, params }) => service.poll(session(request), params.id), { params, response: { 200: t.Object({ attempt: t.Nullable(t.Object({ attemptId: uuid, status: t.String(), expiresAt: t.String() })) }) }, detail: read })
    .post('/api/v1/connections/:id/oauth/confirm', async ({ request, params, body }) => { const result = await service.confirm(session(request), params.id, body.attemptId); await runtime.connectionRuntime?.reconcile(); return result; }, { params, body: confirmBody, response: { 200: item }, detail: mutation })
    .post('/api/v1/connections/:id/disable', ({ request, params }) => service.disable(scope(request), params.id, session(request).account.user.id), { params, response: { 200: item }, detail: mutation })
    .post('/api/v1/connections/:id/check', ({ request, params }) => service.check(scope(request), params.id, () => {
      const gateway = runtime.pipelines?.find(p => p.context.workspaceId === scope(request).workspaceId && p.context.connectionId === params.id)?.gateway;
      if (!gateway) throw new HubError(503, 'CONNECTION_RUNTIME_UNAVAILABLE', 'Transporte local indisponível.'); return gateway.checkConnection();
    }), { params, response: { 200: item }, detail: mutation })
    .post('/api/v1/connections/:id/simulate', ({ request, params, body }) => manager().simulate(scope(request), params.id, body.scenario), { params, body: simulationBody, response: { 200: t.Object({ accepted: t.Boolean(), processingId: uuid, origin: t.String(), scenario: t.String() }) }, detail: { ...mutation, description: 'Fixture sintética versionada; parser e pipeline reais. Nenhum payload livre nem chamada oficial.' } })
    .get('/api/v1/erp-destinations', ({ request }) => manager().erpList(scope(request)), { response: { 200: erpList }, detail: read })
    .post('/api/v1/erp-destinations/select', ({ request, body }) => manager().selectErp(scope(request), body.destinationId, session(request).account.user.id), { body: selectBody, response: { 200: erpList }, detail: mutation })
    .post('/api/v1/erp-destinations/provision-mock', async ({ request, status }) => {
      const ctx = scope(request);
      const provisioned = await erpPool().provisionMockTemplate(ctx);
      const list = runtime.connectionRuntime ? await runtime.connectionRuntime.erpList(ctx) : { data: [provisioned.destination] };
      return status(provisioned.created ? 201 : 200, { ...provisioned, destinations: list.data });
    }, {
      response: {
        200: t.Object({ created: t.Boolean(), destination: erpItemSchema, inMemoryLimitNotice: t.String(), destinations: t.Array(erpItemSchema) }),
        201: t.Object({ created: t.Boolean(), destination: erpItemSchema, inMemoryLimitNotice: t.String(), destinations: t.Array(erpItemSchema) }),
      },
      detail: { ...mutation, summary: 'Preparar ou reutilizar o Mock ERP isolado permitido pelo servidor para este negócio' },
    })
    .get('/api/v1/erp-destinations/:id/status', ({ request, params }) => erpPool().getErpStatus(scope(request), params.id), {
      params,
      response: { 200: erpStatusSchema },
      detail: { ...read, summary: 'Consultar saúde, coerência com o Hub e estado em memória do Mock ERP' },
    })
    .post('/api/v1/erp-destinations/:id/reconcile', ({ request, params }) => erpPool().reconcileErp(scope(request), params.id), {
      params,
      response: {
        200: t.Object({
          reconciled: t.Literal(true),
          warehouseSkusSynced: t.Number(),
          receiptsRestored: t.Number(),
          adjustmentsRestored: t.Number(),
          status: erpStatusSchema,
        }),
      },
      detail: { ...mutation, summary: 'Executar reconciliação explícita com fence entre Hub e Mock ERP' },
    })
    .get('/api/v1/erp-destinations/:id/catalog', ({ request, params, query }) => erpPool().listErpCatalog(scope(request), params.id, query), {
      params,
      query: t.Object({
        limit: t.Optional(t.Integer({ minimum: 1, maximum: 100 })),
        offset: t.Optional(t.Integer({ minimum: 0, maximum: 2_147_483_647 })),
        q: t.Optional(t.String({ maxLength: 150 })),
      }),
      response: {
        200: t.Object({
          data: t.Array(erpCatalogEntrySchema),
          paging: t.Object({ total: t.Number(), limit: t.Number(), offset: t.Number(), hasMore: t.Boolean() }),
          instanceStartedAt: nullable,
        }),
      },
      detail: { ...read, summary: 'Listar catálogo de teste cadastrado no Mock ERP deste negócio' },
    })
    .post('/api/v1/erp-destinations/:id/catalog', async ({ request, params, body, status }) => {
      const result = await erpPool().upsertErpCatalogItem(scope(request), params.id, body);
      return status(result.created ? 201 : 200, result);
    }, {
      params,
      body: erpCatalogItemBody,
      response: {
        200: t.Object({ created: t.Boolean(), item: erpCatalogEntrySchema }),
        201: t.Object({ created: t.Boolean(), item: erpCatalogEntrySchema }),
      },
      detail: { ...mutation, summary: 'Cadastrar ou atualizar item de teste no Mock ERP sem disparar ERP_SYNC automático' },
    });
}
