import { createHmac, randomBytes } from 'node:crypto';
import { erpDestinations, workspaces, type Database } from '@omnihub/database';
import { and, eq } from 'drizzle-orm';
import { createMockErp, type MockErpCatalogItem, type MockErpTransport } from '../../../mock-erp/src/app';
import {
  approvedErpOriginForDestination,
  managedMockErpConfigKey,
  managedMockErpOrigin,
} from '../config/erp-target';
import type { ErpTargetBinding } from '../config/runtime';
import { HubError } from '../errors';
import {
  executeFencedErpReconciliation,
  inspectHubErpCoherence,
} from './business-provisioning.service';
import type { WorkspaceContext } from './context';
import { inTransaction, sqlState } from './transaction';

export const MOCK_ERP_IN_MEMORY_NOTICE =
  'O Mock ERP mantém catálogo, estoque físico e recibos apenas em memória; após reinício do servidor ou contêiner, execute a reconciliação explícita para restaurar o estado coerente a partir do Hub.';

export interface MockErpCatalogEntry extends MockErpCatalogItem {
  readonly warehouseStock: number;
}

export interface UpsertMockErpCatalogInput {
  readonly sku: string;
  readonly title: string;
  readonly basePriceCents: number;
  readonly warehouseStock?: number;
  readonly description?: string | null;
  readonly imageUrl?: string | null;
  readonly variantGroup?: string | null;
  readonly variantLabel?: string | null;
  readonly status?: 'ACTIVE' | 'INACTIVE';
}

export interface ErpDestinationStatusView {
  readonly destinationId: string;
  readonly name: string;
  readonly state: 'ACTIVE' | 'DISABLED';
  readonly providerKind: 'OPERATOR_EXTERNAL' | 'MANAGED_MOCK_TEMPLATE';
  readonly contract: 'MOCK_ERP_V1';
  readonly reachable: boolean;
  readonly inMemorySimulator: true;
  readonly inMemoryLimitNotice: string;
  readonly instanceStartedAt: string | null;
  readonly catalogCount: number;
  readonly warehouseSkuCount: number;
  readonly receiptsCount: number;
  readonly coherent: boolean | null;
  readonly quiescent: boolean;
  readonly missingErpReceiptsCount: number;
  readonly unexpectedErpReceiptsCount: number;
  readonly unexpectedWarehouseSkusCount: number;
  readonly mismatchedSkusCount: number;
  readonly needsReconciliation: boolean;
}

export interface ManagedMockErpProvisionResult {
  readonly created: boolean;
  readonly destination: {
    readonly id: string;
    readonly name: string;
    readonly state: 'ACTIVE' | 'DISABLED';
    readonly contract: 'MOCK_ERP_V1';
    readonly providerKind: 'MANAGED_MOCK_TEMPLATE';
    readonly inMemorySimulator: true;
  };
  readonly inMemoryLimitNotice: string;
}

interface ManagedInstanceEntry {
  readonly app: ReturnType<typeof createMockErp>;
  readonly binding: ErpTargetBinding;
  readonly workspaceId: string;
  readonly destinationId: string;
}

function deriveSecret(masterSecret: string, purpose: string, workspaceId: string, destinationId: string): string {
  return createHmac('sha256', masterSecret)
    .update(`omnihub:managed-mock-erp:v1:${purpose}:${workspaceId}:${destinationId}`)
    .digest('hex');
}

function buildHeaders(adminToken: string, hasJsonBody = false): Record<string, string> {
  return {
    Authorization: `Bearer ${adminToken}`,
    ...(hasJsonBody ? { 'Content-Type': 'application/json' } : {}),
  };
}

async function callErpJson<T>(
  target: ErpTargetBinding,
  path: string,
  init: { method?: 'GET' | 'POST' | 'PUT'; body?: unknown; timeoutMs?: number; allowStatuses?: readonly number[] } = {},
): Promise<{ status: number; data: T }> {
  const method = init.method ?? 'GET';
  const hasBody = init.body !== undefined;
  const request = new Request(`${target.url}${path}`, {
    method,
    headers: buildHeaders(target.adminToken, hasBody),
    ...(hasBody ? { body: JSON.stringify(init.body) } : {}),
    redirect: 'error',
    signal: AbortSignal.timeout(init.timeoutMs ?? 4_000),
  });
  let response: Response;
  try {
    response = await (target.transport ?? fetch)(request);
  } catch {
    throw new HubError(503, 'ERP_UNAVAILABLE', 'Destino Mock ERP indisponível no momento.');
  }
  const text = await response.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      parsed = null;
    }
  }
  if (!response.ok && !(init.allowStatuses?.includes(response.status))) {
    const remoteCode =
      parsed && typeof parsed === 'object' && 'error' in parsed && parsed.error && typeof parsed.error === 'object' && 'code' in parsed.error && typeof parsed.error.code === 'string'
        ? parsed.error.code
        : null;
    if (response.status === 409) {
      throw new HubError(409, remoteCode ?? 'ERP_CONFLICT', 'Conflito ao comunicar com o Mock ERP.');
    }
    if (response.status === 422) {
      throw new HubError(422, remoteCode ?? 'INVALID_ERP_PAYLOAD', 'Dados rejeitados pelo contrato do Mock ERP.');
    }
    if (response.status === 401 || response.status === 403) {
      throw new HubError(502, 'ERP_AUTH_FAILED', 'Falha de autenticação interna com o destino Mock ERP.');
    }
    throw new HubError(503, 'ERP_UNAVAILABLE', 'Destino Mock ERP respondeu com erro temporário.');
  }
  return { status: response.status, data: parsed as T };
}

export class ManagedMockErpPool {
  private readonly instances = new Map<string, ManagedInstanceEntry>();
  private readonly masterSecret: string;
  private hubDispatch?: (request: Request) => Promise<Response>;
  private onReconcile?: () => Promise<void>;

  constructor(
    private readonly db: Database,
    private readonly targets: ErpTargetBinding[],
    options?: {
      readonly masterSecret?: string;
      readonly onReconcile?: () => Promise<void>;
    },
  ) {
    const fallbackSecret =
      options?.masterSecret ??
      process.env.JWT_SECRET ??
      process.env.HUB_ADMIN_TOKEN ??
      process.env.ERP_WEBHOOK_SECRET;
    this.masterSecret = fallbackSecret && fallbackSecret.length >= 16
      ? fallbackSecret
      : randomBytes(32).toString('hex');
    this.onReconcile = options?.onReconcile;
  }

  setHubDispatch(dispatch: (request: Request) => Promise<Response>) {
    this.hubDispatch = dispatch;
  }

  setReconcileHook(hook: () => Promise<void>) {
    this.onReconcile = hook;
  }

  private createInstance(row: typeof erpDestinations.$inferSelect): ManagedInstanceEntry {
    const endpointOrigin = row.endpointOrigin ?? managedMockErpOrigin(row.workspaceId);
    const adminToken = deriveSecret(this.masterSecret, 'admin', row.workspaceId, row.id);
    const webhookSecret = deriveSecret(this.masterSecret, 'webhook', row.workspaceId, row.id);
    const callbackTransport: MockErpTransport = async (input, init) => {
      if (!this.hubDispatch) {
        return new Response(JSON.stringify({ error: { code: 'HUB_DISPATCH_UNAVAILABLE', message: 'Hub dispatch indisponivel.' } }), { status: 503 });
      }
      const req = input instanceof Request ? input : new Request(String(input), init);
      return this.hubDispatch(req);
    };
    const mockApp = createMockErp({
      adminToken,
      webhookSecret,
      hubWebhookUrl: `http://hub.internal/api/webhooks/erp-stock/${row.id}`,
      warehouse: new Map(),
      catalog: [],
      chaos: { minMs: 0, maxMs: 0, failureRate: 0, sequence: [] },
      transport: callbackTransport,
    });
    const binding: ErpTargetBinding = {
      workspaceId: row.workspaceId,
      erpDestinationId: row.id,
      configKey: row.configKey,
      url: endpointOrigin,
      adminToken,
      webhookSecret,
      providerKind: 'MANAGED_MOCK_TEMPLATE',
      transport: (request) => Promise.resolve(mockApp.handle(request)),
    };
    return {
      app: mockApp,
      binding,
      workspaceId: row.workspaceId,
      destinationId: row.id,
    };
  }

  private registerEntry(entry: ManagedInstanceEntry) {
    this.instances.set(entry.destinationId, entry);
    const existingIndex = this.targets.findIndex(t => t.erpDestinationId === entry.destinationId);
    if (existingIndex >= 0) {
      this.targets[existingIndex] = entry.binding;
    } else {
      this.targets.push(entry.binding);
    }
  }

  /** Garante que destinos MANAGED_MOCK_TEMPLATE persistidos possuam instância isolada em memória. */
  async ensureHydrated(workspaceId?: string): Promise<void> {
    const condition = workspaceId
      ? and(eq(erpDestinations.providerKind, 'MANAGED_MOCK_TEMPLATE'), eq(erpDestinations.workspaceId, workspaceId))
      : eq(erpDestinations.providerKind, 'MANAGED_MOCK_TEMPLATE');
    const rows = await this.db.select().from(erpDestinations).where(condition);
    for (const row of rows) {
      // Valida estritamente que a origem corresponde ao template isolado do workspace (nunca URL arbitrária).
      if (row.endpointOrigin !== managedMockErpOrigin(row.workspaceId) || row.configKey !== managedMockErpConfigKey(row.workspaceId)) {
        continue;
      }
      if (!this.instances.has(row.id)) {
        this.registerEntry(this.createInstance(row));
      } else if (!this.targets.some(t => t.erpDestinationId === row.id)) {
        this.targets.push(this.instances.get(row.id)!.binding);
      }
    }
  }

  /** Reinicia somente a instância em memória deste destino (uso em testes de simulação de reinício). */
  async resetInstanceForTesting(destinationId: string): Promise<void> {
    const [row] = await this.db.select().from(erpDestinations).where(and(
      eq(erpDestinations.id, destinationId),
      eq(erpDestinations.providerKind, 'MANAGED_MOCK_TEMPLATE'),
    ));
    if (!row) throw new HubError(404, 'ERP_DESTINATION_NOT_FOUND', 'Destino Mock ERP gerenciado não encontrado.');
    this.instances.delete(destinationId);
    this.registerEntry(this.createInstance(row));
  }

  /** Provisiona ou retorna idempotentemente o Mock ERP isolado permitido pelo servidor para este workspace. */
  async provisionMockTemplate(context: WorkspaceContext): Promise<ManagedMockErpProvisionResult> {
    const configKey = managedMockErpConfigKey(context.workspaceId);
    const endpointOrigin = managedMockErpOrigin(context.workspaceId);

    const outcome = await (async () => {
      try {
        return await inTransaction(this.db, async (tx) => {
          const [workspace] = await tx.select().from(workspaces)
            .where(eq(workspaces.id, context.workspaceId))
            .for('update');
          if (!workspace || workspace.kind !== 'ACCOUNT') {
            throw new HubError(409, 'WORKSPACE_NOT_ACCOUNT', 'Provisionamento de Mock ERP exige workspace de negócio.');
          }
          const existing = await tx.select().from(erpDestinations)
            .where(eq(erpDestinations.workspaceId, context.workspaceId))
            .for('update');
          const managed = existing.find(row => row.providerKind === 'MANAGED_MOCK_TEMPLATE');
          if (managed) {
            return { created: false as const, row: managed };
          }
          const hasActive = existing.some(row => row.state === 'ACTIVE');
          const [inserted] = await tx.insert(erpDestinations).values({
            workspaceId: context.workspaceId,
            configKey,
            endpointOrigin,
            providerKind: 'MANAGED_MOCK_TEMPLATE',
            state: hasActive ? 'DISABLED' : 'ACTIVE',
          }).returning();
          if (!inserted) throw new Error('Falha ao criar destino Mock ERP gerenciado.');
          return { created: true as const, row: inserted };
        });
      } catch (error) {
        if (sqlState(error) === '23505') {
          const [existing] = await this.db.select().from(erpDestinations).where(and(
            eq(erpDestinations.workspaceId, context.workspaceId),
            eq(erpDestinations.providerKind, 'MANAGED_MOCK_TEMPLATE'),
          ));
          if (existing) return { created: false as const, row: existing };
          throw new HubError(409, 'ERP_TEMPLATE_CONFLICT', 'Conflito ao reservar destino Mock ERP dedicado.');
        }
        throw error;
      }
    })();

    if (!this.instances.has(outcome.row.id)) {
      this.registerEntry(this.createInstance(outcome.row));
    }
    if (this.onReconcile) {
      await this.onReconcile();
    }

    return {
      created: outcome.created,
      destination: {
        id: outcome.row.id,
        name: outcome.row.configKey,
        state: outcome.row.state,
        contract: 'MOCK_ERP_V1',
        providerKind: 'MANAGED_MOCK_TEMPLATE',
        inMemorySimulator: true,
      },
      inMemoryLimitNotice: MOCK_ERP_IN_MEMORY_NOTICE,
    };
  }

  async resolveTarget(context: WorkspaceContext, destinationId: string): Promise<{
    readonly destination: typeof erpDestinations.$inferSelect;
    readonly target: ErpTargetBinding;
  }> {
    await this.ensureHydrated(context.workspaceId);
    const [destination] = await this.db.select().from(erpDestinations).where(and(
      eq(erpDestinations.workspaceId, context.workspaceId),
      eq(erpDestinations.id, destinationId),
    ));
    if (!destination) {
      throw new HubError(404, 'ERP_DESTINATION_NOT_FOUND', 'Destino ERP não encontrado neste negócio.');
    }
    const target = this.targets.find(
      t => t.workspaceId === context.workspaceId && t.erpDestinationId === destination.id,
    );
    if (!target) {
      throw new HubError(404, 'ERP_DESTINATION_NOT_FOUND', 'Destino ERP não está configurado no runtime do servidor.');
    }
    let expectedOrigin: string;
    try {
      expectedOrigin = approvedErpOriginForDestination(target.url, destination.providerKind);
    } catch {
      throw new HubError(409, 'ERP_DESTINATION_CONFIG_MISMATCH', 'Origem do destino ERP incompatível com a política do servidor.');
    }
    if (destination.configKey !== target.configKey || destination.endpointOrigin !== expectedOrigin) {
      throw new HubError(409, 'ERP_DESTINATION_CONFIG_MISMATCH', 'Destino ERP incompatível com o registro permitido.');
    }
    return { destination, target };
  }

  async getErpStatus(context: WorkspaceContext, destinationId: string): Promise<ErpDestinationStatusView> {
    const { destination, target } = await this.resolveTarget(context, destinationId);

    try {
      const [healthRes, inventoryRes, ordersRes, catalogRes] = await Promise.all([
        callErpJson<{ status: string; instanceStartedAt?: string; catalogCount?: number; warehouseSkusCount?: number; processedOrders?: number }>(target, '/health'),
        callErpJson<{ warehouse: Record<string, number>; instanceStartedAt?: string }>(target, '/api/v1/erp/inventory'),
        callErpJson<{ data: Array<{ codigoPedido: string; protocoloErp: string }> }>(target, '/api/v1/erp/orders'),
        callErpJson<{ paging?: { total?: number }; instanceStartedAt?: string }>(target, '/api/v1/erp/catalog?limit=1&offset=0'),
      ]);

      const warehouse = inventoryRes.data.warehouse ?? {};
      const receipts = Array.isArray(ordersRes.data.data) ? ordersRes.data.data : [];
      const coherence = await inspectHubErpCoherence(this.db, context.workspaceId, destination.id, warehouse, receipts);
      const mismatchedSkusCount = coherence.products.filter(p => !p.matches).length;
      const needsReconciliation =
        !coherence.coherent &&
        (coherence.products.length > 0 || coherence.confirmedDispatchesCount > 0 || coherence.unexpectedErpReceiptsCount > 0 || coherence.unexpectedWarehouseSkus.length > 0);

      return {
        destinationId: destination.id,
        name: destination.configKey,
        state: destination.state,
        providerKind: destination.providerKind,
        contract: 'MOCK_ERP_V1',
        reachable: healthRes.data.status === 'ok',
        inMemorySimulator: true,
        inMemoryLimitNotice: MOCK_ERP_IN_MEMORY_NOTICE,
        instanceStartedAt: healthRes.data.instanceStartedAt ?? inventoryRes.data.instanceStartedAt ?? catalogRes.data.instanceStartedAt ?? null,
        catalogCount: catalogRes.data.paging?.total ?? healthRes.data.catalogCount ?? 0,
        warehouseSkuCount: Object.keys(warehouse).length,
        receiptsCount: receipts.length,
        coherent: coherence.coherent,
        quiescent: coherence.quiescent,
        missingErpReceiptsCount: coherence.missingErpReceiptsCount,
        unexpectedErpReceiptsCount: coherence.unexpectedErpReceiptsCount,
        unexpectedWarehouseSkusCount: coherence.unexpectedWarehouseSkus.length,
        mismatchedSkusCount,
        needsReconciliation,
      };
    } catch (error) {
      if (error instanceof HubError && error.code === 'ERP_UNAVAILABLE') {
        return {
          destinationId: destination.id,
          name: destination.configKey,
          state: destination.state,
          providerKind: destination.providerKind,
          contract: 'MOCK_ERP_V1',
          reachable: false,
          inMemorySimulator: true,
          inMemoryLimitNotice: MOCK_ERP_IN_MEMORY_NOTICE,
          instanceStartedAt: null,
          catalogCount: 0,
          warehouseSkuCount: 0,
          receiptsCount: 0,
          coherent: null,
          quiescent: false,
          missingErpReceiptsCount: 0,
          unexpectedErpReceiptsCount: 0,
          unexpectedWarehouseSkusCount: 0,
          mismatchedSkusCount: 0,
          needsReconciliation: false,
        };
      }
      throw error;
    }
  }

  async reconcileErp(context: WorkspaceContext, destinationId: string) {
    const { destination, target } = await this.resolveTarget(context, destinationId);
    if (destination.state !== 'ACTIVE') {
      throw new HubError(409, 'ERP_NOT_ACTIVE', 'Ative este destino ERP antes de executar a reconciliação.');
    }
    const { payload } = await executeFencedErpReconciliation(
      this.db,
      context.workspaceId,
      destination.id,
      async (reconcilePayload) => {
        const res = await callErpJson<{ reconciled: boolean }>(target, '/api/v1/erp/reconcile', {
          method: 'POST',
          body: reconcilePayload,
          timeoutMs: 8_000,
        });
        return res.data;
      },
    );
    const status = await this.getErpStatus(context, destination.id);
    return {
      reconciled: true as const,
      warehouseSkusSynced: Object.keys(payload.warehouse).length,
      receiptsRestored: payload.receipts.length,
      adjustmentsRestored: payload.adjustments.length,
      status,
    };
  }

  async listErpCatalog(
    context: WorkspaceContext,
    destinationId: string,
    query: { readonly limit?: number; readonly offset?: number; readonly q?: string } = {},
  ): Promise<{
    data: MockErpCatalogEntry[];
    paging: { total: number; limit: number; offset: number; hasMore: boolean };
    instanceStartedAt: string | null;
  }> {
    const { target } = await this.resolveTarget(context, destinationId);
    const params = new URLSearchParams();
    if (query.limit !== undefined) params.set('limit', String(query.limit));
    if (query.offset !== undefined) params.set('offset', String(query.offset));
    if (query.q?.trim()) params.set('q', query.q.trim());
    const qs = params.toString();
    const res = await callErpJson<{
      data: MockErpCatalogEntry[];
      paging: { total: number; limit: number; offset: number; hasMore: boolean };
      instanceStartedAt?: string;
    }>(target, `/api/v1/erp/catalog${qs ? `?${qs}` : ''}`);
    return {
      data: Array.isArray(res.data.data) ? res.data.data : [],
      paging: res.data.paging ?? { total: 0, limit: query.limit ?? 20, offset: query.offset ?? 0, hasMore: false },
      instanceStartedAt: res.data.instanceStartedAt ?? null,
    };
  }

  async upsertErpCatalogItem(
    context: WorkspaceContext,
    destinationId: string,
    input: UpsertMockErpCatalogInput,
  ): Promise<{ readonly created: boolean; readonly item: MockErpCatalogEntry }> {
    const { target } = await this.resolveTarget(context, destinationId);
    const sku = input.sku.trim();
    const title = input.title.trim();
    if (!sku || sku.length > 100 || /\s/.test(sku)) {
      throw new HubError(422, 'INVALID_ERP_CATALOG_ITEM', 'Informe um SKU válido sem espaços (1 a 100 caracteres).');
    }
    if (!title || title.length > 500) {
      throw new HubError(422, 'INVALID_ERP_CATALOG_ITEM', 'Informe um título válido (1 a 500 caracteres).');
    }
    if (!Number.isInteger(input.basePriceCents) || input.basePriceCents <= 0 || input.basePriceCents > 2_147_483_647) {
      throw new HubError(422, 'INVALID_ERP_CATALOG_ITEM', 'Informe um preço positivo em centavos.');
    }
    if (input.warehouseStock !== undefined && (!Number.isInteger(input.warehouseStock) || input.warehouseStock < 0 || input.warehouseStock > 2_147_483_647)) {
      throw new HubError(422, 'INVALID_ERP_CATALOG_ITEM', 'Informe um estoque de armazém inteiro não negativo.');
    }
    const res = await callErpJson<MockErpCatalogEntry>(target, '/api/v1/erp/catalog', {
      method: 'POST',
      body: {
        sku,
        title,
        basePriceCents: input.basePriceCents,
        warehouseStock: input.warehouseStock ?? 0,
        description: input.description ?? null,
        imageUrl: input.imageUrl ?? null,
        variantGroup: input.variantGroup ?? null,
        variantLabel: input.variantLabel ?? null,
        status: input.status ?? 'ACTIVE',
      },
    });
    return { created: res.status === 201, item: res.data };
  }

  async getErpCatalogItemBySku(
    context: WorkspaceContext,
    destinationId: string,
    sku: string,
  ): Promise<(MockErpCatalogEntry & { readonly remoteRevision: string }) | null> {
    const { target } = await this.resolveTarget(context, destinationId);
    const trimmed = sku.trim();
    if (!trimmed) return null;
    const res = await callErpJson<MockErpCatalogEntry & { readonly remoteRevision: string }>(
      target,
      `/api/v1/erp/catalog/${encodeURIComponent(trimmed)}`,
      { method: 'GET', allowStatuses: [404] },
    );
    if (res.status === 404) return null;
    return res.data;
  }

  async publishErpCatalogItem(
    context: WorkspaceContext,
    destinationId: string,
    input: {
      readonly sku: string;
      readonly idempotencyKey: string;
      readonly hubRevision: number;
      readonly expectedRemoteRevision?: string | null;
      readonly forceOverwrite?: boolean;
      readonly title: string;
      readonly basePriceCents: number;
      readonly description?: string | null;
      readonly imageUrl?: string | null;
      readonly variantGroup?: string | null;
      readonly variantLabel?: string | null;
      readonly status?: 'ACTIVE' | 'INACTIVE';
      readonly availableStockMirror?: number | null;
    },
  ): Promise<
    | {
        readonly outcome: 'APPLIED';
        readonly created: boolean;
        readonly idempotent: boolean;
        readonly item: MockErpCatalogEntry;
        readonly remoteRevision: string;
      }
    | {
        readonly outcome: 'CONFLICT';
        readonly currentRemoteRevision: string;
        readonly currentItem: MockErpCatalogEntry | null;
      }
    | {
        readonly outcome: 'STALE_REVISION';
      }
  > {
    const { target } = await this.resolveTarget(context, destinationId);
    const sku = input.sku.trim();
    const res = await callErpJson<
      (MockErpCatalogEntry & { readonly remoteRevision?: string; readonly idempotent?: boolean }) |
      { readonly error?: { readonly code?: string }; readonly currentRemoteRevision?: string; readonly currentItem?: MockErpCatalogEntry }
    >(
      target,
      `/api/v1/erp/catalog/${encodeURIComponent(sku)}`,
      {
        method: 'PUT',
        allowStatuses: [409],
        body: {
          idempotencyKey: input.idempotencyKey,
          hubRevision: input.hubRevision,
          ...(input.expectedRemoteRevision ? { expectedRemoteRevision: input.expectedRemoteRevision } : {}),
          ...(input.forceOverwrite ? { forceOverwrite: true } : {}),
          title: input.title,
          basePriceCents: input.basePriceCents,
          description: input.description ?? null,
          imageUrl: input.imageUrl ?? null,
          variantGroup: input.variantGroup ?? null,
          variantLabel: input.variantLabel ?? null,
          status: input.status ?? 'ACTIVE',
          ...(input.availableStockMirror !== undefined ? { availableStockMirror: input.availableStockMirror } : {}),
        },
      },
    );
    if (res.status === 409) {
      const conflictData = res.data as { error?: { code?: string }; currentRemoteRevision?: string; currentItem?: MockErpCatalogEntry };
      if (conflictData.error?.code === 'STALE_HUB_REVISION') {
        return { outcome: 'STALE_REVISION' };
      }
      return {
        outcome: 'CONFLICT',
        currentRemoteRevision: conflictData.currentRemoteRevision ?? '',
        currentItem: conflictData.currentItem ?? null,
      };
    }
    const applied = res.data as MockErpCatalogEntry & { readonly remoteRevision?: string; readonly idempotent?: boolean };
    return {
      outcome: 'APPLIED',
      created: res.status === 201,
      idempotent: applied.idempotent === true,
      item: applied,
      remoteRevision: applied.remoteRevision ?? '',
    };
  }
}
