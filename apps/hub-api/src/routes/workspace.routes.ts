import { PrimaryReferenceKindSchema, StockAuthorityPolicySchema } from '@omnihub/canonical-ir';
import type { Database } from '@omnihub/database';
import { Elysia, t } from 'elysia';
import { HubError } from '../errors';
import type { AuthenticatedSession } from '../plugins/auth';
import type { WorkspaceContext } from '../services/context';
import { WorkspaceCatalogService } from '../services/workspace-catalog.service';

const uuid = t.String({ format: 'uuid' });
const nullableString = t.Nullable(t.String());

const primarySourceSchema = t.Object({
  kind: PrimaryReferenceKindSchema,
  id: uuid,
  name: t.String(),
  state: t.Union([t.Literal('ACTIVE'), t.Literal('DISABLED')]),
  platform: t.Optional(t.String()),
  transportMode: t.Optional(t.String()),
  contract: t.Optional(t.String()),
});

const auditEventSchema = t.Object({
  id: uuid,
  eventType: t.Union([
    t.Literal('PRIMARY_SET'),
    t.Literal('PRIMARY_CLEARED'),
    t.Literal('PRIMARY_INVALIDATED'),
    t.Literal('STOCK_AUTHORITY_CHANGED'),
  ]),
  previousPrimaryKind: t.Nullable(PrimaryReferenceKindSchema),
  previousPrimaryId: t.Nullable(uuid),
  nextPrimaryKind: t.Nullable(PrimaryReferenceKindSchema),
  nextPrimaryId: t.Nullable(uuid),
  previousStockAuthority: t.Nullable(StockAuthorityPolicySchema),
  nextStockAuthority: t.Nullable(StockAuthorityPolicySchema),
  reason: nullableString,
  createdAt: t.String({ format: 'date-time' }),
});

const settingsResponse = t.Object({
  primarySource: t.Nullable(primarySourceSchema),
  primarySelectionPending: t.Boolean(),
  primaryPendingReason: nullableString,
  stockAuthority: StockAuthorityPolicySchema,
  revision: t.Integer({ minimum: 1 }),
  updatedAt: t.String({ format: 'date-time' }),
  authorityChangeBlocked: t.Boolean(),
  authorityBlockReasons: t.Array(t.Union([
    t.Literal('ACTIVE_RESERVATIONS'),
    t.Literal('OPEN_ORDERS'),
    t.Literal('PENDING_JOBS'),
    t.Literal('PENDING_DISPATCHES'),
    t.Literal('ACTIVE_RECONCILIATION'),
  ])),
  activeErpAvailable: t.Boolean(),
  recentAudit: t.Array(auditEventSchema),
});

const setPrimaryBody = t.Object({
  expectedRevision: t.Integer({ minimum: 1, maximum: 2_147_483_647 }),
  primary: t.Nullable(t.Object({
    kind: PrimaryReferenceKindSchema,
    id: uuid,
  }, { additionalProperties: false })),
  reason: t.Optional(t.Nullable(t.String({ maxLength: 200 }))),
}, { additionalProperties: false });

const setStockAuthorityBody = t.Object({
  expectedRevision: t.Integer({ minimum: 1, maximum: 2_147_483_647 }),
  stockAuthority: StockAuthorityPolicySchema,
  reason: t.Optional(t.Nullable(t.String({ maxLength: 200 }))),
}, { additionalProperties: false });

function rejectUnknownKeys(body: unknown, allowed: Record<string, unknown>) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return;
  if (Object.keys(body).some(key => !Object.hasOwn(allowed, key))) {
    throw new HubError(422, 'VALIDATION_ERROR', 'Parâmetros incompatíveis com o contrato da API.');
  }
}

export function workspaceRoutes(
  db: Database,
  scope: (request: Request) => WorkspaceContext,
  session: (request: Request) => AuthenticatedSession,
) {
  const service = new WorkspaceCatalogService(db);
  const read = { tags: ['Workspace'], security: [{ sessionCookie: [] }] };
  const mutation = { tags: ['Workspace'], security: [{ sessionCookie: [], csrfHeader: [], turnstileHeader: [] }] };

  return new Elysia({ prefix: '/api/v1/workspace' })
    .onTransform(({ request, body }) => {
      if (request.method !== 'PATCH' || !body || typeof body !== 'object' || Array.isArray(body)) return;
      const path = new URL(request.url).pathname.replace(/\/+$/, '');
      if (path === '/api/v1/workspace/catalog-settings/primary') {
        rejectUnknownKeys(body, setPrimaryBody.properties);
        const primary = (body as { primary?: unknown }).primary;
        if (primary && typeof primary === 'object' && !Array.isArray(primary)) {
          rejectUnknownKeys(primary, { kind: true, id: true });
        }
      } else if (path === '/api/v1/workspace/catalog-settings/stock-authority') {
        rejectUnknownKeys(body, setStockAuthorityBody.properties);
      }
    })
    .get('/catalog-settings', ({ request }) => service.getSettings(scope(request)), {
      response: { 200: settingsResponse },
      detail: { ...read, summary: 'Consultar preferência de conexão principal e autoridade de estoque físico do negócio' },
    })
    .patch('/catalog-settings/primary', ({ request, body }) => service.setPrimaryReference(scope(request), session(request).account.user.id, body), {
      body: setPrimaryBody,
      response: { 200: settingsResponse },
      detail: { ...mutation, summary: 'Definir ou limpar a conexão/ERP principal de referência do negócio' },
    })
    .patch('/catalog-settings/stock-authority', ({ request, body }) => service.setStockAuthority(scope(request), session(request).account.user.id, body), {
      body: setStockAuthorityBody,
      response: { 200: settingsResponse },
      detail: { ...mutation, summary: 'Alterar a política de origem do estoque físico (somente em estado sem pendências)' },
    });
}
