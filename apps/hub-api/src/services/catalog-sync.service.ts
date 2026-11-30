import type {
  CatalogChannelMetadata,
  CatalogChannelOverrides,
  CatalogDestinationCapabilities,
  CatalogDestinationKind,
  CatalogSyncOperationType,
  CatalogSyncSafeAction,
  CatalogSyncStatus,
  ExternalCatalogItem,
  ExternalCatalogItemStatus,
} from '@omnihub/canonical-ir';
import {
  catalogDestinationConfigs,
  catalogSyncOperations,
  connections,
  erpDestinations,
  products,
  spokeMappings,
  workspaces,
  type Database,
  type JsonValue,
} from '@omnihub/database';
import {
  AdapterError,
  computeCatalogItemRevision,
  findLocalFixtureCatalogItemsBySku,
  getLocalFixtureCatalogItem,
  inspectLocalFixtureCategory,
  isSafeMeliTestListingTitle,
  predictLocalFixtureCategories,
  publishLocalFixtureCatalogItem,
  updateLocalFixtureCatalogItem,
  updateLocalFixtureStock,
  validateSpokeMapping,
  type MeliCategoryInspection,
  type MeliCategoryPrediction,
  type MeliSellerCapabilities,
} from '@omnihub/marketplace-adapters';
import { and, asc, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import type { PipelineRuntime } from '../config/runtime';
import { HubError } from '../errors';
import type { WorkspaceContext } from './context';
import { inTransaction, sqlState, type Transaction } from './transaction';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LEASE_MS = 90_000;
const ECHO_WINDOW_MS = 120_000;

export interface PublishTargetInput {
  readonly destinationKind: CatalogDestinationKind;
  readonly destinationId: string;
  readonly action: 'LINK_EXISTING' | 'PUBLISH_NEW' | 'UPDATE_CATALOG' | 'SYNC_STOCK';
  readonly externalItemId?: string | null;
  readonly externalVariantId?: string | null;
  readonly autoSyncCatalog?: boolean;
  readonly autoSyncStock?: boolean;
  readonly overrides?: CatalogChannelOverrides;
  readonly channelMetadata?: CatalogChannelMetadata;
  readonly forceOverwriteConflict?: boolean;
}

export interface PublishProductDestinationsInput {
  readonly idempotencyKey: string;
  readonly consentConfirmed: boolean;
  readonly targets: readonly PublishTargetInput[];
}

export interface UpdateDestinationConfigInput {
  readonly autoSyncCatalog?: boolean;
  readonly autoSyncStock?: boolean;
  readonly overrides?: CatalogChannelOverrides;
  readonly channelMetadata?: CatalogChannelMetadata;
}

export interface CatalogSyncOperationView {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly productId: string;
  readonly destinationKind: CatalogDestinationKind;
  readonly destinationId: string;
  readonly destinationName: string;
  readonly operationType: CatalogSyncOperationType;
  readonly productRevision: number;
  readonly status: CatalogSyncStatus;
  readonly safeAction: CatalogSyncSafeAction;
  readonly externalItemId: string | null;
  readonly externalVariantId: string;
  readonly correlationId: string;
  readonly attempts: number;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly resultSnapshot: JsonValue | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly finishedAt: string | null;
}

export interface MutableCatalogDestinationCapabilities {
  canLinkExisting: boolean;
  canPublishNew: boolean;
  canUpdateFields: boolean;
  canSyncStock: boolean;
  supportedFields: ('title' | 'basePriceCents' | 'description' | 'imageUrl' | 'status' | 'stock')[];
  requiresChannelData: string[];
  unsupportedCode: string | null;
  unsupportedReason: string | null;
  modeLabel: string;
}

export interface MutableCatalogChannelMetadata {
  categoryId?: string | null;
  listingTypeId?: 'gold_special' | 'free' | 'gold_pro' | null;
  condition?: 'new' | 'used' | null;
  shippingMode?: 'me2' | 'custom' | 'not_specified' | null;
  titleMode?: 'auto' | 'classic' | 'family_name' | null;
  pictureUrls?: string[];
  attributes?: { id: string; value_name?: string | null; value_id?: string | null }[];
}

export interface ProductDestinationBindingView {
  destinationKind: CatalogDestinationKind;
  destinationId: string;
  destinationName: string;
  platform: string | null;
  transportMode: string | null;
  providerKind: 'OPERATOR_EXTERNAL' | 'MANAGED_MOCK_TEMPLATE' | null;
  destinationState: 'ACTIVE' | 'DISABLED';
  capabilities: MutableCatalogDestinationCapabilities;
  linked: boolean;
  mappingId: string | null;
  externalItemId: string | null;
  externalVariantId: string;
  externalStatus: ExternalCatalogItemStatus | null;
  autoSyncCatalog: boolean;
  autoSyncStock: boolean;
  consentRecordedAt: string | null;
  overrides: { title?: string | null; priceCents?: number | null; description?: string | null };
  channelMetadata: MutableCatalogChannelMetadata;
  lastPublishedProductRevision: number | null;
  lastKnownRemoteRevision: string | null;
  lastOperationId: string | null;
  lastOperationStatus: CatalogSyncStatus | null;
  lastSafeAction: CatalogSyncSafeAction;
  lastSyncedAt: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  outOfDate: boolean;
}

interface OperationPayload {
  readonly externalItemId?: string | null;
  readonly externalVariantId?: string;
  readonly forceOverwriteConflict?: boolean;
  readonly targetOperationId?: string;
  readonly effectiveTitle?: string;
  readonly effectivePriceCents?: number;
  readonly effectiveDescription?: string | null;
  readonly effectiveImageUrl?: string | null;
  readonly effectiveStatus?: 'DRAFT' | 'ACTIVE';
  readonly preservedOverrides?: readonly string[];
  readonly availableStock?: number;
}

function toJson(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function truncateMessage(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.length > 240 ? `${cleaned.slice(0, 237)}...` : cleaned;
}

function normalizeOverrides(
  existing: CatalogChannelOverrides | null | undefined,
  patch: CatalogChannelOverrides | undefined,
): CatalogChannelOverrides {
  const base: { title?: string | null; priceCents?: number | null; description?: string | null } = {
    ...(existing?.title !== undefined ? { title: existing.title } : {}),
    ...(existing?.priceCents !== undefined ? { priceCents: existing.priceCents } : {}),
    ...(existing?.description !== undefined ? { description: existing.description } : {}),
  };
  if (!patch) return base;
  if (patch.title !== undefined) {
    const t = patch.title === null ? null : patch.title.trim() || null;
    if (t === null) delete base.title;
    else base.title = t;
  }
  if (patch.priceCents !== undefined) {
    if (patch.priceCents === null) delete base.priceCents;
    else {
      if (!Number.isInteger(patch.priceCents) || patch.priceCents <= 0 || patch.priceCents > 2_147_483_647) {
        throw new HubError(422, 'INVALID_OVERRIDE_PRICE', 'Preço específico do canal deve ser um inteiro positivo em centavos.');
      }
      base.priceCents = patch.priceCents;
    }
  }
  if (patch.description !== undefined) {
    const d = patch.description === null ? null : patch.description.trim() || null;
    if (d === null) delete base.description;
    else base.description = d;
  }
  return base;
}

function normalizeMetadata(
  existing: CatalogChannelMetadata | null | undefined,
  patch: CatalogChannelMetadata | undefined,
): CatalogChannelMetadata {
  const base: {
    categoryId?: string | null;
    listingTypeId?: 'gold_special' | 'free' | 'gold_pro' | null;
    condition?: 'new' | 'used' | null;
    shippingMode?: 'me2' | 'custom' | 'not_specified' | null;
    titleMode?: 'auto' | 'classic' | 'family_name' | null;
    pictureUrls?: readonly string[];
    attributes?: readonly { readonly id: string; readonly value_name?: string | null; readonly value_id?: string | null }[];
  } = { ...(existing ?? {}) };
  if (!patch) return base;
  if (patch.categoryId !== undefined) base.categoryId = patch.categoryId?.trim() || null;
  if (patch.listingTypeId !== undefined) base.listingTypeId = patch.listingTypeId;
  if (patch.condition !== undefined) base.condition = patch.condition;
  if (patch.shippingMode !== undefined) base.shippingMode = patch.shippingMode;
  if (patch.titleMode !== undefined) base.titleMode = patch.titleMode;
  if (patch.pictureUrls !== undefined) {
    base.pictureUrls = patch.pictureUrls.map(u => u.trim()).filter(Boolean).slice(0, 12);
  }
  if (patch.attributes !== undefined) {
    base.attributes = patch.attributes
      .map(a => ({
        id: a.id.trim().toUpperCase(),
        ...(a.value_name !== undefined && a.value_name !== null && a.value_name.trim() ? { value_name: a.value_name.trim() } : {}),
        ...(a.value_id !== undefined && a.value_id !== null && a.value_id.trim() ? { value_id: a.value_id.trim() } : {}),
      }))
      .filter(a => a.id.length > 0 && Boolean(a.value_name || a.value_id));
  }
  return base;
}

function toMutableCapabilities(cap: CatalogDestinationCapabilities): MutableCatalogDestinationCapabilities {
  return {
    canLinkExisting: cap.canLinkExisting,
    canPublishNew: cap.canPublishNew,
    canUpdateFields: cap.canUpdateFields,
    canSyncStock: cap.canSyncStock,
    supportedFields: [...cap.supportedFields],
    requiresChannelData: [...cap.requiresChannelData],
    unsupportedCode: cap.unsupportedCode,
    unsupportedReason: cap.unsupportedReason,
    modeLabel: cap.modeLabel,
  };
}

function toMutableMetadata(meta: CatalogChannelMetadata | null | undefined): MutableCatalogChannelMetadata {
  if (!meta) return {};
  return {
    ...(meta.categoryId !== undefined ? { categoryId: meta.categoryId } : {}),
    ...(meta.listingTypeId !== undefined ? { listingTypeId: meta.listingTypeId } : {}),
    ...(meta.condition !== undefined ? { condition: meta.condition } : {}),
    ...(meta.shippingMode !== undefined ? { shippingMode: meta.shippingMode } : {}),
    ...(meta.titleMode !== undefined ? { titleMode: meta.titleMode } : {}),
    ...(meta.pictureUrls !== undefined ? { pictureUrls: [...meta.pictureUrls] } : {}),
    ...(meta.attributes !== undefined ? { attributes: meta.attributes.map(a => ({ ...a })) } : {}),
  };
}

export function computeConnectionCapabilities(row: typeof connections.$inferSelect): CatalogDestinationCapabilities {
  if (row.platform === 'AMAZON') {
    return {
      canLinkExisting: false,
      canPublishNew: false,
      canUpdateFields: false,
      canSyncStock: false,
      supportedFields: [],
      requiresChannelData: [],
      unsupportedCode: 'CHANNEL_PUBLISH_NOT_SUPPORTED',
      unsupportedReason: 'Amazon sandbox não suporta publicação ou sincronização remota nesta entrega (planejada na TASK-011).',
      modeLabel: 'SANDBOX_NOT_IMPLEMENTED',
    };
  }
  if (row.platform === 'SHOPEE') {
    return {
      canLinkExisting: false,
      canPublishNew: false,
      canUpdateFields: false,
      canSyncStock: false,
      supportedFields: [],
      requiresChannelData: [],
      unsupportedCode: 'CHANNEL_PUBLISH_NOT_SUPPORTED',
      unsupportedReason: 'Shopee simulada não suporta publicação ou sincronização remota nesta entrega (planejada na TASK-012).',
      modeLabel: 'SIMULATION_NOT_IMPLEMENTED',
    };
  }
  const ready = row.state === 'ACTIVE' && row.credentialState === 'CONNECTED';
  if (!ready) {
    return {
      canLinkExisting: false,
      canPublishNew: false,
      canUpdateFields: false,
      canSyncStock: false,
      supportedFields: [],
      requiresChannelData: [],
      unsupportedCode: 'DESTINATION_NOT_READY',
      unsupportedReason: 'Ative e autorize esta loja Mercado Livre em Conexões antes de publicar ou sincronizar.',
      modeLabel: row.transportMode,
    };
  }
  return {
    canLinkExisting: true,
    canPublishNew: true,
    canUpdateFields: true,
    canSyncStock: true,
    supportedFields: ['title', 'basePriceCents', 'description', 'imageUrl', 'status', 'stock'],
    requiresChannelData: ['categoryId', 'listingTypeId', 'condition', 'attributes'],
    unsupportedCode: null,
    unsupportedReason: null,
    modeLabel: row.transportMode,
  };
}

export function computeErpCapabilities(row: typeof erpDestinations.$inferSelect): CatalogDestinationCapabilities {
  if (row.state !== 'ACTIVE') {
    return {
      canLinkExisting: false,
      canPublishNew: false,
      canUpdateFields: false,
      canSyncStock: false,
      supportedFields: [],
      requiresChannelData: [],
      unsupportedCode: 'DESTINATION_NOT_READY',
      unsupportedReason: 'Ative este destino Mock ERP em Conexões antes de publicar ou sincronizar catálogo.',
      modeLabel: row.providerKind,
    };
  }
  return {
    canLinkExisting: true,
    canPublishNew: true,
    canUpdateFields: true,
    canSyncStock: false,
    supportedFields: ['title', 'basePriceCents', 'description', 'imageUrl', 'status'],
    requiresChannelData: [],
    unsupportedCode: null,
    unsupportedReason: null,
    modeLabel: row.providerKind,
  };
}

function resolveEffectiveFields(
  product: typeof products.$inferSelect,
  overrides: CatalogChannelOverrides | null | undefined,
) {
  const preservedOverrides: string[] = [];
  const effectiveTitle = overrides?.title?.trim() ? overrides.title.trim() : product.title;
  if (overrides?.title?.trim()) preservedOverrides.push('title');

  const effectivePriceCents = overrides?.priceCents != null ? overrides.priceCents : product.basePriceCents;
  if (overrides?.priceCents != null) preservedOverrides.push('priceCents');

  const effectiveDescription = overrides?.description?.trim() ? overrides.description.trim() : product.description;
  if (overrides?.description?.trim()) preservedOverrides.push('description');

  return {
    effectiveTitle,
    effectivePriceCents,
    effectiveDescription,
    effectiveImageUrl: product.imageUrl,
    effectiveStatus: product.status === 'ACTIVE' ? 'ACTIVE' as const : 'DRAFT' as const,
    preservedOverrides,
  };
}

/**
 * Grava intenções duráveis de saída (outbox) dentro da mesma transação SQL que salvou
 * edição de produto ou movimentação de saldo físico, sem executar HTTP dentro da transação.
 */
export async function enqueueCatalogSyncIntentsInTx(
  tx: Transaction,
  params: {
    readonly workspaceId: string;
    readonly product: typeof products.$inferSelect;
    readonly actorUserId: string | null;
    readonly catalogFieldsChanged: boolean;
    readonly availableStockChanged: boolean;
  },
): Promise<readonly string[]> {
  if (params.product.status === 'ARCHIVED') return [];
  if (!params.catalogFieldsChanged && !params.availableStockChanged) return [];

  const enqueuedIds: string[] = [];
  const configs = await tx.select().from(catalogDestinationConfigs).where(and(
    eq(catalogDestinationConfigs.workspaceId, params.workspaceId),
    eq(catalogDestinationConfigs.productId, params.product.id),
  )).for('update');

  const connRows = await tx.select().from(connections).where(eq(connections.workspaceId, params.workspaceId));
  const erpRows = await tx.select().from(erpDestinations).where(eq(erpDestinations.workspaceId, params.workspaceId));
  const connById = new Map(connRows.map(c => [c.id, c]));
  const erpById = new Map(erpRows.map(e => [e.id, e]));

  // Garante que vínculos legados (TASK-019/020) com syncEnabled='Y' também gerem saída durável de saldo ao editar estoque/segurança.
  const mappings = await tx.select().from(spokeMappings).where(and(
    eq(spokeMappings.workspaceId, params.workspaceId),
    eq(spokeMappings.productId, params.product.id),
  ));
  const coveredConnIds = new Set(configs.filter(c => c.connectionId).map(c => c.connectionId!));
  for (const mapping of mappings) {
    if (mapping.syncEnabled !== 'Y' || coveredConnIds.has(mapping.connectionId)) continue;
    const conn = connById.get(mapping.connectionId);
    if (!conn || conn.platform !== 'MERCADO_LIVRE' || conn.state !== 'ACTIVE' || conn.credentialState !== 'CONNECTED') continue;
    const [createdCfg] = await tx.insert(catalogDestinationConfigs).values({
      workspaceId: params.workspaceId,
      productId: params.product.id,
      destinationKind: 'CONNECTION',
      connectionId: mapping.connectionId,
      erpDestinationId: null,
      mappingId: mapping.id,
      externalItemId: mapping.externalItemId,
      externalVariantId: mapping.externalVariantId,
      autoSyncCatalog: 'N',
      autoSyncStock: 'Y',
      consentRecordedAt: mapping.createdAt,
      channelOverrides: {},
      channelMetadata: {},
    }).onConflictDoNothing().returning();
    if (createdCfg) {
      configs.push(createdCfg);
      coveredConnIds.add(mapping.connectionId);
    }
  }

  const availableStock = Math.max(0, params.product.currentStock - params.product.reservedStock - params.product.safetyStock);
  const now = new Date();

  for (const cfg of configs) {
    if (cfg.destinationKind === 'CONNECTION') {
      const conn = cfg.connectionId ? connById.get(cfg.connectionId) : undefined;
      if (!conn || conn.platform !== 'MERCADO_LIVRE' || conn.state !== 'ACTIVE' || conn.credentialState !== 'CONNECTED') {
        continue;
      }

      const wantsCatalog = params.catalogFieldsChanged && cfg.autoSyncCatalog === 'Y';
      const wantsStock = params.availableStockChanged && cfg.autoSyncStock === 'Y' && params.product.status === 'ACTIVE';
      if (!wantsCatalog && !wantsStock) continue;

      const nextPendingCatalogRev = wantsCatalog
        ? Math.max(cfg.pendingCatalogRevision ?? 0, params.product.revision)
        : cfg.pendingCatalogRevision;
      const nextPendingStockRev = wantsStock
        ? Math.max(cfg.pendingStockRevision ?? 0, params.product.revision)
        : cfg.pendingStockRevision;

      // Se a identidade remota ainda está sendo criada/vinculada/reconciliada, preserva a revisão pendente
      // na configuração para que a conclusão de PUBLISH_NEW / LINK_EXISTING / RECONCILE_UNCERTAIN enfileire a saída.
      if (!cfg.externalItemId) {
        await tx.update(catalogDestinationConfigs).set({
          pendingCatalogRevision: nextPendingCatalogRev,
          pendingStockRevision: nextPendingStockRev,
          updatedAt: now,
        }).where(eq(catalogDestinationConfigs.id, cfg.id));
        continue;
      }

      let latestOpId = cfg.lastOperationId;
      let latestOpStatus = cfg.lastOperationStatus;
      let latestSafeAction = cfg.lastSafeAction;

      if (wantsCatalog) {
        await tx.update(catalogSyncOperations).set({
          status: 'SUPERSEDED',
          safeAction: 'NONE',
          errorCode: 'SUPERSEDED_BY_NEWER_REVISION',
          errorMessage: `Substituída pela revisão ${params.product.revision} do produto no Hub.`,
          finishedAt: now,
          updatedAt: now,
        }).where(and(
          eq(catalogSyncOperations.workspaceId, params.workspaceId),
          eq(catalogSyncOperations.productId, params.product.id),
          eq(catalogSyncOperations.connectionId, conn.id),
          eq(catalogSyncOperations.operationType, 'UPDATE_CATALOG'),
          eq(catalogSyncOperations.status, 'QUEUED'),
          lt(catalogSyncOperations.productRevision, params.product.revision),
        ));

        const effective = resolveEffectiveFields(params.product, cfg.channelOverrides);
        const correlationId = `oh-cat-${Bun.randomUUIDv7()}`;
        const [op] = await tx.insert(catalogSyncOperations).values({
          workspaceId: params.workspaceId,
          idempotencyKey: `auto-cat:${params.product.id}:conn:${conn.id}:r${params.product.revision}`,
          productId: params.product.id,
          destinationKind: 'CONNECTION',
          connectionId: conn.id,
          erpDestinationId: null,
          connectionGeneration: conn.generation,
          operationType: 'UPDATE_CATALOG',
          productRevision: params.product.revision,
          status: 'QUEUED',
          safeAction: 'NONE',
          payload: toJson({
            externalItemId: cfg.externalItemId,
            externalVariantId: cfg.externalVariantId,
            ...effective,
          }),
          externalItemId: cfg.externalItemId,
          externalVariantId: cfg.externalVariantId,
          correlationId,
          actorUserId: params.actorUserId,
        }).onConflictDoNothing().returning({ id: catalogSyncOperations.id });
        if (op) {
          enqueuedIds.push(op.id);
          latestOpId = op.id;
          latestOpStatus = 'QUEUED';
          latestSafeAction = 'NONE';
        }
      }

      if (wantsStock) {
        await tx.update(catalogSyncOperations).set({
          status: 'SUPERSEDED',
          safeAction: 'NONE',
          errorCode: 'SUPERSEDED_BY_NEWER_REVISION',
          errorMessage: `Substituída pela revisão ${params.product.revision} de saldo no Hub.`,
          finishedAt: now,
          updatedAt: now,
        }).where(and(
          eq(catalogSyncOperations.workspaceId, params.workspaceId),
          eq(catalogSyncOperations.productId, params.product.id),
          eq(catalogSyncOperations.connectionId, conn.id),
          eq(catalogSyncOperations.operationType, 'SYNC_STOCK'),
          eq(catalogSyncOperations.status, 'QUEUED'),
          lt(catalogSyncOperations.productRevision, params.product.revision),
        ));

        const correlationId = `oh-stk-${Bun.randomUUIDv7()}`;
        const [op] = await tx.insert(catalogSyncOperations).values({
          workspaceId: params.workspaceId,
          idempotencyKey: `auto-stk:${params.product.id}:conn:${conn.id}:r${params.product.revision}`,
          productId: params.product.id,
          destinationKind: 'CONNECTION',
          connectionId: conn.id,
          erpDestinationId: null,
          connectionGeneration: conn.generation,
          operationType: 'SYNC_STOCK',
          productRevision: params.product.revision,
          status: 'QUEUED',
          safeAction: 'NONE',
          payload: toJson({
            externalItemId: cfg.externalItemId,
            externalVariantId: cfg.externalVariantId,
            availableStock,
          }),
          externalItemId: cfg.externalItemId,
          externalVariantId: cfg.externalVariantId,
          correlationId,
          actorUserId: params.actorUserId,
        }).onConflictDoNothing().returning({ id: catalogSyncOperations.id });
        if (op) {
          enqueuedIds.push(op.id);
          latestOpId = op.id;
          latestOpStatus = 'QUEUED';
          latestSafeAction = 'NONE';
        }
      }

      await tx.update(catalogDestinationConfigs).set({
        pendingCatalogRevision: nextPendingCatalogRev,
        pendingStockRevision: nextPendingStockRev,
        lastOperationId: latestOpId,
        lastOperationStatus: latestOpStatus,
        lastSafeAction: latestSafeAction,
        updatedAt: now,
      }).where(eq(catalogDestinationConfigs.id, cfg.id));
      continue;
    }

    // Destino ERP: apenas catálogo (nunca SYNC_STOCK / ERP_SYNC)
    const dest = cfg.erpDestinationId ? erpById.get(cfg.erpDestinationId) : undefined;
    if (!dest || dest.state !== 'ACTIVE') continue;

    if (params.catalogFieldsChanged && cfg.autoSyncCatalog === 'Y') {
      const nextPendingCatalogRev = Math.max(cfg.pendingCatalogRevision ?? 0, params.product.revision);

      if (!cfg.externalItemId) {
        await tx.update(catalogDestinationConfigs).set({
          pendingCatalogRevision: nextPendingCatalogRev,
          updatedAt: now,
        }).where(eq(catalogDestinationConfigs.id, cfg.id));
        continue;
      }

      await tx.update(catalogSyncOperations).set({
        status: 'SUPERSEDED',
        safeAction: 'NONE',
        errorCode: 'SUPERSEDED_BY_NEWER_REVISION',
        errorMessage: `Substituída pela revisão ${params.product.revision} do produto no Hub.`,
        finishedAt: now,
        updatedAt: now,
      }).where(and(
        eq(catalogSyncOperations.workspaceId, params.workspaceId),
        eq(catalogSyncOperations.productId, params.product.id),
        eq(catalogSyncOperations.erpDestinationId, dest.id),
        eq(catalogSyncOperations.operationType, 'UPDATE_CATALOG'),
        eq(catalogSyncOperations.status, 'QUEUED'),
        lt(catalogSyncOperations.productRevision, params.product.revision),
      ));

      const effective = resolveEffectiveFields(params.product, cfg.channelOverrides);
      const correlationId = `oh-erp-cat-${Bun.randomUUIDv7()}`;
      const [op] = await tx.insert(catalogSyncOperations).values({
        workspaceId: params.workspaceId,
        idempotencyKey: `auto-cat:${params.product.id}:erp:${dest.id}:r${params.product.revision}`,
        productId: params.product.id,
        destinationKind: 'ERP',
        connectionId: null,
        erpDestinationId: dest.id,
        connectionGeneration: null,
        operationType: 'UPDATE_CATALOG',
        productRevision: params.product.revision,
        status: 'QUEUED',
        safeAction: 'NONE',
        payload: toJson({
          externalItemId: cfg.externalItemId,
          externalVariantId: '',
          ...effective,
        }),
        externalItemId: cfg.externalItemId,
        externalVariantId: '',
        correlationId,
        actorUserId: params.actorUserId,
      }).onConflictDoNothing().returning({ id: catalogSyncOperations.id });
      await tx.update(catalogDestinationConfigs).set({
        pendingCatalogRevision: nextPendingCatalogRev,
        ...(op ? { lastOperationId: op.id, lastOperationStatus: 'QUEUED' as const, lastSafeAction: 'NONE' as const } : {}),
        updatedAt: now,
      }).where(eq(catalogDestinationConfigs.id, cfg.id));
      if (op) enqueuedIds.push(op.id);
    }
  }

  return enqueuedIds;
}

function classifyRemoteFailure(error: unknown, isAmbiguousPost: boolean): {
  readonly status: CatalogSyncStatus;
  readonly safeAction: CatalogSyncSafeAction;
  readonly code: string;
  readonly message: string;
  readonly diagnostics: JsonValue | null;
} {
  if (error instanceof HubError) {
    if (isAmbiguousPost && (error.code === 'ERP_UNAVAILABLE' || error.status === 504 || error.status === 503)) {
      return {
        status: 'UNCERTAIN',
        safeAction: 'RECONCILE',
        code: 'PUBLISH_RESULT_UNCERTAIN',
        message: 'Tempo limite ou falha de comunicação durante a publicação; verifique na origem se o item foi criado antes de tentar novamente.',
        diagnostics: null,
      };
    }
    return {
      status: 'FAILED',
      safeAction: error.status >= 500 || error.status === 429 ? 'RETRY' : 'NONE',
      code: error.code,
      message: truncateMessage(error.message) ?? 'Falha ao processar destino.',
      diagnostics: null,
    };
  }
  if (error instanceof AdapterError) {
    const diag = error.diagnostics ? toJson(error.diagnostics) : null;
    if (error.code === 'REAUTH_REQUIRED' || error.status === 401) {
      return {
        status: 'FAILED',
        safeAction: 'REAUTH',
        code: 'UPSTREAM_UNAUTHORIZED',
        message: 'Autorização da loja expirou ou foi recusada (401). Reconecte a loja em Conexões.',
        diagnostics: diag,
      };
    }
    if (error.code === 'ADAPTER_RESOURCE_MISMATCH' || error.status === 403) {
      return {
        status: 'FAILED',
        safeAction: 'NONE',
        code: error.code === 'ADAPTER_RESOURCE_MISMATCH' ? 'SOURCE_OWNERSHIP_MISMATCH' : 'UPSTREAM_FORBIDDEN',
        message: truncateMessage(error.message) ?? 'Acesso ou titularidade recusados pelo destino externo (403).',
        diagnostics: diag,
      };
    }
    if (error.code === 'ADAPTER_UNSUPPORTED_ORDER') {
      return {
        status: 'UNSUPPORTED',
        safeAction: 'NONE',
        code: 'UNSUPPORTED_STOCK_MODEL',
        message: truncateMessage(error.message) ?? 'Modelo de estoque distribuído do anúncio não suporta escrita automática direta.',
        diagnostics: diag,
      };
    }
    if (isAmbiguousPost && (error.code === 'MELI_NETWORK_ERROR' || error.status === 504)) {
      return {
        status: 'UNCERTAIN',
        safeAction: 'RECONCILE',
        code: 'PUBLISH_RESULT_UNCERTAIN',
        message: 'Timeout ou erro de rede durante a criação remota; execute a reconciliação na origem antes de publicar novamente para evitar anúncio duplicado.',
        diagnostics: diag,
      };
    }
    if (error.status === 400 || error.status === 422) {
      return {
        status: 'REQUIRES_DATA',
        safeAction: 'FIX_DATA',
        code: error.diagnostics?.externalError ?? error.code,
        message: truncateMessage(error.diagnostics?.externalMessage ?? error.message) ?? 'Dados obrigatórios ausentes ou rejeitados pelo canal.',
        diagnostics: diag,
      };
    }
    return {
      status: 'FAILED',
      safeAction: 'RETRY',
      code: error.status === 429 ? 'UPSTREAM_RATE_LIMITED' : error.code,
      message: error.status === 429
        ? 'Limite de requisições atingido na origem (429). Aguarde e tente novamente.'
        : truncateMessage(error.message) ?? 'Falha temporária na comunicação com o destino externo.',
      diagnostics: diag,
    };
  }
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    if (isAmbiguousPost) {
      return {
        status: 'UNCERTAIN',
        safeAction: 'RECONCILE',
        code: 'PUBLISH_RESULT_UNCERTAIN',
        message: 'Timeout na criação remota; verifique na origem antes de repetir a publicação.',
        diagnostics: null,
      };
    }
    return {
      status: 'FAILED',
      safeAction: 'RETRY',
      code: 'UPSTREAM_TIMEOUT',
      message: 'Tempo limite excedido ao comunicar com o destino externo.',
      diagnostics: null,
    };
  }
  return {
    status: 'FAILED',
    safeAction: 'RETRY',
    code: 'CATALOG_SYNC_ERROR',
    message: 'Falha interna ao executar sincronização no destino.',
    diagnostics: null,
  };
}

function toOperationView(
  row: typeof catalogSyncOperations.$inferSelect,
  destinationName: string,
): CatalogSyncOperationView {
  return {
    id: row.id,
    idempotencyKey: row.idempotencyKey,
    productId: row.productId,
    destinationKind: row.destinationKind,
    destinationId: row.destinationKind === 'CONNECTION' ? row.connectionId! : row.erpDestinationId!,
    destinationName,
    operationType: row.operationType,
    productRevision: row.productRevision,
    status: row.status,
    safeAction: row.safeAction,
    externalItemId: row.externalItemId,
    externalVariantId: row.externalVariantId,
    correlationId: row.correlationId,
    attempts: row.attempts,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    resultSnapshot: row.resultSnapshot,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
  };
}

export class CatalogSyncService {
  private busy = false;

  constructor(
    private readonly db: Database,
    private readonly runtime: PipelineRuntime,
  ) {}

  private async resolveDestinationNames(workspaceId: string): Promise<{
    readonly connNames: Map<string, string>;
    readonly erpNames: Map<string, string>;
  }> {
    const [conns, erps] = await Promise.all([
      this.db.select({ id: connections.id, name: connections.name }).from(connections).where(eq(connections.workspaceId, workspaceId)),
      this.db.select({ id: erpDestinations.id, name: erpDestinations.configKey }).from(erpDestinations).where(eq(erpDestinations.workspaceId, workspaceId)),
    ]);
    return {
      connNames: new Map(conns.map(c => [c.id, c.name])),
      erpNames: new Map(erps.map(e => [e.id, e.name])),
    };
  }

  private async requireMeliConnection(context: WorkspaceContext, connectionId: string) {
    if (!UUID_PATTERN.test(connectionId)) throw new HubError(422, 'INVALID_CONNECTION_ID', 'Identificador de conexão inválido.');
    const [conn] = await this.db.select().from(connections).where(and(
      eq(connections.workspaceId, context.workspaceId),
      eq(connections.id, connectionId),
    ));
    if (!conn) throw new HubError(404, 'CONNECTION_NOT_FOUND', 'Conexão não encontrada neste negócio.');
    if (conn.platform !== 'MERCADO_LIVRE') {
      throw new HubError(501, 'CHANNEL_PUBLISH_NOT_SUPPORTED', `Publicação de catálogo ainda não suportada para ${conn.platform}.`);
    }
    if (conn.state !== 'ACTIVE' || conn.credentialState !== 'CONNECTED') {
      throw new HubError(409, 'DESTINATION_NOT_READY', 'Ative e autorize a loja Mercado Livre antes de consultar categorias ou publicar.');
    }
    return conn;
  }

  async predictCategories(context: WorkspaceContext, connectionId: string, query: string): Promise<{
    readonly connectionId: string;
    readonly transportMode: string;
    readonly predictions: readonly MeliCategoryPrediction[];
  }> {
    const conn = await this.requireMeliConnection(context, connectionId);
    if (conn.transportMode === 'LOCAL_FIXTURE') {
      return {
        connectionId: conn.id,
        transportMode: conn.transportMode,
        predictions: predictLocalFixtureCategories(query),
      };
    }
    const store = this.runtime.connectionRuntime?.service.store;
    if (!store) throw new HubError(503, 'MELI_NOT_CONFIGURED', 'Custódia oficial do Mercado Livre não está configurada neste Hub.');
    try {
      const predictions = await store.use(context, conn.id, client => client.predictCategories(query));
      return { connectionId: conn.id, transportMode: conn.transportMode, predictions };
    } catch (error) {
      const classified = classifyRemoteFailure(error, false);
      throw new HubError(classified.code === 'UPSTREAM_UNAUTHORIZED' ? 502 : 503, classified.code, classified.message);
    }
  }

  async inspectCategory(context: WorkspaceContext, connectionId: string, categoryId: string): Promise<{
    readonly connectionId: string;
    readonly transportMode: string;
    readonly category: MeliCategoryInspection;
  }> {
    const conn = await this.requireMeliConnection(context, connectionId);
    if (conn.transportMode === 'LOCAL_FIXTURE') {
      return {
        connectionId: conn.id,
        transportMode: conn.transportMode,
        category: inspectLocalFixtureCategory(categoryId),
      };
    }
    const store = this.runtime.connectionRuntime?.service.store;
    if (!store) throw new HubError(503, 'MELI_NOT_CONFIGURED', 'Custódia oficial do Mercado Livre não está configurada neste Hub.');
    try {
      const category = await store.use(context, conn.id, client => client.inspectCategory(categoryId));
      return { connectionId: conn.id, transportMode: conn.transportMode, category };
    } catch (error) {
      const classified = classifyRemoteFailure(error, false);
      throw new HubError(classified.code === 'UPSTREAM_UNAUTHORIZED' ? 502 : 503, classified.code, classified.message);
    }
  }

  async inspectSellerCapabilities(context: WorkspaceContext, connectionId: string): Promise<{
    readonly connectionId: string;
    readonly transportMode: string;
    readonly recommendedTitleField: 'title' | 'family_name';
    readonly requiresSafeTestTitle: boolean;
    readonly seller: MeliSellerCapabilities;
  }> {
    const conn = await this.requireMeliConnection(context, connectionId);
    if (conn.transportMode === 'LOCAL_FIXTURE') {
      return {
        connectionId: conn.id,
        transportMode: conn.transportMode,
        recommendedTitleField: 'title',
        requiresSafeTestTitle: false,
        seller: {
          id: conn.externalAccountId ?? `local:${conn.id}`,
          siteId: 'MLB',
          isTestUser: true,
          userProductSeller: false,
          scalableStock: false,
          capabilityTags: ['test_user'],
        },
      };
    }
    const store = this.runtime.connectionRuntime?.service.store;
    if (!store) throw new HubError(503, 'MELI_NOT_CONFIGURED', 'Custódia oficial do Mercado Livre não está configurada neste Hub.');
    try {
      const seller = await store.use(context, conn.id, client => client.inspectSellerCapabilities());
      return {
        connectionId: conn.id,
        transportMode: conn.transportMode,
        recommendedTitleField: seller.userProductSeller ? 'family_name' : 'title',
        requiresSafeTestTitle: true,
        seller,
      };
    } catch (error) {
      const classified = classifyRemoteFailure(error, false);
      throw new HubError(classified.code === 'UPSTREAM_UNAUTHORIZED' ? 502 : 503, classified.code, classified.message);
    }
  }

  async listProductDestinations(context: WorkspaceContext, productId: string): Promise<{
    product: {
      id: string;
      sku: string;
      title: string;
      status: 'DRAFT' | 'ACTIVE' | 'ARCHIVED';
      basePriceCents: number;
      availableStock: number;
      revision: number;
    };
    destinations: ProductDestinationBindingView[];
    recentOperations: CatalogSyncOperationView[];
  }> {
    if (!UUID_PATTERN.test(productId)) throw new HubError(422, 'INVALID_PRODUCT_ID', 'Identificador de produto inválido.');
    await this.runtime.managedMockErp?.ensureHydrated(context.workspaceId);

    const [product] = await this.db.select().from(products).where(and(
      eq(products.workspaceId, context.workspaceId),
      eq(products.id, productId),
    ));
    if (!product) throw new HubError(404, 'CANONICAL_PRODUCT_NOT_FOUND', 'Produto canônico não encontrado.');

    const [connRows, erpRows, cfgRows, mappingRows, opRows] = await Promise.all([
      this.db.select().from(connections).where(eq(connections.workspaceId, context.workspaceId)).orderBy(asc(connections.createdAt), asc(connections.id)),
      this.db.select().from(erpDestinations).where(eq(erpDestinations.workspaceId, context.workspaceId)).orderBy(asc(erpDestinations.createdAt), asc(erpDestinations.id)),
      this.db.select().from(catalogDestinationConfigs).where(and(
        eq(catalogDestinationConfigs.workspaceId, context.workspaceId),
        eq(catalogDestinationConfigs.productId, product.id),
      )),
      this.db.select().from(spokeMappings).where(and(
        eq(spokeMappings.workspaceId, context.workspaceId),
        eq(spokeMappings.productId, product.id),
      )),
      this.db.select().from(catalogSyncOperations).where(and(
        eq(catalogSyncOperations.workspaceId, context.workspaceId),
        eq(catalogSyncOperations.productId, product.id),
      )).orderBy(desc(catalogSyncOperations.createdAt), desc(catalogSyncOperations.id)).limit(25),
    ]);

    const allowedErpIds = new Set(
      (this.runtime.erpTargets ?? []).filter(t => t.workspaceId === context.workspaceId).map(t => t.erpDestinationId),
    );
    const cfgByConn = new Map(cfgRows.filter(c => c.connectionId).map(c => [c.connectionId!, c]));
    const cfgByErp = new Map(cfgRows.filter(c => c.erpDestinationId).map(c => [c.erpDestinationId!, c]));
    const mappingByConn = new Map(mappingRows.map(m => [m.connectionId, m]));
    const connNames = new Map(connRows.map(c => [c.id, c.name]));
    const erpNames = new Map(erpRows.map(e => [e.id, e.configKey]));

    const destinations: ProductDestinationBindingView[] = [];

    for (const conn of connRows) {
      const capabilities = computeConnectionCapabilities(conn);
      const cfg = cfgByConn.get(conn.id);
      const mapping = mappingByConn.get(conn.id);
      const externalItemId = cfg?.externalItemId ?? mapping?.externalItemId ?? null;
      const linked = Boolean(externalItemId);
      const lastPublishedRev = cfg?.lastPublishedProductRevision ?? null;
      const outOfDate = Boolean(
        linked &&
        product.status !== 'ARCHIVED' &&
        lastPublishedRev !== null &&
        lastPublishedRev < product.revision &&
        cfg?.lastOperationStatus !== 'QUEUED' &&
        cfg?.lastOperationStatus !== 'PROCESSING',
      );
      destinations.push({
        destinationKind: 'CONNECTION',
        destinationId: conn.id,
        destinationName: conn.name,
        platform: conn.platform,
        transportMode: conn.transportMode,
        providerKind: null,
        destinationState: conn.state,
        capabilities: toMutableCapabilities(capabilities),
        linked,
        mappingId: cfg?.mappingId ?? mapping?.id ?? null,
        externalItemId,
        externalVariantId: cfg?.externalVariantId ?? mapping?.externalVariantId ?? '',
        externalStatus: cfg?.externalStatus ?? null,
        autoSyncCatalog: cfg?.autoSyncCatalog === 'Y',
        autoSyncStock: cfg ? cfg.autoSyncStock === 'Y' : mapping?.syncEnabled === 'Y',
        consentRecordedAt: cfg?.consentRecordedAt?.toISOString() ?? null,
        overrides: { ...(cfg?.channelOverrides ?? {}) },
        channelMetadata: toMutableMetadata(cfg?.channelMetadata),
        lastPublishedProductRevision: lastPublishedRev,
        lastKnownRemoteRevision: cfg?.lastKnownRemoteRevision ?? null,
        lastOperationId: cfg?.lastOperationId ?? null,
        lastOperationStatus: cfg?.lastOperationStatus ?? (capabilities.unsupportedCode ? 'UNSUPPORTED' : null),
        lastSafeAction: cfg?.lastSafeAction ?? 'NONE',
        lastSyncedAt: cfg?.lastSyncedAt?.toISOString() ?? mapping?.lastSyncedAt?.toISOString() ?? null,
        lastErrorCode: cfg?.lastErrorCode ?? mapping?.lastSyncError ?? capabilities.unsupportedCode,
        lastErrorMessage: cfg?.lastErrorMessage ?? capabilities.unsupportedReason,
        outOfDate,
      });
    }

    for (const dest of erpRows) {
      if (!allowedErpIds.has(dest.id)) continue;
      const capabilities = computeErpCapabilities(dest);
      const cfg = cfgByErp.get(dest.id);
      const externalItemId = cfg?.externalItemId ?? null;
      const linked = Boolean(externalItemId);
      const lastPublishedRev = cfg?.lastPublishedProductRevision ?? null;
      const outOfDate = Boolean(
        linked &&
        product.status !== 'ARCHIVED' &&
        lastPublishedRev !== null &&
        lastPublishedRev < product.revision &&
        cfg?.lastOperationStatus !== 'QUEUED' &&
        cfg?.lastOperationStatus !== 'PROCESSING',
      );
      destinations.push({
        destinationKind: 'ERP',
        destinationId: dest.id,
        destinationName: dest.configKey,
        platform: 'MOCK_ERP',
        transportMode: dest.providerKind,
        providerKind: dest.providerKind,
        destinationState: dest.state,
        capabilities: toMutableCapabilities(capabilities),
        linked,
        mappingId: null,
        externalItemId,
        externalVariantId: '',
        externalStatus: cfg?.externalStatus ?? null,
        autoSyncCatalog: cfg?.autoSyncCatalog === 'Y',
        autoSyncStock: false,
        consentRecordedAt: cfg?.consentRecordedAt?.toISOString() ?? null,
        overrides: { ...(cfg?.channelOverrides ?? {}) },
        channelMetadata: toMutableMetadata(cfg?.channelMetadata),
        lastPublishedProductRevision: lastPublishedRev,
        lastKnownRemoteRevision: cfg?.lastKnownRemoteRevision ?? null,
        lastOperationId: cfg?.lastOperationId ?? null,
        lastOperationStatus: cfg?.lastOperationStatus ?? (capabilities.unsupportedCode ? 'UNSUPPORTED' : null),
        lastSafeAction: cfg?.lastSafeAction ?? 'NONE',
        lastSyncedAt: cfg?.lastSyncedAt?.toISOString() ?? null,
        lastErrorCode: cfg?.lastErrorCode ?? capabilities.unsupportedCode,
        lastErrorMessage: cfg?.lastErrorMessage ?? capabilities.unsupportedReason,
        outOfDate,
      });
    }

    return {
      product: {
        id: product.id,
        sku: product.sku,
        title: product.title,
        status: product.status,
        basePriceCents: product.basePriceCents,
        availableStock: Math.max(0, product.currentStock - product.reservedStock - product.safetyStock),
        revision: product.revision,
      },
      destinations,
      recentOperations: opRows.map(op =>
        toOperationView(
          op,
          op.destinationKind === 'CONNECTION'
            ? (connNames.get(op.connectionId!) ?? 'Loja conectada')
            : (erpNames.get(op.erpDestinationId!) ?? 'Mock ERP'),
        ),
      ),
    };
  }

  async updateDestinationConfig(
    context: WorkspaceContext,
    actorUserId: string | null,
    productId: string,
    destinationKind: CatalogDestinationKind,
    destinationId: string,
    input: UpdateDestinationConfigInput,
  ): Promise<ProductDestinationBindingView> {
    if (!UUID_PATTERN.test(productId) || !UUID_PATTERN.test(destinationId)) {
      throw new HubError(422, 'INVALID_IDENTIFIER', 'Identificador de produto ou destino inválido.');
    }
    await this.runtime.managedMockErp?.ensureHydrated(context.workspaceId);

    await inTransaction(this.db, async (tx) => {
      // Ordem canônica: workspaces -> connections/erp_destinations -> products -> spoke_mappings -> catalog_destination_configs
      const [ws] = await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, context.workspaceId)).for('share');
      if (!ws) throw new HubError(404, 'WORKSPACE_NOT_FOUND', 'Workspace não encontrado.');

      let conn: typeof connections.$inferSelect | undefined;
      let erp: typeof erpDestinations.$inferSelect | undefined;
      if (destinationKind === 'CONNECTION') {
        [conn] = await tx.select().from(connections).where(and(
          eq(connections.workspaceId, context.workspaceId),
          eq(connections.id, destinationId),
        )).for('share');
        if (!conn) throw new HubError(404, 'CONNECTION_NOT_FOUND', 'Conexão não encontrada.');
        const cap = computeConnectionCapabilities(conn);
        if (cap.unsupportedCode === 'CHANNEL_PUBLISH_NOT_SUPPORTED') {
          throw new HubError(501, cap.unsupportedCode, cap.unsupportedReason!);
        }
      } else {
        [erp] = await tx.select().from(erpDestinations).where(and(
          eq(erpDestinations.workspaceId, context.workspaceId),
          eq(erpDestinations.id, destinationId),
        )).for('share');
        if (!erp) throw new HubError(404, 'ERP_DESTINATION_NOT_FOUND', 'Destino ERP não encontrado.');
        if (input.autoSyncStock === true) {
          throw new HubError(422, 'ERP_STOCK_SYNC_UNSUPPORTED', 'O Mock ERP não aceita espelhamento automático de estoque pelo cadastro; use reconciliação ou movimentações dedicadas.');
        }
      }

      const [product] = await tx.select().from(products).where(and(
        eq(products.workspaceId, context.workspaceId),
        eq(products.id, productId),
      )).for('share');
      if (!product) throw new HubError(404, 'CANONICAL_PRODUCT_NOT_FOUND', 'Produto canônico não encontrado.');
      if (product.status === 'ARCHIVED') {
        throw new HubError(409, 'PRODUCT_ARCHIVED', 'Produto arquivado não pode alterar políticas de sincronização.');
      }

      let mapping: typeof spokeMappings.$inferSelect | undefined;
      if (destinationKind === 'CONNECTION' && conn) {
        [mapping] = await tx.select().from(spokeMappings).where(and(
          eq(spokeMappings.workspaceId, context.workspaceId),
          eq(spokeMappings.productId, product.id),
          eq(spokeMappings.connectionId, conn.id),
        )).for('update');

        if (input.autoSyncStock === true) {
          if (product.status !== 'ACTIVE') {
            throw new HubError(409, 'PRODUCT_NOT_ACTIVE_FOR_SYNC', 'Somente produtos ativos podem habilitar sincronização automática de estoque.');
          }
          if (conn.state !== 'ACTIVE' || conn.credentialState !== 'CONNECTED') {
            throw new HubError(409, 'CONNECTION_NOT_ACTIVE_FOR_SYNC', 'Ative e autorize a conexão antes de habilitar sincronização de saldo.');
          }
        }
        if (mapping && input.autoSyncStock !== undefined) {
          const nextSync = input.autoSyncStock ? 'Y' : 'N';
          if (nextSync === 'Y') {
            validateSpokeMapping(mapping.marketplace, {
              externalItemId: mapping.externalItemId,
              externalVariantId: mapping.externalVariantId,
              sku: product.sku,
            }, conn.transportMode);
          }
          await tx.update(spokeMappings).set({
            syncEnabled: nextSync,
            updatedAt: sql`now()`,
          }).where(eq(spokeMappings.id, mapping.id));
        }
      }

      const existingCond = destinationKind === 'CONNECTION'
        ? and(
            eq(catalogDestinationConfigs.workspaceId, context.workspaceId),
            eq(catalogDestinationConfigs.productId, product.id),
            eq(catalogDestinationConfigs.connectionId, destinationId),
          )
        : and(
            eq(catalogDestinationConfigs.workspaceId, context.workspaceId),
            eq(catalogDestinationConfigs.productId, product.id),
            eq(catalogDestinationConfigs.erpDestinationId, destinationId),
          );

      const [existing] = await tx.select().from(catalogDestinationConfigs).where(existingCond).for('update');
      const nextOverrides = normalizeOverrides(existing?.channelOverrides, input.overrides);
      const nextMetadata = normalizeMetadata(existing?.channelMetadata, input.channelMetadata);
      const nextAutoCatalog: 'Y' | 'N' = input.autoSyncCatalog !== undefined ? (input.autoSyncCatalog ? 'Y' : 'N') : (existing?.autoSyncCatalog ?? 'N');
      const nextAutoStock: 'Y' | 'N' =
        destinationKind === 'ERP'
          ? 'N'
          : input.autoSyncStock !== undefined
            ? (input.autoSyncStock ? 'Y' : 'N')
            : (existing?.autoSyncStock ?? (mapping?.syncEnabled ?? 'N'));

      if (existing) {
        await tx.update(catalogDestinationConfigs).set({
          autoSyncCatalog: nextAutoCatalog,
          autoSyncStock: nextAutoStock,
          channelOverrides: nextOverrides,
          channelMetadata: nextMetadata,
          consentRecordedAt: existing.consentRecordedAt ?? new Date(),
          consentActorUserId: existing.consentActorUserId ?? actorUserId,
          updatedAt: new Date(),
        }).where(eq(catalogDestinationConfigs.id, existing.id));
      } else {
        await tx.insert(catalogDestinationConfigs).values({
          workspaceId: context.workspaceId,
          productId: product.id,
          destinationKind,
          connectionId: destinationKind === 'CONNECTION' ? destinationId : null,
          erpDestinationId: destinationKind === 'ERP' ? destinationId : null,
          mappingId: mapping?.id ?? null,
          externalItemId: mapping?.externalItemId ?? null,
          externalVariantId: mapping?.externalVariantId ?? '',
          autoSyncCatalog: nextAutoCatalog,
          autoSyncStock: nextAutoStock,
          consentRecordedAt: new Date(),
          consentActorUserId: actorUserId,
          channelOverrides: nextOverrides,
          channelMetadata: nextMetadata,
        });
      }
    });

    const listed = await this.listProductDestinations(context, productId);
    const matched = listed.destinations.find(d => d.destinationKind === destinationKind && d.destinationId === destinationId);
    if (!matched) throw new HubError(404, 'DESTINATION_NOT_FOUND', 'Destino não encontrado.');
    return matched;
  }

  /**
   * Registra consentimento, overrides/metadados e intenções duráveis por destino em uma transação SQL
   * (zero HTTP na transação), e depois executa cada destino de forma independente.
   */
  async publishToDestinations(
    context: WorkspaceContext,
    actorUserId: string | null,
    productId: string,
    input: PublishProductDestinationsInput,
  ): Promise<{
    productId: string;
    productRevision: number;
    summary: {
      applied: number;
      pending: number;
      requiresData: number;
      unsupported: number;
      conflict: number;
      uncertain: number;
      failed: number;
    };
    operations: CatalogSyncOperationView[];
  }> {
    if (!UUID_PATTERN.test(productId)) throw new HubError(422, 'INVALID_PRODUCT_ID', 'Identificador de produto inválido.');
    const idempotencyKey = input.idempotencyKey.trim();
    if (idempotencyKey.length < 8 || idempotencyKey.length > 120) {
      throw new HubError(422, 'INVALID_IDEMPOTENCY_KEY', 'Informe uma chave de idempotência válida (8 a 120 caracteres).');
    }
    if (input.consentConfirmed !== true) {
      throw new HubError(422, 'CONSENT_REQUIRED', 'É obrigatório confirmar expressamente a publicação/vinculação antes de enviar aos destinos.');
    }
    if (!input.targets || input.targets.length === 0 || input.targets.length > 20) {
      throw new HubError(422, 'INVALID_PUBLISH_TARGETS', 'Selecione entre 1 e 20 destinos.');
    }
    const seenTargets = new Set<string>();
    for (const target of input.targets) {
      if (!UUID_PATTERN.test(target.destinationId)) {
        throw new HubError(422, 'INVALID_DESTINATION_ID', 'Identificador de destino inválido.');
      }
      const key = `${target.destinationKind}:${target.destinationId}`;
      if (seenTargets.has(key)) {
        throw new HubError(422, 'DUPLICATE_PUBLISH_TARGET', 'Cada destino pode aparecer apenas uma vez na mesma solicitação.');
      }
      seenTargets.add(key);
    }

    await this.runtime.managedMockErp?.ensureHydrated(context.workspaceId);
    const allowedErpIds = new Set(
      (this.runtime.erpTargets ?? []).filter(t => t.workspaceId === context.workspaceId).map(t => t.erpDestinationId),
    );

    const phase1 = await inTransaction(this.db, async (tx) => {
      // Ordem canônica: workspaces -> connections/erp_destinations -> products -> spoke_mappings -> catalog_destination_configs -> catalog_sync_operations
      const [ws] = await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, context.workspaceId)).for('share');
      if (!ws) throw new HubError(404, 'WORKSPACE_NOT_FOUND', 'Workspace não encontrado.');

      const connTargetIds = [...new Set(input.targets.filter(t => t.destinationKind === 'CONNECTION').map(t => t.destinationId))].sort();
      const erpTargetIds = [...new Set(input.targets.filter(t => t.destinationKind === 'ERP').map(t => t.destinationId))].sort();

      const connRows = connTargetIds.length > 0
        ? await tx.select().from(connections).where(and(
            eq(connections.workspaceId, context.workspaceId),
            inArray(connections.id, connTargetIds),
          )).for('share')
        : [];
      const erpRows = erpTargetIds.length > 0
        ? await tx.select().from(erpDestinations).where(and(
            eq(erpDestinations.workspaceId, context.workspaceId),
            inArray(erpDestinations.id, erpTargetIds),
          )).for('share')
        : [];

      const connById = new Map(connRows.map(c => [c.id, c]));
      const erpById = new Map(erpRows.map(e => [e.id, e]));

      for (const target of input.targets) {
        if (target.destinationKind === 'CONNECTION' && !connById.has(target.destinationId)) {
          throw new HubError(404, 'CONNECTION_NOT_FOUND', 'Uma das lojas selecionadas não pertence a este negócio.');
        }
        if (target.destinationKind === 'ERP' && (!erpById.has(target.destinationId) || !allowedErpIds.has(target.destinationId))) {
          throw new HubError(404, 'ERP_DESTINATION_NOT_FOUND', 'Um dos destinos ERP selecionados não está disponível neste negócio.');
        }
      }

      const [product] = await tx.select().from(products).where(and(
        eq(products.workspaceId, context.workspaceId),
        eq(products.id, productId),
      )).for('update');
      if (!product) throw new HubError(404, 'CANONICAL_PRODUCT_NOT_FOUND', 'Produto canônico não encontrado.');
      if (product.status === 'ARCHIVED') {
        throw new HubError(409, 'PRODUCT_ARCHIVED', 'Produto arquivado não pode ser publicado ou sincronizado.');
      }

      const existingMappings = await tx.select().from(spokeMappings).where(and(
        eq(spokeMappings.workspaceId, context.workspaceId),
        eq(spokeMappings.productId, product.id),
      )).for('update');
      const existingConfigs = await tx.select().from(catalogDestinationConfigs).where(and(
        eq(catalogDestinationConfigs.workspaceId, context.workspaceId),
        eq(catalogDestinationConfigs.productId, product.id),
      )).for('update');

      const mappingByConn = new Map(existingMappings.map(m => [m.connectionId, m]));
      const cfgByKey = new Map(existingConfigs.map(c => [
        `${c.destinationKind}:${c.destinationKind === 'CONNECTION' ? c.connectionId! : c.erpDestinationId!}`,
        c,
      ]));

      const allOpIds: string[] = [];
      const toExecuteIds: string[] = [];

      for (const target of input.targets) {
        const destKey = `${target.destinationKind}:${target.destinationId}`;
        const opIdempotencyKey = `${idempotencyKey}:${destKey}`.slice(0, 150);

        // Idempotência exata por (workspace, idempotencyKey + destino): duplo clique nunca gera duas operações!
        const [existingOp] = await tx.select().from(catalogSyncOperations).where(and(
          eq(catalogSyncOperations.workspaceId, context.workspaceId),
          eq(catalogSyncOperations.idempotencyKey, opIdempotencyKey),
        )).for('update');
        if (existingOp) {
          allOpIds.push(existingOp.id);
          if (existingOp.status === 'QUEUED') toExecuteIds.push(existingOp.id);
          continue;
        }

        const conn = target.destinationKind === 'CONNECTION' ? connById.get(target.destinationId) : undefined;
        const erp = target.destinationKind === 'ERP' ? erpById.get(target.destinationId) : undefined;
        const cap = target.destinationKind === 'CONNECTION'
          ? computeConnectionCapabilities(conn!)
          : computeErpCapabilities(erp!);

        const actionAllowed =
          (target.action === 'LINK_EXISTING' && cap.canLinkExisting) ||
          (target.action === 'PUBLISH_NEW' && cap.canPublishNew) ||
          (target.action === 'UPDATE_CATALOG' && cap.canUpdateFields) ||
          (target.action === 'SYNC_STOCK' && cap.canSyncStock);

        if (!actionAllowed) {
          const unsupportedCode = cap.unsupportedCode ?? (target.action === 'SYNC_STOCK' && target.destinationKind === 'ERP' ? 'ERP_STOCK_SYNC_UNSUPPORTED' : 'OPERATION_NOT_SUPPORTED');
          const unsupportedReason = cap.unsupportedReason ?? (
            target.action === 'SYNC_STOCK' && target.destinationKind === 'ERP'
              ? 'Sincronização automática de saldo de vitrine não se aplica ao Mock ERP; use o cadastro de catálogo ou reconciliação.'
              : 'Operação não suportada para este destino.'
          );
          const [unsupportedOp] = await tx.insert(catalogSyncOperations).values({
            workspaceId: context.workspaceId,
            idempotencyKey: opIdempotencyKey,
            productId: product.id,
            destinationKind: target.destinationKind,
            connectionId: target.destinationKind === 'CONNECTION' ? target.destinationId : null,
            erpDestinationId: target.destinationKind === 'ERP' ? target.destinationId : null,
            connectionGeneration: conn?.generation ?? null,
            operationType: target.action,
            productRevision: product.revision,
            status: 'UNSUPPORTED',
            safeAction: 'NONE',
            payload: toJson({ action: target.action }),
            resultSnapshot: toJson({ unsupportedCode, unsupportedReason, modeLabel: cap.modeLabel }),
            correlationId: `oh-unsup-${Bun.randomUUIDv7()}`,
            actorUserId,
            errorCode: unsupportedCode,
            errorMessage: truncateMessage(unsupportedReason),
            finishedAt: new Date(),
          }).returning({ id: catalogSyncOperations.id });
          allOpIds.push(unsupportedOp!.id);
          continue;
        }

        const destScope = target.destinationKind === 'CONNECTION'
          ? and(
              eq(catalogSyncOperations.workspaceId, context.workspaceId),
              eq(catalogSyncOperations.productId, product.id),
              eq(catalogSyncOperations.connectionId, target.destinationId),
            )
          : and(
              eq(catalogSyncOperations.workspaceId, context.workspaceId),
              eq(catalogSyncOperations.productId, product.id),
              eq(catalogSyncOperations.erpDestinationId, target.destinationId),
            );

        if (target.action === 'PUBLISH_NEW') {
          const [uncertainOp] = await tx.select().from(catalogSyncOperations).where(and(
            destScope,
            eq(catalogSyncOperations.status, 'UNCERTAIN'),
          )).limit(1);
          if (uncertainOp) {
            throw new HubError(
              409,
              'RECONCILIATION_REQUIRED_BEFORE_PUBLISH',
              'Existe uma publicação anterior com resultado incerto neste destino. Execute a reconciliação na origem antes de publicar novamente.',
            );
          }
          const [inFlightPublish] = await tx.select().from(catalogSyncOperations).where(and(
            destScope,
            eq(catalogSyncOperations.operationType, 'PUBLISH_NEW'),
            inArray(catalogSyncOperations.status, ['QUEUED', 'PROCESSING']),
          )).limit(1);
          if (inFlightPublish) {
            allOpIds.push(inFlightPublish.id);
            if (inFlightPublish.status === 'QUEUED') toExecuteIds.push(inFlightPublish.id);
            continue;
          }
        }

        const existingCfg = cfgByKey.get(destKey);
        const existingMapping = target.destinationKind === 'CONNECTION' ? mappingByConn.get(target.destinationId) : undefined;
        const nextOverrides = normalizeOverrides(existingCfg?.channelOverrides, target.overrides);
        const nextMetadata = normalizeMetadata(existingCfg?.channelMetadata, target.channelMetadata);

        const wantsAutoStock = target.destinationKind === 'CONNECTION' && (target.autoSyncStock ?? (existingCfg ? existingCfg.autoSyncStock === 'Y' : existingMapping?.syncEnabled === 'Y'));
        if (target.action === 'SYNC_STOCK' && product.status !== 'ACTIVE') {
          throw new HubError(409, 'PRODUCT_NOT_ACTIVE_FOR_SYNC', 'Somente produtos ativos podem sincronizar estoque disponível com canais.');
        }
        const effectiveAutoStock: 'Y' | 'N' = (wantsAutoStock && product.status === 'ACTIVE') ? 'Y' : 'N';
        const effectiveAutoCatalog: 'Y' | 'N' = (target.autoSyncCatalog ?? (existingCfg?.autoSyncCatalog === 'Y')) ? 'Y' : 'N';

        if (target.action === 'LINK_EXISTING' && target.destinationKind === 'CONNECTION') {
          const extId = target.externalItemId?.trim() ?? '';
          const extVar = target.externalVariantId?.trim() ?? '';
          if (!extId) {
            throw new HubError(422, 'EXTERNAL_ITEM_ID_REQUIRED', 'Informe o identificador do anúncio existente para vincular.');
          }
          validateSpokeMapping('MERCADO_LIVRE', {
            externalItemId: extId,
            externalVariantId: extVar,
            sku: product.sku,
          }, conn!.transportMode);
        }

        let configId = existingCfg?.id;
        if (existingCfg) {
          await tx.update(catalogDestinationConfigs).set({
            autoSyncCatalog: effectiveAutoCatalog,
            autoSyncStock: effectiveAutoStock,
            consentRecordedAt: new Date(),
            consentActorUserId: actorUserId,
            channelOverrides: nextOverrides,
            channelMetadata: nextMetadata,
            updatedAt: new Date(),
          }).where(eq(catalogDestinationConfigs.id, existingCfg.id));
        } else {
          const [insertedCfg] = await tx.insert(catalogDestinationConfigs).values({
            workspaceId: context.workspaceId,
            productId: product.id,
            destinationKind: target.destinationKind,
            connectionId: target.destinationKind === 'CONNECTION' ? target.destinationId : null,
            erpDestinationId: target.destinationKind === 'ERP' ? target.destinationId : null,
            mappingId: existingMapping?.id ?? null,
            externalItemId: existingMapping?.externalItemId ?? null,
            externalVariantId: existingMapping?.externalVariantId ?? '',
            autoSyncCatalog: effectiveAutoCatalog,
            autoSyncStock: effectiveAutoStock,
            consentRecordedAt: new Date(),
            consentActorUserId: actorUserId,
            channelOverrides: nextOverrides,
            channelMetadata: nextMetadata,
          }).returning({ id: catalogDestinationConfigs.id });
          configId = insertedCfg!.id;
        }

        if (existingMapping && target.destinationKind === 'CONNECTION' && target.autoSyncStock !== undefined) {
          await tx.update(spokeMappings).set({
            syncEnabled: effectiveAutoStock,
            updatedAt: sql`now()`,
          }).where(eq(spokeMappings.id, existingMapping.id));
        }

        // Supersede operações QUEUED obsoletas do mesmo tipo
        if (target.action === 'UPDATE_CATALOG' || target.action === 'SYNC_STOCK') {
          await tx.update(catalogSyncOperations).set({
            status: 'SUPERSEDED',
            safeAction: 'NONE',
            errorCode: 'SUPERSEDED_BY_NEWER_OPERATION',
            errorMessage: 'Substituída por nova solicitação de sincronização.',
            finishedAt: new Date(),
            updatedAt: new Date(),
          }).where(and(
            destScope,
            eq(catalogSyncOperations.operationType, target.action),
            eq(catalogSyncOperations.status, 'QUEUED'),
          ));
        }

        const effectiveFields = resolveEffectiveFields(product, nextOverrides);
        const availableStock = Math.max(0, product.currentStock - product.reservedStock - product.safetyStock);
        const resolvedExternalItemId =
          target.externalItemId?.trim() ||
          existingCfg?.externalItemId ||
          existingMapping?.externalItemId ||
          null;
        const resolvedExternalVariantId =
          target.externalVariantId?.trim() ??
          existingCfg?.externalVariantId ??
          existingMapping?.externalVariantId ??
          '';

        const opPayload: OperationPayload = {
          externalItemId: resolvedExternalItemId,
          externalVariantId: resolvedExternalVariantId,
          forceOverwriteConflict: target.forceOverwriteConflict === true,
          ...effectiveFields,
          availableStock,
        };

        const [op] = await tx.insert(catalogSyncOperations).values({
          workspaceId: context.workspaceId,
          idempotencyKey: opIdempotencyKey,
          productId: product.id,
          destinationKind: target.destinationKind,
          connectionId: target.destinationKind === 'CONNECTION' ? target.destinationId : null,
          erpDestinationId: target.destinationKind === 'ERP' ? target.destinationId : null,
          connectionGeneration: conn?.generation ?? null,
          operationType: target.action,
          productRevision: product.revision,
          status: 'QUEUED',
          safeAction: 'NONE',
          payload: toJson(opPayload),
          externalItemId: resolvedExternalItemId,
          externalVariantId: resolvedExternalVariantId,
          correlationId: `oh-${target.action.toLowerCase()}-${Bun.randomUUIDv7()}`,
          actorUserId,
        }).returning({ id: catalogSyncOperations.id });

        if (configId) {
          await tx.update(catalogDestinationConfigs).set({
            lastOperationId: op!.id,
            lastOperationStatus: 'QUEUED',
            lastSafeAction: 'NONE',
            updatedAt: new Date(),
          }).where(eq(catalogDestinationConfigs.id, configId));
        }

        allOpIds.push(op!.id);
        toExecuteIds.push(op!.id);
      }

      return { productRevision: product.revision, allOpIds, toExecuteIds };
    });

    // Fase 2 (estritamente FORA de transação SQL): executa cada destino de forma independente
    if (phase1.toExecuteIds.length > 0) {
      await Promise.allSettled(phase1.toExecuteIds.map(id => this.processOperationById(id)));
    }

    const [{ connNames, erpNames }, finalRows] = await Promise.all([
      this.resolveDestinationNames(context.workspaceId),
      this.db.select().from(catalogSyncOperations).where(and(
        eq(catalogSyncOperations.workspaceId, context.workspaceId),
        inArray(catalogSyncOperations.id, phase1.allOpIds),
      )),
    ]);

    const rowById = new Map(finalRows.map(r => [r.id, r]));
    const orderedOps = phase1.allOpIds
      .map(id => rowById.get(id))
      .filter((r): r is typeof catalogSyncOperations.$inferSelect => Boolean(r))
      .map(row =>
        toOperationView(
          row,
          row.destinationKind === 'CONNECTION'
            ? (connNames.get(row.connectionId!) ?? 'Loja conectada')
            : (erpNames.get(row.erpDestinationId!) ?? 'Mock ERP'),
        ),
      );

    return {
      productId,
      productRevision: phase1.productRevision,
      summary: {
        applied: orderedOps.filter(o => o.status === 'APPLIED').length,
        pending: orderedOps.filter(o => o.status === 'QUEUED' || o.status === 'PROCESSING').length,
        requiresData: orderedOps.filter(o => o.status === 'REQUIRES_DATA').length,
        unsupported: orderedOps.filter(o => o.status === 'UNSUPPORTED').length,
        conflict: orderedOps.filter(o => o.status === 'CONFLICT').length,
        uncertain: orderedOps.filter(o => o.status === 'UNCERTAIN').length,
        failed: orderedOps.filter(o => o.status === 'FAILED').length,
      },
      operations: orderedOps,
    };
  }

  /** Retomada segura: recusa UNCERTAIN (exige /reconcile), recusa UNSUPPORTED e exige confirmação explícita em CONFLICT. */
  async retryOperation(
    context: WorkspaceContext,
    actorUserId: string | null,
    operationId: string,
    options: { readonly forceOverwriteConflict?: boolean } = {},
  ): Promise<CatalogSyncOperationView> {
    if (!UUID_PATTERN.test(operationId)) throw new HubError(422, 'INVALID_OPERATION_ID', 'Identificador de operação inválido.');
    await this.runtime.managedMockErp?.ensureHydrated(context.workspaceId);

    const [opMeta] = await this.db.select({
      productId: catalogSyncOperations.productId,
      destinationKind: catalogSyncOperations.destinationKind,
      connectionId: catalogSyncOperations.connectionId,
      erpDestinationId: catalogSyncOperations.erpDestinationId,
    }).from(catalogSyncOperations).where(and(
      eq(catalogSyncOperations.workspaceId, context.workspaceId),
      eq(catalogSyncOperations.id, operationId),
    ));
    if (!opMeta) throw new HubError(404, 'SYNC_OPERATION_NOT_FOUND', 'Operação de sincronização não encontrada.');

    const nextOpId = await inTransaction(this.db, async (tx) => {
      // Ordem canônica: workspaces -> connections/erp_destinations -> products -> catalog_destination_configs -> catalog_sync_operations
      const [ws] = await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, context.workspaceId)).for('share');
      if (!ws) throw new HubError(404, 'WORKSPACE_NOT_FOUND', 'Workspace não encontrado.');

      let connGen: number | null = null;
      if (opMeta.destinationKind === 'CONNECTION') {
        const [conn] = await tx.select().from(connections).where(and(
          eq(connections.workspaceId, context.workspaceId),
          eq(connections.id, opMeta.connectionId!),
        )).for('share');
        if (!conn || conn.state !== 'ACTIVE' || conn.credentialState !== 'CONNECTED') {
          throw new HubError(409, 'DESTINATION_NOT_READY', 'Ative e autorize a loja antes de retentar esta operação.');
        }
        connGen = conn.generation;
      } else {
        const [erp] = await tx.select().from(erpDestinations).where(and(
          eq(erpDestinations.workspaceId, context.workspaceId),
          eq(erpDestinations.id, opMeta.erpDestinationId!),
        )).for('share');
        if (!erp || erp.state !== 'ACTIVE') {
          throw new HubError(409, 'DESTINATION_NOT_READY', 'Ative o destino Mock ERP antes de retentar esta operação.');
        }
      }

      const [product] = await tx.select().from(products).where(and(
        eq(products.workspaceId, context.workspaceId),
        eq(products.id, opMeta.productId),
      )).for('share');
      if (!product || product.status === 'ARCHIVED') {
        throw new HubError(409, 'PRODUCT_ARCHIVED', 'Produto indisponível ou arquivado para retentativa.');
      }

      const cfgCond = opMeta.destinationKind === 'CONNECTION'
        ? and(
            eq(catalogDestinationConfigs.workspaceId, context.workspaceId),
            eq(catalogDestinationConfigs.productId, product.id),
            eq(catalogDestinationConfigs.connectionId, opMeta.connectionId!),
          )
        : and(
            eq(catalogDestinationConfigs.workspaceId, context.workspaceId),
            eq(catalogDestinationConfigs.productId, product.id),
            eq(catalogDestinationConfigs.erpDestinationId, opMeta.erpDestinationId!),
          );
      const [cfg] = await tx.select().from(catalogDestinationConfigs).where(cfgCond).for('update');

      const [op] = await tx.select().from(catalogSyncOperations).where(and(
        eq(catalogSyncOperations.workspaceId, context.workspaceId),
        eq(catalogSyncOperations.id, operationId),
      )).for('update');
      if (!op) throw new HubError(404, 'SYNC_OPERATION_NOT_FOUND', 'Operação de sincronização não encontrada.');

      if (op.status === 'UNCERTAIN') {
        throw new HubError(
          409,
          'RECONCILIATION_REQUIRED_BEFORE_RETRY',
          'Esta operação terminou com resultado incerto. Execute primeiro a verificação/reconciliação na origem para evitar duplicação.',
        );
      }
      if (op.status === 'UNSUPPORTED') {
        throw new HubError(409, 'OPERATION_UNSUPPORTED', 'Esta operação não é suportada para o destino selecionado.');
      }
      if (op.status === 'APPLIED') {
        throw new HubError(409, 'OPERATION_ALREADY_APPLIED', 'Esta operação já foi aplicada.');
      }
      if (op.status === 'QUEUED' || op.status === 'PROCESSING') {
        throw new HubError(409, 'OPERATION_IN_PROGRESS', 'Esta operação já está em andamento.');
      }
      if (op.status === 'CONFLICT' && !options.forceOverwriteConflict) {
        throw new HubError(
          409,
          'CONFLICT_CONFIRMATION_REQUIRED',
          'Confirme expressamente a sobrescrita do conflito externo ou importe/revise o item antes de reenviar.',
        );
      }

      const nextOperationType: CatalogSyncOperationType =
        op.operationType === 'RECONCILE_UNCERTAIN' ? 'PUBLISH_NEW' : op.operationType;

      if (nextOperationType === 'SYNC_STOCK' && product.status !== 'ACTIVE') {
        throw new HubError(409, 'PRODUCT_NOT_ACTIVE_FOR_SYNC', 'Somente produtos ativos podem sincronizar estoque disponível com canais.');
      }

      const destScope = op.destinationKind === 'CONNECTION'
        ? and(
            eq(catalogSyncOperations.workspaceId, context.workspaceId),
            eq(catalogSyncOperations.productId, product.id),
            eq(catalogSyncOperations.connectionId, op.connectionId!),
          )
        : and(
            eq(catalogSyncOperations.workspaceId, context.workspaceId),
            eq(catalogSyncOperations.productId, product.id),
            eq(catalogSyncOperations.erpDestinationId, op.erpDestinationId!),
          );

      if (nextOperationType === 'PUBLISH_NEW') {
        const [uncertainOp] = await tx.select({ id: catalogSyncOperations.id }).from(catalogSyncOperations).where(and(
          destScope,
          eq(catalogSyncOperations.status, 'UNCERTAIN'),
        )).limit(1);
        if (uncertainOp) {
          throw new HubError(
            409,
            'RECONCILIATION_REQUIRED_BEFORE_PUBLISH',
            'Existe uma publicação anterior com resultado incerto neste destino. Execute a reconciliação na origem antes de publicar novamente.',
          );
        }
      }

      // Deduplicação contra duplo clique concorrente no botão "Tentar novamente"
      const [inFlightSame] = await tx.select({ id: catalogSyncOperations.id }).from(catalogSyncOperations).where(and(
        destScope,
        eq(catalogSyncOperations.operationType, nextOperationType),
        inArray(catalogSyncOperations.status, ['QUEUED', 'PROCESSING']),
      )).limit(1);
      if (inFlightSame) return inFlightSame.id;

      const effective = resolveEffectiveFields(product, cfg?.channelOverrides);
      const availableStock = Math.max(0, product.currentStock - product.reservedStock - product.safetyStock);
      const oldPayload = (op.payload && typeof op.payload === 'object' && !Array.isArray(op.payload) ? op.payload : {}) as OperationPayload;

      const [retried] = await tx.insert(catalogSyncOperations).values({
        workspaceId: context.workspaceId,
        idempotencyKey: `retry:${op.id}:${Bun.randomUUIDv7()}`.slice(0, 150),
        productId: product.id,
        destinationKind: op.destinationKind,
        connectionId: op.connectionId,
        erpDestinationId: op.erpDestinationId,
        connectionGeneration: connGen,
        operationType: nextOperationType,
        productRevision: product.revision,
        status: 'QUEUED',
        safeAction: 'NONE',
        payload: toJson({
          ...oldPayload,
          externalItemId: cfg?.externalItemId ?? op.externalItemId,
          externalVariantId: cfg?.externalVariantId ?? op.externalVariantId,
          ...effective,
          availableStock,
          forceOverwriteConflict: options.forceOverwriteConflict === true,
        }),
        externalItemId: cfg?.externalItemId ?? op.externalItemId,
        externalVariantId: cfg?.externalVariantId ?? op.externalVariantId,
        correlationId: `oh-retry-${Bun.randomUUIDv7()}`,
        actorUserId,
      }).returning({ id: catalogSyncOperations.id });

      if (cfg) {
        await tx.update(catalogDestinationConfigs).set({
          lastOperationId: retried!.id,
          lastOperationStatus: 'QUEUED',
          lastSafeAction: 'NONE',
          updatedAt: new Date(),
        }).where(eq(catalogDestinationConfigs.id, cfg.id));
      }
      return retried!.id;
    });

    await this.processOperationById(nextOpId);
    const [{ connNames, erpNames }, [row]] = await Promise.all([
      this.resolveDestinationNames(context.workspaceId),
      this.db.select().from(catalogSyncOperations).where(eq(catalogSyncOperations.id, nextOpId)),
    ]);
    return toOperationView(
      row!,
      row!.destinationKind === 'CONNECTION'
        ? (connNames.get(row!.connectionId!) ?? 'Loja conectada')
        : (erpNames.get(row!.erpDestinationId!) ?? 'Mock ERP'),
    );
  }

  /**
   * Reconciliação explícita para operação UNCERTAIN: consulta a origem por SKU sem jamais repetir POST.
   * Se o anúncio existir na origem, vincula-o sem duplicação; se não existir, libera retry seguro.
   */
  async reconcileUncertainOperation(
    context: WorkspaceContext,
    actorUserId: string | null,
    operationId: string,
  ): Promise<CatalogSyncOperationView> {
    if (!UUID_PATTERN.test(operationId)) throw new HubError(422, 'INVALID_OPERATION_ID', 'Identificador de operação inválido.');
    await this.runtime.managedMockErp?.ensureHydrated(context.workspaceId);

    const [opMeta] = await this.db.select({
      productId: catalogSyncOperations.productId,
      destinationKind: catalogSyncOperations.destinationKind,
      connectionId: catalogSyncOperations.connectionId,
      erpDestinationId: catalogSyncOperations.erpDestinationId,
    }).from(catalogSyncOperations).where(and(
      eq(catalogSyncOperations.workspaceId, context.workspaceId),
      eq(catalogSyncOperations.id, operationId),
    ));
    if (!opMeta) throw new HubError(404, 'SYNC_OPERATION_NOT_FOUND', 'Operação não encontrada.');

    const reconcileOpId = await inTransaction(this.db, async (tx) => {
      // Ordem canônica: workspaces -> connections/erp_destinations -> products -> catalog_destination_configs -> catalog_sync_operations
      const [ws] = await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, context.workspaceId)).for('share');
      if (!ws) throw new HubError(404, 'WORKSPACE_NOT_FOUND', 'Workspace não encontrado.');

      let connGen: number | null = null;
      if (opMeta.destinationKind === 'CONNECTION') {
        const [conn] = await tx.select().from(connections).where(and(
          eq(connections.workspaceId, context.workspaceId),
          eq(connections.id, opMeta.connectionId!),
        )).for('share');
        if (!conn || conn.state !== 'ACTIVE' || conn.credentialState !== 'CONNECTED') {
          throw new HubError(409, 'DESTINATION_NOT_READY', 'Ative e autorize a loja antes de reconciliar a operação.');
        }
        connGen = conn.generation;
      } else {
        const [erp] = await tx.select().from(erpDestinations).where(and(
          eq(erpDestinations.workspaceId, context.workspaceId),
          eq(erpDestinations.id, opMeta.erpDestinationId!),
        )).for('share');
        if (!erp || erp.state !== 'ACTIVE') {
          throw new HubError(409, 'DESTINATION_NOT_READY', 'Ative o destino ERP antes de reconciliar.');
        }
      }

      const [product] = await tx.select({ id: products.id }).from(products).where(and(
        eq(products.workspaceId, context.workspaceId),
        eq(products.id, opMeta.productId),
      )).for('share');
      if (!product) throw new HubError(404, 'CANONICAL_PRODUCT_NOT_FOUND', 'Produto canônico não encontrado.');

      const cfgCond = opMeta.destinationKind === 'CONNECTION'
        ? and(
            eq(catalogDestinationConfigs.workspaceId, context.workspaceId),
            eq(catalogDestinationConfigs.productId, opMeta.productId),
            eq(catalogDestinationConfigs.connectionId, opMeta.connectionId!),
          )
        : and(
            eq(catalogDestinationConfigs.workspaceId, context.workspaceId),
            eq(catalogDestinationConfigs.productId, opMeta.productId),
            eq(catalogDestinationConfigs.erpDestinationId, opMeta.erpDestinationId!),
          );
      await tx.select({ id: catalogDestinationConfigs.id }).from(catalogDestinationConfigs).where(cfgCond).for('update');

      const [op] = await tx.select().from(catalogSyncOperations).where(and(
        eq(catalogSyncOperations.workspaceId, context.workspaceId),
        eq(catalogSyncOperations.id, operationId),
      )).for('update');
      if (!op) throw new HubError(404, 'SYNC_OPERATION_NOT_FOUND', 'Operação não encontrada.');
      if (op.status !== 'UNCERTAIN') {
        throw new HubError(409, 'OPERATION_NOT_UNCERTAIN', 'Somente operações com resultado incerto exigem reconciliação.');
      }

      const destScope = op.destinationKind === 'CONNECTION'
        ? and(
            eq(catalogSyncOperations.workspaceId, context.workspaceId),
            eq(catalogSyncOperations.productId, op.productId),
            eq(catalogSyncOperations.connectionId, op.connectionId!),
          )
        : and(
            eq(catalogSyncOperations.workspaceId, context.workspaceId),
            eq(catalogSyncOperations.productId, op.productId),
            eq(catalogSyncOperations.erpDestinationId, op.erpDestinationId!),
          );

      // Deduplicação contra cliques concorrentes em "Verificar na origem"
      const [inFlightRec] = await tx.select({ id: catalogSyncOperations.id }).from(catalogSyncOperations).where(and(
        destScope,
        eq(catalogSyncOperations.operationType, 'RECONCILE_UNCERTAIN'),
        inArray(catalogSyncOperations.status, ['QUEUED', 'PROCESSING']),
      )).limit(1);
      if (inFlightRec) return inFlightRec.id;

      const [reconcileOp] = await tx.insert(catalogSyncOperations).values({
        workspaceId: context.workspaceId,
        idempotencyKey: `reconcile:${op.id}:${Bun.randomUUIDv7()}`.slice(0, 150),
        productId: op.productId,
        destinationKind: op.destinationKind,
        connectionId: op.connectionId,
        erpDestinationId: op.erpDestinationId,
        connectionGeneration: connGen,
        operationType: 'RECONCILE_UNCERTAIN',
        productRevision: op.productRevision,
        status: 'QUEUED',
        safeAction: 'NONE',
        payload: toJson({ targetOperationId: op.id }),
        correlationId: `oh-rec-${Bun.randomUUIDv7()}`,
        actorUserId,
      }).returning({ id: catalogSyncOperations.id });

      return reconcileOp!.id;
    });

    await this.processOperationById(reconcileOpId);
    const [{ connNames, erpNames }, [row]] = await Promise.all([
      this.resolveDestinationNames(context.workspaceId),
      this.db.select().from(catalogSyncOperations).where(eq(catalogSyncOperations.id, reconcileOpId)),
    ]);
    return toOperationView(
      row!,
      row!.destinationKind === 'CONNECTION'
        ? (connNames.get(row!.connectionId!) ?? 'Loja conectada')
        : (erpNames.get(row!.erpDestinationId!) ?? 'Mock ERP'),
    );
  }

  /** Drena operações QUEUED de um produto após o commit do banco (nunca propaga erro HTTP de destino para a mutação canônica). */
  async drainProductOperations(context: WorkspaceContext, productId: string): Promise<void> {
    const queued = await this.db.select({ id: catalogSyncOperations.id }).from(catalogSyncOperations).where(and(
      eq(catalogSyncOperations.workspaceId, context.workspaceId),
      eq(catalogSyncOperations.productId, productId),
      eq(catalogSyncOperations.status, 'QUEUED'),
    )).orderBy(asc(catalogSyncOperations.createdAt), asc(catalogSyncOperations.id)).limit(20);
    if (queued.length === 0) return;
    await Promise.allSettled(queued.map(row => this.processOperationById(row.id)));
  }

  /** Verifica e suprime eco de notificação externa gerada pela própria escrita recente do Hub. */
  async checkInboundEchoSuppression(
    workspaceId: string,
    connectionId: string,
    externalItemId: string,
  ): Promise<{ readonly suppressed: boolean; readonly correlationId: string | null }> {
    const [cfg] = await this.db.select({
      lastEchoCorrelationId: catalogDestinationConfigs.lastEchoCorrelationId,
      lastEchoAt: catalogDestinationConfigs.lastEchoAt,
    }).from(catalogDestinationConfigs).where(and(
      eq(catalogDestinationConfigs.workspaceId, workspaceId),
      eq(catalogDestinationConfigs.connectionId, connectionId),
      eq(catalogDestinationConfigs.externalItemId, externalItemId),
    )).limit(1);

    if (cfg?.lastEchoAt && cfg.lastEchoCorrelationId && Date.now() - cfg.lastEchoAt.getTime() <= ECHO_WINDOW_MS) {
      return { suppressed: true, correlationId: cfg.lastEchoCorrelationId };
    }
    return { suppressed: false, correlationId: null };
  }

  /** Worker tick: reivindica 1 operação QUEUED ou com lease expirado respeitando exclusão por (produto, destino). */
  async runOnce(): Promise<boolean> {
    if (this.busy) return false;
    this.busy = true;
    try {
      const claimed = await this.claimOperation(null);
      if (!claimed) return false;
      if (claimed.kind === 'crash_uncertain') return true;
      if (claimed.kind === 'claimed') {
        await this.executeClaimedOperation(claimed.op);
      }
      await this.drainDestinationQueue(this.scopeOfOperation(claimed.op));
      return true;
    } finally {
      this.busy = false;
    }
  }

  /**
   * Processa uma operação específica por ID com claim atômico + exclusão single-flight por (produto, destino).
   * Após liberar o slot PROCESSING do destino, drena automaticamente operações QUEUED pendentes daquele destino
   * (por exemplo, revisões mais novas aguardando o slot ou convergência enfileirada na conclusão de PUBLISH_NEW).
   */
  async processOperationById(operationId: string): Promise<boolean> {
    const claimed = await this.claimOperation(operationId);
    if (!claimed) return false;
    if (claimed.kind === 'crash_uncertain') return true;
    if (claimed.kind === 'claimed') {
      await this.executeClaimedOperation(claimed.op);
    }
    await this.drainDestinationQueue(this.scopeOfOperation(claimed.op));
    return true;
  }

  private scopeOfOperation(op: Pick<
    typeof catalogSyncOperations.$inferSelect,
    'workspaceId' | 'productId' | 'destinationKind' | 'connectionId' | 'erpDestinationId'
  >) {
    return {
      workspaceId: op.workspaceId,
      productId: op.productId,
      destinationKind: op.destinationKind,
      connectionId: op.connectionId,
      erpDestinationId: op.erpDestinationId,
    } as const;
  }

  private destinationOpCondition(scope: {
    readonly workspaceId: string;
    readonly productId: string;
    readonly destinationKind: CatalogDestinationKind;
    readonly connectionId: string | null;
    readonly erpDestinationId: string | null;
  }) {
    return scope.destinationKind === 'CONNECTION'
      ? and(
          eq(catalogSyncOperations.workspaceId, scope.workspaceId),
          eq(catalogSyncOperations.productId, scope.productId),
          eq(catalogSyncOperations.connectionId, scope.connectionId!),
        )
      : and(
          eq(catalogSyncOperations.workspaceId, scope.workspaceId),
          eq(catalogSyncOperations.productId, scope.productId),
          eq(catalogSyncOperations.erpDestinationId, scope.erpDestinationId!),
        );
  }

  private destinationCfgCondition(scope: {
    readonly workspaceId: string;
    readonly productId: string;
    readonly destinationKind: CatalogDestinationKind;
    readonly connectionId: string | null;
    readonly erpDestinationId: string | null;
  }) {
    return scope.destinationKind === 'CONNECTION'
      ? and(
          eq(catalogDestinationConfigs.workspaceId, scope.workspaceId),
          eq(catalogDestinationConfigs.productId, scope.productId),
          eq(catalogDestinationConfigs.connectionId, scope.connectionId!),
        )
      : and(
          eq(catalogDestinationConfigs.workspaceId, scope.workspaceId),
          eq(catalogDestinationConfigs.productId, scope.productId),
          eq(catalogDestinationConfigs.erpDestinationId, scope.erpDestinationId!),
        );
  }

  private async drainDestinationQueue(scope: {
    readonly workspaceId: string;
    readonly productId: string;
    readonly destinationKind: CatalogDestinationKind;
    readonly connectionId: string | null;
    readonly erpDestinationId: string | null;
  }): Promise<void> {
    for (let step = 0; step < 12; step++) {
      const next = await this.claimOperation(null, scope);
      if (!next) return;
      if (next.kind === 'crash_uncertain') return;
      if (next.kind === 'superseded') continue;
      await this.executeClaimedOperation(next.op);
    }
  }

  private async claimOperation(
    specificId: string | null,
    destinationFilter?: {
      readonly workspaceId: string;
      readonly productId: string;
      readonly destinationKind: CatalogDestinationKind;
      readonly connectionId: string | null;
      readonly erpDestinationId: string | null;
    },
  ): Promise<
    | { readonly kind: 'claimed'; readonly op: typeof catalogSyncOperations.$inferSelect }
    | { readonly kind: 'crash_uncertain'; readonly op: typeof catalogSyncOperations.$inferSelect }
    | { readonly kind: 'superseded'; readonly op: typeof catalogSyncOperations.$inferSelect }
    | null
  > {
    type Scope = {
      readonly workspaceId: string;
      readonly productId: string;
      readonly destinationKind: CatalogDestinationKind;
      readonly connectionId: string | null;
      readonly erpDestinationId: string | null;
    };

    const scopesToTry: Scope[] = [];
    if (specificId) {
      const [meta] = await this.db.select({
        workspaceId: catalogSyncOperations.workspaceId,
        productId: catalogSyncOperations.productId,
        destinationKind: catalogSyncOperations.destinationKind,
        connectionId: catalogSyncOperations.connectionId,
        erpDestinationId: catalogSyncOperations.erpDestinationId,
        status: catalogSyncOperations.status,
        leaseUntil: catalogSyncOperations.leaseUntil,
      }).from(catalogSyncOperations).where(eq(catalogSyncOperations.id, specificId)).limit(1);
      if (!meta) return null;
      const eligible = meta.status === 'QUEUED' || (meta.status === 'PROCESSING' && (!meta.leaseUntil || meta.leaseUntil.getTime() < Date.now()));
      if (!eligible) return null;
      scopesToTry.push(this.scopeOfOperation(meta));
    } else if (destinationFilter) {
      scopesToTry.push(destinationFilter);
    } else {
      const now = new Date();
      const candidates = await this.db.select({
        workspaceId: catalogSyncOperations.workspaceId,
        productId: catalogSyncOperations.productId,
        destinationKind: catalogSyncOperations.destinationKind,
        connectionId: catalogSyncOperations.connectionId,
        erpDestinationId: catalogSyncOperations.erpDestinationId,
      }).from(catalogSyncOperations)
        .where(or(
          eq(catalogSyncOperations.status, 'QUEUED'),
          and(eq(catalogSyncOperations.status, 'PROCESSING'), lt(catalogSyncOperations.leaseUntil, now)),
        ))
        .orderBy(asc(catalogSyncOperations.createdAt), asc(catalogSyncOperations.id))
        .limit(24);
      const seen = new Set<string>();
      for (const c of candidates) {
        const key = `${c.workspaceId}:${c.productId}:${c.destinationKind}:${c.connectionId ?? c.erpDestinationId ?? ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        scopesToTry.push(this.scopeOfOperation(c));
      }
    }

    for (const scope of scopesToTry) {
      try {
        const attempt = await inTransaction(this.db, async (tx) => {
          const now = new Date();
          // Ordem canônica estrita: products -> catalog_destination_configs -> catalog_sync_operations
          const [product] = await tx.select({
            id: products.id,
            revision: products.revision,
            status: products.status,
          }).from(products).where(and(
            eq(products.workspaceId, scope.workspaceId),
            eq(products.id, scope.productId),
          )).for('share');

          const [lockedCfg] = await tx.select().from(catalogDestinationConfigs)
            .where(this.destinationCfgCondition(scope))
            .for('update');

          const destCond = this.destinationOpCondition(scope);
          const processingRows = await tx.select().from(catalogSyncOperations)
            .where(and(destCond, eq(catalogSyncOperations.status, 'PROCESSING')))
            .for('update');

          for (const proc of processingRows) {
            // Exclusão single-flight durável: jamais iniciar segunda escrita enquanto existir lease ativo no mesmo (produto, destino)!
            if (proc.leaseUntil && proc.leaseUntil.getTime() >= now.getTime()) {
              return null;
            }

            // Lease expirado: recuperar com segurança
            if (proc.operationType === 'PUBLISH_NEW' && proc.attempts >= 1) {
              const [uncertain] = await tx.update(catalogSyncOperations).set({
                status: 'UNCERTAIN',
                safeAction: 'RECONCILE',
                leaseToken: null,
                leaseUntil: null,
                errorCode: 'WORKER_CRASHED_DURING_PUBLISH',
                errorMessage: 'O worker foi interrompido durante a publicação; verifique na origem se o anúncio foi criado antes de tentar novamente.',
                finishedAt: now,
                updatedAt: now,
              }).where(eq(catalogSyncOperations.id, proc.id)).returning();

              await this.syncConfigOutcomeInTx(tx, uncertain!, {
                status: 'UNCERTAIN',
                safeAction: 'RECONCILE',
                errorCode: 'WORKER_CRASHED_DURING_PUBLISH',
                errorMessage: uncertain!.errorMessage,
              }, lockedCfg ?? null);
              return { kind: 'crash_uncertain' as const, op: uncertain! };
            }

            if (proc.operationType === 'UPDATE_CATALOG' || proc.operationType === 'SYNC_STOCK') {
              const [newerSameType] = await tx.select({ id: catalogSyncOperations.id }).from(catalogSyncOperations).where(and(
                destCond,
                eq(catalogSyncOperations.operationType, proc.operationType),
                inArray(catalogSyncOperations.status, ['QUEUED', 'APPLIED']),
                sql`${catalogSyncOperations.productRevision} > ${proc.productRevision}`,
              )).limit(1);

              const supersededCheck = this.isOperationSuperseded(
                proc.operationType,
                proc.productRevision,
                product?.revision,
                lockedCfg,
                Boolean(newerSameType),
              );

              if (supersededCheck || (specificId !== null && specificId !== proc.id)) {
                // Operação expirada já está superada: libera slot único e invalida leaseToken do worker atrasado!
                const [supersededExpired] = await tx.update(catalogSyncOperations).set({
                  status: 'SUPERSEDED',
                  safeAction: 'NONE',
                  leaseToken: null,
                  leaseUntil: null,
                  errorCode: 'SUPERSEDED_AFTER_LEASE_EXPIRY',
                  errorMessage: 'Operação expirada substituída por revisão mais recente do produto.',
                  finishedAt: now,
                  updatedAt: now,
                }).where(eq(catalogSyncOperations.id, proc.id)).returning();
                if (specificId === proc.id) {
                  return { kind: 'superseded' as const, op: supersededExpired! };
                }
                continue;
              }
            }

            if (specificId === null || specificId === proc.id) {
              const [reclaimed] = await tx.update(catalogSyncOperations).set({
                status: 'PROCESSING',
                attempts: proc.attempts + 1,
                leaseToken: Bun.randomUUIDv7(),
                leaseUntil: new Date(now.getTime() + LEASE_MS),
                updatedAt: now,
              }).where(eq(catalogSyncOperations.id, proc.id)).returning();
              return reclaimed ? { kind: 'claimed' as const, op: reclaimed } : null;
            }
          }

          // Slot PROCESSING do destino está livre; reivindica a operação QUEUED elegível
          const queuedCondition = specificId
            ? and(destCond, eq(catalogSyncOperations.id, specificId), eq(catalogSyncOperations.status, 'QUEUED'))
            : and(destCond, eq(catalogSyncOperations.status, 'QUEUED'));

          const [candidate] = await tx.select().from(catalogSyncOperations)
            .where(queuedCondition)
            .orderBy(asc(catalogSyncOperations.createdAt), asc(catalogSyncOperations.id))
            .limit(1)
            .for('update', { skipLocked: true });

          if (!candidate) return null;

          // Se operação QUEUED de atualização/saldo já está atrás de revisão mais nova do mesmo domínio, supera imediatamente sem HTTP!
          if (candidate.operationType === 'UPDATE_CATALOG' || candidate.operationType === 'SYNC_STOCK') {
            const [newerSameType] = await tx.select({ id: catalogSyncOperations.id }).from(catalogSyncOperations).where(and(
              destCond,
              eq(catalogSyncOperations.operationType, candidate.operationType),
              inArray(catalogSyncOperations.status, ['QUEUED', 'APPLIED']),
              sql`${catalogSyncOperations.productRevision} > ${candidate.productRevision}`,
            )).limit(1);

            if (this.isOperationSuperseded(candidate.operationType, candidate.productRevision, product?.revision, lockedCfg, Boolean(newerSameType))) {
              const [superseded] = await tx.update(catalogSyncOperations).set({
                status: 'SUPERSEDED',
                safeAction: 'NONE',
                errorCode: 'SUPERSEDED_BY_NEWER_REVISION',
                errorMessage: `Operação da revisão ${candidate.productRevision} superada pela revisão atual ${product?.revision ?? lockedCfg?.lastPublishedProductRevision}.`,
                finishedAt: now,
                updatedAt: now,
              }).where(eq(catalogSyncOperations.id, candidate.id)).returning();

              await this.syncConfigOutcomeInTx(tx, superseded!, {
                status: 'SUPERSEDED',
                safeAction: 'NONE',
                errorCode: superseded!.errorCode,
                errorMessage: superseded!.errorMessage,
              }, lockedCfg ?? null);
              return { kind: 'superseded' as const, op: superseded! };
            }
          }

          const [nextClaimed] = await tx.update(catalogSyncOperations).set({
            status: 'PROCESSING',
            attempts: candidate.attempts + 1,
            leaseToken: Bun.randomUUIDv7(),
            leaseUntil: new Date(now.getTime() + LEASE_MS),
            updatedAt: now,
          }).where(eq(catalogSyncOperations.id, candidate.id)).returning();

          return nextClaimed ? { kind: 'claimed' as const, op: nextClaimed } : null;
        });

        if (attempt) return attempt;
      } catch (error) {
        // Índice único parcial (workspace, product, destination) WHERE status='PROCESSING' bloqueou corrida sem config prévia
        if (sqlState(error) === '23505') continue;
        throw error;
      }
    }

    return null;
  }

  /**
   * Determina se uma operação UPDATE_CATALOG ou SYNC_STOCK está superada por uma revisão mais recente
   * do MESMO domínio (sem deixar um ajuste de estoque descartar uma edição de catálogo pendente, ou vice-versa).
   */
  private isOperationSuperseded(
    opType: 'UPDATE_CATALOG' | 'SYNC_STOCK',
    opRevision: number,
    productRevision: number | undefined,
    cfg: typeof catalogDestinationConfigs.$inferSelect | null | undefined,
    hasNewerSameTypeOp: boolean,
  ): boolean {
    if (hasNewerSameTypeOp) return true;
    const pendingDomainRev = opType === 'UPDATE_CATALOG'
      ? cfg?.pendingCatalogRevision ?? null
      : cfg?.pendingStockRevision ?? null;
    if (pendingDomainRev !== null) {
      return pendingDomainRev > opRevision;
    }
    return Boolean(
      (productRevision != null && productRevision > opRevision) ||
      (cfg?.lastPublishedProductRevision != null && cfg.lastPublishedProductRevision > opRevision),
    );
  }

  /**
   * Barreira autoritativa imediatamente antes de qualquer chamada remota de escrita:
   * confirma que o lease ainda pertence a esta operação e revalida revisão/estado atuais no banco.
   */
  private async verifyPreWriteFence(
    op: typeof catalogSyncOperations.$inferSelect,
  ): Promise<
    | {
        readonly ok: true;
        readonly product: typeof products.$inferSelect;
        readonly cfg: typeof catalogDestinationConfigs.$inferSelect | undefined;
      }
    | { readonly ok: false }
  > {
    const [opRow] = await this.db.select({
      status: catalogSyncOperations.status,
      leaseToken: catalogSyncOperations.leaseToken,
      leaseUntil: catalogSyncOperations.leaseUntil,
    }).from(catalogSyncOperations).where(eq(catalogSyncOperations.id, op.id)).limit(1);

    if (
      !opRow ||
      opRow.status !== 'PROCESSING' ||
      !op.leaseToken ||
      opRow.leaseToken !== op.leaseToken ||
      !opRow.leaseUntil ||
      opRow.leaseUntil.getTime() <= Date.now()
    ) {
      // Lease perdido ou expirado: aborta imediatamente sem disparar escrita remota nem sobrescrever estado.
      return { ok: false };
    }

    const [product] = await this.db.select().from(products).where(and(
      eq(products.workspaceId, op.workspaceId),
      eq(products.id, op.productId),
    ));
    if (!product || product.status === 'ARCHIVED') {
      await this.finalizeOperation(op, {
        status: 'FAILED',
        safeAction: 'NONE',
        errorCode: 'PRODUCT_ARCHIVED',
        errorMessage: 'Produto arquivado ou inexistente; saída cancelada antes do envio remoto.',
      });
      return { ok: false };
    }

    if (op.operationType === 'SYNC_STOCK' && product.status !== 'ACTIVE') {
      await this.finalizeOperation(op, {
        status: 'FAILED',
        safeAction: 'NONE',
        errorCode: 'PRODUCT_NOT_ACTIVE_FOR_SYNC',
        errorMessage: 'Produto não está ativo; publicação de saldo cancelada antes do envio remoto.',
      });
      return { ok: false };
    }

    const scope = this.scopeOfOperation(op);
    const [cfg] = await this.db.select().from(catalogDestinationConfigs)
      .where(this.destinationCfgCondition(scope));

    if (op.operationType === 'UPDATE_CATALOG' || op.operationType === 'SYNC_STOCK') {
      const [newerSameType] = await this.db.select({ id: catalogSyncOperations.id }).from(catalogSyncOperations).where(and(
        this.destinationOpCondition(scope),
        eq(catalogSyncOperations.operationType, op.operationType),
        inArray(catalogSyncOperations.status, ['QUEUED', 'APPLIED']),
        sql`${catalogSyncOperations.productRevision} > ${op.productRevision}`,
      )).limit(1);

      if (this.isOperationSuperseded(op.operationType, op.productRevision, product.revision, cfg, Boolean(newerSameType))) {
        await this.finalizeOperation(op, {
          status: 'SUPERSEDED',
          safeAction: 'NONE',
          errorCode: 'SUPERSEDED_BY_NEWER_REVISION',
          errorMessage: `Operação da revisão ${op.productRevision} superada pela revisão atual ${product.revision} antes do envio remoto.`,
        });
        return { ok: false };
      }
    }

    return { ok: true, product, cfg };
  }

  private async syncConfigOutcomeInTx(
    tx: Transaction,
    op: typeof catalogSyncOperations.$inferSelect,
    patch: {
      readonly status: CatalogSyncStatus;
      readonly safeAction: CatalogSyncSafeAction;
      readonly externalItemId?: string | null;
      readonly externalVariantId?: string;
      readonly externalStatus?: ExternalCatalogItemStatus | null;
      readonly mappingId?: string | null;
      readonly remoteRevision?: string | null;
      readonly productRevisionApplied?: number | null;
      readonly echoCorrelationId?: string | null;
      readonly echoStock?: number | null;
      readonly errorCode?: string | null;
      readonly errorMessage?: string | null;
    },
    prelockedCfg?: typeof catalogDestinationConfigs.$inferSelect | null,
  ) {
    let cfg = prelockedCfg;
    if (cfg === undefined) {
      const [found] = await tx.select().from(catalogDestinationConfigs)
        .where(this.destinationCfgCondition(this.scopeOfOperation(op)))
        .for('update');
      cfg = found ?? null;
    }
    if (!cfg) return;

    const effectiveRevision = patch.productRevisionApplied ?? op.productRevision;
    const isBehindLastPublished =
      cfg.lastPublishedProductRevision != null &&
      effectiveRevision < cfg.lastPublishedProductRevision;

    const clearPendingCatalog =
      patch.status === 'APPLIED' &&
      (op.operationType === 'PUBLISH_NEW' || op.operationType === 'UPDATE_CATALOG') &&
      cfg.pendingCatalogRevision != null &&
      effectiveRevision >= cfg.pendingCatalogRevision;

    const clearPendingStock =
      patch.status === 'APPLIED' &&
      (op.operationType === 'PUBLISH_NEW' || op.operationType === 'SYNC_STOCK') &&
      cfg.pendingStockRevision != null &&
      effectiveRevision >= cfg.pendingStockRevision;

    // Guarda monotônica: operação de revisão anterior nunca rebaixa lastPublishedProductRevision nem o status recente,
    // mas ainda limpa pendingCatalogRevision/pendingStockRevision e atualiza remoteRevision quando seu domínio aplicou.
    if (isBehindLastPublished) {
      if (patch.status === 'APPLIED' && (clearPendingCatalog || clearPendingStock || patch.remoteRevision !== undefined)) {
        const now = new Date();
        await tx.update(catalogDestinationConfigs).set({
          ...(patch.remoteRevision !== undefined ? { lastKnownRemoteRevision: patch.remoteRevision } : {}),
          ...(clearPendingCatalog ? { pendingCatalogRevision: null } : {}),
          ...(clearPendingStock ? { pendingStockRevision: null } : {}),
          ...(patch.echoCorrelationId !== undefined ? { lastEchoCorrelationId: patch.echoCorrelationId, lastEchoAt: now } : {}),
          updatedAt: now,
        }).where(eq(catalogDestinationConfigs.id, cfg.id));
      }
      return;
    }

    const now = new Date();
    const nextPublishedRev = patch.productRevisionApplied != null
      ? Math.max(cfg.lastPublishedProductRevision ?? 0, patch.productRevisionApplied)
      : undefined;
    await tx.update(catalogDestinationConfigs).set({
      ...(patch.externalItemId !== undefined ? { externalItemId: patch.externalItemId } : {}),
      ...(patch.externalVariantId !== undefined ? { externalVariantId: patch.externalVariantId } : {}),
      ...(patch.externalStatus !== undefined ? { externalStatus: patch.externalStatus } : {}),
      ...(patch.mappingId !== undefined ? { mappingId: patch.mappingId } : {}),
      ...(patch.remoteRevision !== undefined ? { lastKnownRemoteRevision: patch.remoteRevision } : {}),
      ...(nextPublishedRev !== undefined ? { lastPublishedProductRevision: nextPublishedRev, lastSyncedAt: now } : {}),
      ...(clearPendingCatalog ? { pendingCatalogRevision: null } : {}),
      ...(clearPendingStock ? { pendingStockRevision: null } : {}),
      ...(patch.echoCorrelationId !== undefined ? { lastEchoCorrelationId: patch.echoCorrelationId, lastEchoAt: now } : {}),
      ...(patch.echoStock !== undefined ? { lastEchoStock: patch.echoStock } : {}),
      lastOperationId: op.id,
      lastOperationStatus: patch.status,
      lastSafeAction: patch.safeAction,
      lastErrorCode: patch.errorCode ?? null,
      lastErrorMessage: truncateMessage(patch.errorMessage),
      updatedAt: now,
    }).where(eq(catalogDestinationConfigs.id, cfg.id));
  }

  private async finalizeOperation(
    op: typeof catalogSyncOperations.$inferSelect,
    result: {
      readonly status: CatalogSyncStatus;
      readonly safeAction: CatalogSyncSafeAction;
      readonly externalItemId?: string | null;
      readonly externalVariantId?: string;
      readonly externalStatus?: ExternalCatalogItemStatus | null;
      readonly mappingId?: string | null;
      readonly remoteRevision?: string | null;
      readonly productRevisionApplied?: number | null;
      readonly echoCorrelationId?: string | null;
      readonly echoStock?: number | null;
      readonly reconciledRemoteStock?: number | null;
      readonly wroteRemoteState?: boolean;
      readonly errorCode?: string | null;
      readonly errorMessage?: string | null;
      readonly resultSnapshot?: JsonValue | null;
      readonly syncMapping?: {
        readonly productId: string;
        readonly connectionId: string;
        readonly externalItemId: string;
        readonly externalVariantId: string;
        readonly externalSku: string | null;
        readonly syncEnabled: 'Y' | 'N';
        readonly lastSyncQuantity?: number;
        readonly lastSyncError?: string | null;
      };
      readonly alsoUpdateTargetOp?: {
        readonly targetOpId: string;
        readonly status: CatalogSyncStatus;
        readonly safeAction: CatalogSyncSafeAction;
        readonly externalItemId?: string | null;
        readonly errorCode?: string | null;
        readonly errorMessage?: string | null;
        readonly resultSnapshot?: JsonValue | null;
      };
    },
  ) {
    await inTransaction(this.db, async (tx) => {
      const now = new Date();
      let mappingId = result.mappingId;
      const scope = this.scopeOfOperation(op);
      const destCond = this.destinationOpCondition(scope);

      // Ordem canônica estrita: connections/erp_destinations -> products -> spoke_mappings -> catalog_destination_configs -> catalog_sync_operations
      let conn: typeof connections.$inferSelect | undefined;
      let erp: typeof erpDestinations.$inferSelect | undefined;
      if (op.destinationKind === 'CONNECTION') {
        [conn] = await tx.select().from(connections).where(and(
          eq(connections.workspaceId, op.workspaceId),
          eq(connections.id, op.connectionId!),
        )).for('share');
      } else {
        [erp] = await tx.select().from(erpDestinations).where(and(
          eq(erpDestinations.workspaceId, op.workspaceId),
          eq(erpDestinations.id, op.erpDestinationId!),
        )).for('share');
      }

      const [currentProduct] = await tx.select().from(products).where(and(
        eq(products.workspaceId, op.workspaceId),
        eq(products.id, op.productId),
      )).for('share');

      let existingMap: typeof spokeMappings.$inferSelect | undefined;
      if (result.syncMapping) {
        const sm = result.syncMapping;
        [existingMap] = await tx.select().from(spokeMappings).where(and(
          eq(spokeMappings.workspaceId, op.workspaceId),
          eq(spokeMappings.connectionId, sm.connectionId),
          eq(spokeMappings.externalItemId, sm.externalItemId),
          eq(spokeMappings.externalVariantId, sm.externalVariantId),
        )).for('update');
      }

      const [lockedCfg] = await tx.select().from(catalogDestinationConfigs)
        .where(this.destinationCfgCondition(scope))
        .for('update');

      // CAS atômico pelo leaseToken antes de qualquer gravação em spoke_mappings / configs
      const [updatedOp] = await tx.update(catalogSyncOperations).set({
        status: result.status,
        safeAction: result.safeAction,
        ...(result.externalItemId !== undefined ? { externalItemId: result.externalItemId } : {}),
        ...(result.externalVariantId !== undefined ? { externalVariantId: result.externalVariantId } : {}),
        ...(result.resultSnapshot !== undefined ? { resultSnapshot: result.resultSnapshot } : {}),
        errorCode: result.errorCode ?? null,
        errorMessage: truncateMessage(result.errorMessage),
        leaseToken: null,
        leaseUntil: null,
        finishedAt: now,
        updatedAt: now,
      }).where(and(
        eq(catalogSyncOperations.id, op.id),
        eq(catalogSyncOperations.leaseToken, op.leaseToken!),
      )).returning();

      if (!updatedOp) {
        // Lease perdido: jamais altera spoke_mappings/config! Se o worker atrasado chegou a escrever no destino remoto,
        // enfileira convergência durável da revisão atual para recuperar automaticamente o destino.
        if (result.wroteRemoteState && currentProduct && currentProduct.status !== 'ARCHIVED' && lockedCfg?.externalItemId) {
          const currentAvailable = Math.max(0, currentProduct.currentStock - currentProduct.reservedStock - currentProduct.safetyStock);
          const connReady = Boolean(conn && conn.platform === 'MERCADO_LIVRE' && conn.state === 'ACTIVE' && conn.credentialState === 'CONNECTED');
          const erpReady = Boolean(erp && erp.state === 'ACTIVE');

          if (op.operationType === 'SYNC_STOCK' && op.destinationKind === 'CONNECTION' && connReady && lockedCfg.autoSyncStock === 'Y' && currentProduct.status === 'ACTIVE') {
            await tx.insert(catalogSyncOperations).values({
              workspaceId: op.workspaceId,
              idempotencyKey: `converge-lease:${op.id}:stk:r${currentProduct.revision}`.slice(0, 150),
              productId: currentProduct.id,
              destinationKind: 'CONNECTION',
              connectionId: conn!.id,
              erpDestinationId: null,
              connectionGeneration: conn!.generation,
              operationType: 'SYNC_STOCK',
              productRevision: currentProduct.revision,
              status: 'QUEUED',
              safeAction: 'NONE',
              payload: toJson({
                externalItemId: lockedCfg.externalItemId,
                externalVariantId: lockedCfg.externalVariantId,
                availableStock: currentAvailable,
              }),
              externalItemId: lockedCfg.externalItemId,
              externalVariantId: lockedCfg.externalVariantId,
              correlationId: `oh-conv-stk-${Bun.randomUUIDv7()}`,
              actorUserId: op.actorUserId,
            }).onConflictDoNothing();
          } else if (op.operationType === 'UPDATE_CATALOG' && lockedCfg.autoSyncCatalog === 'Y' && ((op.destinationKind === 'CONNECTION' && connReady) || (op.destinationKind === 'ERP' && erpReady))) {
            const effective = resolveEffectiveFields(currentProduct, lockedCfg.channelOverrides);
            await tx.insert(catalogSyncOperations).values({
              workspaceId: op.workspaceId,
              idempotencyKey: `converge-lease:${op.id}:cat:r${currentProduct.revision}`.slice(0, 150),
              productId: currentProduct.id,
              destinationKind: op.destinationKind,
              connectionId: op.destinationKind === 'CONNECTION' ? conn!.id : null,
              erpDestinationId: op.destinationKind === 'ERP' ? erp!.id : null,
              connectionGeneration: op.destinationKind === 'CONNECTION' ? conn!.generation : null,
              operationType: 'UPDATE_CATALOG',
              productRevision: currentProduct.revision,
              status: 'QUEUED',
              safeAction: 'NONE',
              payload: toJson({
                externalItemId: lockedCfg.externalItemId,
                externalVariantId: lockedCfg.externalVariantId,
                ...effective,
              }),
              externalItemId: lockedCfg.externalItemId,
              externalVariantId: lockedCfg.externalVariantId,
              correlationId: `oh-conv-cat-${Bun.randomUUIDv7()}`,
              actorUserId: op.actorUserId,
            }).onConflictDoNothing();
          }
        }
        return;
      }

      const appliedRev = result.productRevisionApplied ?? op.productRevision;
      const isMonotonicCurrent =
        lockedCfg == null ||
        lockedCfg.lastPublishedProductRevision == null ||
        appliedRev >= lockedCfg.lastPublishedProductRevision;

      if (result.syncMapping) {
        const sm = result.syncMapping;
        if (existingMap) {
          if (existingMap.productId !== sm.productId) {
            throw new HubError(409, 'MAPPING_ALREADY_USED_BY_OTHER_PRODUCT', 'Este anúncio externo já está vinculado a outro produto neste negócio.');
          }
          mappingId = existingMap.id;
          await tx.update(spokeMappings).set({
            externalSku: sm.externalSku ?? existingMap.externalSku,
            ...(isMonotonicCurrent && sm.lastSyncQuantity !== undefined ? { lastSyncQuantity: sm.lastSyncQuantity, lastSyncedAt: now } : {}),
            ...(isMonotonicCurrent && sm.lastSyncError !== undefined ? { lastSyncError: sm.lastSyncError } : {}),
            updatedAt: now,
          }).where(eq(spokeMappings.id, existingMap.id));
        } else {
          const [createdMap] = await tx.insert(spokeMappings).values({
            workspaceId: op.workspaceId,
            connectionId: sm.connectionId,
            productId: sm.productId,
            marketplace: 'MERCADO_LIVRE',
            externalItemId: sm.externalItemId,
            externalVariantId: sm.externalVariantId,
            externalSku: sm.externalSku,
            syncEnabled: sm.syncEnabled,
            provenanceSource: 'HUB_MANUAL',
            ...(sm.lastSyncQuantity !== undefined ? { lastSyncQuantity: sm.lastSyncQuantity, lastSyncedAt: now } : {}),
          }).returning({ id: spokeMappings.id });
          mappingId = createdMap!.id;
        }
      }

      if (result.alsoUpdateTargetOp) {
        const t = result.alsoUpdateTargetOp;
        await tx.update(catalogSyncOperations).set({
          status: t.status,
          safeAction: t.safeAction,
          ...(t.externalItemId !== undefined ? { externalItemId: t.externalItemId } : {}),
          ...(t.resultSnapshot !== undefined ? { resultSnapshot: t.resultSnapshot } : {}),
          errorCode: t.errorCode ?? null,
          errorMessage: truncateMessage(t.errorMessage),
          finishedAt: now,
          updatedAt: now,
        }).where(and(
          eq(catalogSyncOperations.workspaceId, op.workspaceId),
          eq(catalogSyncOperations.id, t.targetOpId),
        ));
      }

      await this.syncConfigOutcomeInTx(tx, updatedOp, {
        status: result.status,
        safeAction: result.safeAction,
        externalItemId: result.externalItemId,
        externalVariantId: result.externalVariantId,
        externalStatus: result.externalStatus,
        mappingId,
        remoteRevision: result.remoteRevision,
        productRevisionApplied: result.productRevisionApplied,
        echoCorrelationId: result.echoCorrelationId,
        echoStock: result.echoStock,
        errorCode: result.errorCode,
        errorMessage: result.errorMessage,
      }, lockedCfg ?? null);

      // Convergência pós-identidade/pós-aplicação: alterações de catálogo ou saldo ocorridas durante
      // PUBLISH_NEW, LINK_EXISTING ou RECONCILE_UNCERTAIN geram saída durável automática sem repetir POST /items!
      const resolvedExternalItemId = result.externalItemId ?? lockedCfg?.externalItemId ?? null;
      const resolvedExternalVariantId = result.externalVariantId ?? lockedCfg?.externalVariantId ?? '';
      if (
        result.status === 'APPLIED' &&
        resolvedExternalItemId &&
        lockedCfg &&
        currentProduct &&
        currentProduct.status !== 'ARCHIVED'
      ) {
        const connReady = Boolean(conn && conn.platform === 'MERCADO_LIVRE' && conn.state === 'ACTIVE' && conn.credentialState === 'CONNECTED');
        const erpReady = Boolean(erp && erp.state === 'ACTIVE');
        const destReady = op.destinationKind === 'CONNECTION' ? connReady : erpReady;

        if (destReady) {
          const currentAvailable = Math.max(0, currentProduct.currentStock - currentProduct.reservedStock - currentProduct.safetyStock);
          const pendingCatRev = lockedCfg.pendingCatalogRevision;
          const pendingStkRev = lockedCfg.pendingStockRevision;

          const needsCatalogCatchUp =
            lockedCfg.autoSyncCatalog === 'Y' &&
            pendingCatRev !== null &&
            pendingCatRev > appliedRev &&
            op.operationType !== 'SYNC_STOCK';

          const needsStockCatchUp =
            op.destinationKind === 'CONNECTION' &&
            lockedCfg.autoSyncStock === 'Y' &&
            currentProduct.status === 'ACTIVE' &&
            (
              (pendingStkRev !== null && pendingStkRev > appliedRev) ||
              (op.operationType === 'PUBLISH_NEW' && result.echoStock !== undefined && result.echoStock !== null && result.echoStock !== currentAvailable) ||
              (op.operationType === 'RECONCILE_UNCERTAIN' && result.reconciledRemoteStock !== undefined && result.reconciledRemoteStock !== null && result.reconciledRemoteStock !== currentAvailable)
            );

          if (needsCatalogCatchUp) {
            const [alreadyQueuedCat] = await tx.select({ id: catalogSyncOperations.id }).from(catalogSyncOperations).where(and(
              destCond,
              eq(catalogSyncOperations.operationType, 'UPDATE_CATALOG'),
              eq(catalogSyncOperations.status, 'QUEUED'),
              eq(catalogSyncOperations.productRevision, currentProduct.revision),
            )).limit(1);
            if (!alreadyQueuedCat) {
              const effective = resolveEffectiveFields(currentProduct, lockedCfg.channelOverrides);
              await tx.insert(catalogSyncOperations).values({
                workspaceId: op.workspaceId,
                idempotencyKey: `catchup-cat:${op.id}:r${currentProduct.revision}`.slice(0, 150),
                productId: currentProduct.id,
                destinationKind: op.destinationKind,
                connectionId: op.destinationKind === 'CONNECTION' ? conn!.id : null,
                erpDestinationId: op.destinationKind === 'ERP' ? erp!.id : null,
                connectionGeneration: op.destinationKind === 'CONNECTION' ? conn!.generation : null,
                operationType: 'UPDATE_CATALOG',
                productRevision: currentProduct.revision,
                status: 'QUEUED',
                safeAction: 'NONE',
                payload: toJson({
                  externalItemId: resolvedExternalItemId,
                  externalVariantId: resolvedExternalVariantId,
                  ...effective,
                }),
                externalItemId: resolvedExternalItemId,
                externalVariantId: resolvedExternalVariantId,
                correlationId: `oh-catchup-cat-${Bun.randomUUIDv7()}`,
                actorUserId: op.actorUserId,
              }).onConflictDoNothing();
            }
          }

          if (needsStockCatchUp) {
            const [alreadyQueuedStk] = await tx.select({ id: catalogSyncOperations.id }).from(catalogSyncOperations).where(and(
              destCond,
              eq(catalogSyncOperations.operationType, 'SYNC_STOCK'),
              eq(catalogSyncOperations.status, 'QUEUED'),
              eq(catalogSyncOperations.productRevision, currentProduct.revision),
            )).limit(1);
            if (!alreadyQueuedStk) {
              await tx.insert(catalogSyncOperations).values({
                workspaceId: op.workspaceId,
                idempotencyKey: `catchup-stk:${op.id}:r${currentProduct.revision}`.slice(0, 150),
                productId: currentProduct.id,
                destinationKind: 'CONNECTION',
                connectionId: conn!.id,
                erpDestinationId: null,
                connectionGeneration: conn!.generation,
                operationType: 'SYNC_STOCK',
                productRevision: currentProduct.revision,
                status: 'QUEUED',
                safeAction: 'NONE',
                payload: toJson({
                  externalItemId: resolvedExternalItemId,
                  externalVariantId: resolvedExternalVariantId,
                  availableStock: currentAvailable,
                }),
                externalItemId: resolvedExternalItemId,
                externalVariantId: resolvedExternalVariantId,
                correlationId: `oh-catchup-stk-${Bun.randomUUIDv7()}`,
                actorUserId: op.actorUserId,
              }).onConflictDoNothing();
            }
          }
        }
      }
    });
  }

  private async executeClaimedOperation(op: typeof catalogSyncOperations.$inferSelect): Promise<void> {
    const context: WorkspaceContext = { workspaceId: op.workspaceId };
    const payload = (op.payload && typeof op.payload === 'object' && !Array.isArray(op.payload) ? op.payload : {}) as OperationPayload;

    try {
      await this.runtime.managedMockErp?.ensureHydrated(op.workspaceId);

      // 1) Verificação autoritativa pré-HTTP (ownership, estado da conexão/ERP, geração OAuth, revisão monotônica)
      const [product] = await this.db.select().from(products).where(and(
        eq(products.workspaceId, op.workspaceId),
        eq(products.id, op.productId),
      ));
      if (!product || (product.status === 'ARCHIVED' && op.operationType !== 'RECONCILE_UNCERTAIN')) {
        await this.finalizeOperation(op, {
          status: 'FAILED',
          safeAction: 'NONE',
          errorCode: 'PRODUCT_ARCHIVED',
          errorMessage: 'Produto arquivado ou inexistente; saída cancelada com segurança.',
        });
        return;
      }

      const cfgCond = op.destinationKind === 'CONNECTION'
        ? and(
            eq(catalogDestinationConfigs.workspaceId, op.workspaceId),
            eq(catalogDestinationConfigs.productId, op.productId),
            eq(catalogDestinationConfigs.connectionId, op.connectionId!),
          )
        : and(
            eq(catalogDestinationConfigs.workspaceId, op.workspaceId),
            eq(catalogDestinationConfigs.productId, op.productId),
            eq(catalogDestinationConfigs.erpDestinationId, op.erpDestinationId!),
          );
      const [cfg] = await this.db.select().from(catalogDestinationConfigs).where(cfgCond);

      // Guarda monotônica pré-HTTP: nunca envia revisão antiga sobre nova do mesmo domínio!
      if (op.operationType === 'UPDATE_CATALOG' || op.operationType === 'SYNC_STOCK') {
        const [newerSameType] = await this.db.select({ id: catalogSyncOperations.id }).from(catalogSyncOperations).where(and(
          this.destinationOpCondition(this.scopeOfOperation(op)),
          eq(catalogSyncOperations.operationType, op.operationType),
          inArray(catalogSyncOperations.status, ['QUEUED', 'APPLIED']),
          sql`${catalogSyncOperations.productRevision} > ${op.productRevision}`,
        )).limit(1);

        if (this.isOperationSuperseded(op.operationType, op.productRevision, product.revision, cfg, Boolean(newerSameType))) {
          await this.finalizeOperation(op, {
            status: 'SUPERSEDED',
            safeAction: 'NONE',
            errorCode: 'SUPERSEDED_BY_NEWER_REVISION',
            errorMessage: `Operação da revisão ${op.productRevision} superada pela revisão atual ${product.revision}.`,
          });
          return;
        }
      }

      let conn: typeof connections.$inferSelect | undefined;
      let erp: typeof erpDestinations.$inferSelect | undefined;

      if (op.destinationKind === 'CONNECTION') {
        [conn] = await this.db.select().from(connections).where(and(
          eq(connections.workspaceId, op.workspaceId),
          eq(connections.id, op.connectionId!),
        ));
        if (!conn || conn.state !== 'ACTIVE' || conn.credentialState !== 'CONNECTED') {
          await this.finalizeOperation(op, {
            status: 'FAILED',
            safeAction: conn?.credentialState === 'REAUTH_REQUIRED' ? 'REAUTH' : 'NONE',
            errorCode: 'DESTINATION_DISABLED_OR_REAUTHED',
            errorMessage: 'A conexão foi desativada ou exige nova autorização; nenhuma chamada remota foi enviada.',
          });
          return;
        }
        if (op.connectionGeneration !== null && conn.generation !== op.connectionGeneration) {
          await this.finalizeOperation(op, {
            status: 'FAILED',
            safeAction: 'REAUTH',
            errorCode: 'CONNECTION_AUTHORIZATION_CHANGED',
            errorMessage: 'A geração de autorização da conexão mudou desde o enfileiramento; confirme novamente após revisar a conexão.',
          });
          return;
        }
        if (conn.platform !== 'MERCADO_LIVRE') {
          await this.finalizeOperation(op, {
            status: 'UNSUPPORTED',
            safeAction: 'NONE',
            errorCode: 'CHANNEL_PUBLISH_NOT_SUPPORTED',
            errorMessage: `Publicação remota ainda não implementada para ${conn.platform}.`,
          });
          return;
        }
      } else {
        [erp] = await this.db.select().from(erpDestinations).where(and(
          eq(erpDestinations.workspaceId, op.workspaceId),
          eq(erpDestinations.id, op.erpDestinationId!),
        ));
        if (!erp || erp.state !== 'ACTIVE') {
          await this.finalizeOperation(op, {
            status: 'FAILED',
            safeAction: 'NONE',
            errorCode: 'DESTINATION_DISABLED',
            errorMessage: 'O destino Mock ERP foi desativado; nenhuma escrita foi enviada.',
          });
          return;
        }
      }

      // 2) Execução remota por tipo de operação (estritamente FORA de transação SQL)
      if (op.operationType === 'RECONCILE_UNCERTAIN') {
        await this.executeReconcileUncertain(context, op, product, conn, erp, cfg, payload);
        return;
      }

      if (op.operationType === 'LINK_EXISTING') {
        await this.executeLinkExisting(context, op, product, conn, erp, cfg, payload);
        return;
      }

      if (op.operationType === 'PUBLISH_NEW') {
        await this.executePublishNew(context, op, product, conn, erp, cfg);
        return;
      }

      if (op.operationType === 'UPDATE_CATALOG') {
        await this.executeUpdateCatalog(context, op, product, conn, erp, cfg, payload);
        return;
      }

      if (op.operationType === 'SYNC_STOCK') {
        await this.executeSyncStock(context, op, product, conn!, cfg, payload);
        return;
      }
    } catch (error) {
      const classified = classifyRemoteFailure(error, op.operationType === 'PUBLISH_NEW');
      await this.finalizeOperation(op, {
        status: classified.status,
        safeAction: classified.safeAction,
        errorCode: classified.code,
        errorMessage: classified.message,
        resultSnapshot: classified.diagnostics,
      });
    }
  }

  private async executeReconcileUncertain(
    context: WorkspaceContext,
    op: typeof catalogSyncOperations.$inferSelect,
    product: typeof products.$inferSelect,
    conn: typeof connections.$inferSelect | undefined,
    erp: typeof erpDestinations.$inferSelect | undefined,
    cfg: typeof catalogDestinationConfigs.$inferSelect | undefined,
    payload: OperationPayload,
  ) {
    const targetOpId = payload.targetOperationId;
    if (op.destinationKind === 'CONNECTION' && conn) {
      let found: ExternalCatalogItem | undefined;
      if (conn.transportMode === 'LOCAL_FIXTURE') {
        found = findLocalFixtureCatalogItemsBySku(conn.id, product.sku)[0];
      } else {
        const store = this.runtime.connectionRuntime?.service.store;
        if (!store) throw new HubError(503, 'MELI_NOT_CONFIGURED', 'Custódia oficial do Mercado Livre indisponível.');
        const matches = await store.use(context, conn.id, client => client.findCatalogItemsBySku(product.sku));
        found = matches[0];
      }

      if (found) {
        await this.finalizeOperation(op, {
          status: 'APPLIED',
          safeAction: 'NONE',
          externalItemId: found.externalItemId,
          externalVariantId: found.externalVariantId,
          externalStatus: found.externalStatus,
          remoteRevision: found.remoteRevision,
          productRevisionApplied: op.productRevision,
          reconciledRemoteStock: found.declaredStock,
          echoCorrelationId: op.correlationId,
          resultSnapshot: toJson({
            reconciledExisting: true,
            externalItemId: found.externalItemId,
            externalVariantId: found.externalVariantId,
            externalStatus: found.externalStatus,
            message: `Anúncio ${found.externalItemId} encontrado na origem e vinculado sem duplicação.`,
          }),
          syncMapping: {
            productId: product.id,
            connectionId: conn.id,
            externalItemId: found.externalItemId,
            externalVariantId: found.externalVariantId,
            externalSku: found.externalSku ?? product.sku,
            syncEnabled: cfg?.autoSyncStock === 'Y' && product.status === 'ACTIVE' ? 'Y' : 'N',
          },
          ...(targetOpId ? {
            alsoUpdateTargetOp: {
              targetOpId,
              status: 'APPLIED',
              safeAction: 'NONE',
              externalItemId: found.externalItemId,
              errorCode: null,
              errorMessage: null,
              resultSnapshot: toJson({ reconciledByOperationId: op.id, externalItemId: found.externalItemId }),
            },
          } : {}),
        });
        return;
      }

      // Confirmado ausente na origem -> libera retry seguro!
      await this.finalizeOperation(op, {
        status: 'FAILED',
        safeAction: 'RETRY',
        errorCode: 'RECONCILED_NOT_CREATED',
        errorMessage: 'Verificação na origem confirmou que o anúncio não foi criado; agora é seguro tentar publicar novamente.',
        resultSnapshot: toJson({ reconciledExisting: false, skuChecked: product.sku }),
        ...(targetOpId ? {
          alsoUpdateTargetOp: {
            targetOpId,
            status: 'FAILED',
            safeAction: 'RETRY',
            errorCode: 'RECONCILED_NOT_CREATED',
            errorMessage: 'Confirmado ausente na origem após reconciliação; retentativa segura liberada.',
            resultSnapshot: toJson({ reconciledByOperationId: op.id, reconciledExisting: false }),
          },
        } : {}),
      });
      return;
    }

    if (op.destinationKind === 'ERP' && erp) {
      const pool = this.runtime.managedMockErp;
      if (!pool) throw new HubError(503, 'ERP_POOL_UNAVAILABLE', 'Gerenciador de Mock ERP indisponível.');
      const existing = await pool.getErpCatalogItemBySku(context, erp.id, product.sku);
      if (existing) {
        await this.finalizeOperation(op, {
          status: 'APPLIED',
          safeAction: 'NONE',
          externalItemId: existing.id,
          externalVariantId: '',
          externalStatus: existing.status === 'ACTIVE' ? 'ACTIVE' : 'INACTIVE',
          remoteRevision: existing.remoteRevision,
          productRevisionApplied: op.productRevision,
          echoCorrelationId: op.correlationId,
          resultSnapshot: toJson({ reconciledExisting: true, externalItemId: existing.id, sku: existing.sku }),
          ...(targetOpId ? {
            alsoUpdateTargetOp: {
              targetOpId,
              status: 'APPLIED',
              safeAction: 'NONE',
              externalItemId: existing.id,
              errorCode: null,
              errorMessage: null,
              resultSnapshot: toJson({ reconciledByOperationId: op.id, externalItemId: existing.id }),
            },
          } : {}),
        });
        return;
      }

      await this.finalizeOperation(op, {
        status: 'FAILED',
        safeAction: 'RETRY',
        errorCode: 'RECONCILED_NOT_CREATED',
        errorMessage: 'Item confirmado ausente no Mock ERP após reconciliação; retentativa segura liberada.',
        resultSnapshot: toJson({ reconciledExisting: false, skuChecked: product.sku }),
        ...(targetOpId ? {
          alsoUpdateTargetOp: {
            targetOpId,
            status: 'FAILED',
            safeAction: 'RETRY',
            errorCode: 'RECONCILED_NOT_CREATED',
            errorMessage: 'Item confirmado ausente no Mock ERP; retentativa segura liberada.',
            resultSnapshot: toJson({ reconciledByOperationId: op.id, reconciledExisting: false }),
          },
        } : {}),
      });
    }
  }

  private async executeLinkExisting(
    context: WorkspaceContext,
    op: typeof catalogSyncOperations.$inferSelect,
    product: typeof products.$inferSelect,
    conn: typeof connections.$inferSelect | undefined,
    erp: typeof erpDestinations.$inferSelect | undefined,
    cfg: typeof catalogDestinationConfigs.$inferSelect | undefined,
    payload: OperationPayload,
  ) {
    if (op.destinationKind === 'CONNECTION' && conn) {
      const extItemId = (payload.externalItemId ?? op.externalItemId ?? '').trim();
      const extVarId = (payload.externalVariantId ?? op.externalVariantId ?? '').trim();
      if (!extItemId) {
        await this.finalizeOperation(op, {
          status: 'REQUIRES_DATA',
          safeAction: 'FIX_DATA',
          errorCode: 'EXTERNAL_ITEM_ID_REQUIRED',
          errorMessage: 'Informe o identificador do anúncio existente para vincular.',
          resultSnapshot: toJson({ missingFields: ['externalItemId'] }),
        });
        return;
      }

      let remoteItem: ExternalCatalogItem | null = null;
      if (conn.transportMode === 'LOCAL_FIXTURE') {
        remoteItem = getLocalFixtureCatalogItem(conn.id, extItemId, extVarId);
      } else {
        const store = this.runtime.connectionRuntime?.service.store;
        if (!store) throw new HubError(503, 'MELI_NOT_CONFIGURED', 'Custódia oficial do Mercado Livre indisponível.');
        const batch = await store.use(context, conn.id, client => client.getCatalogItemsByIds([extItemId]));
        remoteItem = batch.items.find(i => i.externalItemId === extItemId && i.externalVariantId === extVarId)
          ?? (extVarId === '' ? batch.items.find(i => i.externalItemId === extItemId) ?? null : null);
      }

      if (!remoteItem) {
        await this.finalizeOperation(op, {
          status: 'FAILED',
          safeAction: 'FIX_DATA',
          errorCode: 'REMOTE_ITEM_NOT_FOUND',
          errorMessage: `Anúncio ${extItemId} não encontrado na conta conectada ou não pertence a este vendedor.`,
        });
        return;
      }

      await this.finalizeOperation(op, {
        status: 'APPLIED',
        safeAction: 'NONE',
        externalItemId: remoteItem.externalItemId,
        externalVariantId: remoteItem.externalVariantId,
        externalStatus: remoteItem.externalStatus,
        remoteRevision: remoteItem.remoteRevision,
        productRevisionApplied: product.revision,
        resultSnapshot: toJson({
          linkedExisting: true,
          externalItemId: remoteItem.externalItemId,
          externalVariantId: remoteItem.externalVariantId,
          externalStatus: remoteItem.externalStatus,
          remoteTitle: remoteItem.title,
        }),
        syncMapping: {
          productId: product.id,
          connectionId: conn.id,
          externalItemId: remoteItem.externalItemId,
          externalVariantId: remoteItem.externalVariantId,
          externalSku: remoteItem.externalSku ?? product.sku,
          syncEnabled: cfg?.autoSyncStock === 'Y' && product.status === 'ACTIVE' ? 'Y' : 'N',
        },
      });
      return;
    }

    if (op.destinationKind === 'ERP' && erp) {
      const pool = this.runtime.managedMockErp;
      if (!pool) throw new HubError(503, 'ERP_POOL_UNAVAILABLE', 'Gerenciador de Mock ERP indisponível.');
      const existing = await pool.getErpCatalogItemBySku(context, erp.id, product.sku);
      if (!existing) {
        await this.finalizeOperation(op, {
          status: 'FAILED',
          safeAction: 'FIX_DATA',
          errorCode: 'ERP_CATALOG_ITEM_NOT_FOUND',
          errorMessage: `SKU ${product.sku} não existe no cadastro do Mock ERP; escolha "Publicar novo" para enviá-lo.`,
        });
        return;
      }

      await this.finalizeOperation(op, {
        status: 'APPLIED',
        safeAction: 'NONE',
        externalItemId: existing.id,
        externalVariantId: '',
        externalStatus: existing.status === 'ACTIVE' ? 'ACTIVE' : 'INACTIVE',
        remoteRevision: existing.remoteRevision,
        productRevisionApplied: product.revision,
        resultSnapshot: toJson({
          linkedExisting: true,
          externalItemId: existing.id,
          sku: existing.sku,
          remoteTitle: existing.title,
        }),
      });
    }
  }

  private async executePublishNew(
    context: WorkspaceContext,
    op: typeof catalogSyncOperations.$inferSelect,
    initialProduct: typeof products.$inferSelect,
    conn: typeof connections.$inferSelect | undefined,
    erp: typeof erpDestinations.$inferSelect | undefined,
    initialCfg: typeof catalogDestinationConfigs.$inferSelect | undefined,
  ) {
    // Revalida lease e snapshot mais recente do produto/config imediatamente antes de enviar a criação remota
    const fence = await this.verifyPreWriteFence(op);
    if (!fence.ok) return;
    const product = fence.product ?? initialProduct;
    const cfg = fence.cfg ?? initialCfg;

    const effective = resolveEffectiveFields(product, cfg?.channelOverrides);
    const meta = cfg?.channelMetadata ?? {};
    const availableStock = Math.max(0, product.currentStock - product.reservedStock - product.safetyStock);
    const publishRevision = Math.max(op.productRevision, product.revision);

    if (op.destinationKind === 'ERP' && erp) {
      if (effective.effectivePriceCents <= 0) {
        await this.finalizeOperation(op, {
          status: 'REQUIRES_DATA',
          safeAction: 'FIX_DATA',
          errorCode: 'MISSING_REQUIRED_CHANNEL_DATA',
          errorMessage: 'Informe um preço positivo (base ou override do destino) antes de publicar no Mock ERP.',
          resultSnapshot: toJson({
            missingFields: ['basePriceCents'],
            instructions: ['Defina um preço maior que R$ 0,00 para publicar no cadastro do Mock ERP.'],
          }),
        });
        return;
      }

      const pool = this.runtime.managedMockErp;
      if (!pool) throw new HubError(503, 'ERP_POOL_UNAVAILABLE', 'Gerenciador de Mock ERP indisponível.');

      // Descoberta prévia de identidade no ERP (vincula/atualiza sem duplicar)
      const existing = await pool.getErpCatalogItemBySku(context, erp.id, product.sku);
      if (existing) {
        await this.finalizeOperation(op, {
          status: 'APPLIED',
          safeAction: 'NONE',
          externalItemId: existing.id,
          externalVariantId: '',
          externalStatus: existing.status === 'ACTIVE' ? 'ACTIVE' : 'INACTIVE',
          remoteRevision: existing.remoteRevision,
          productRevisionApplied: op.productRevision,
          echoCorrelationId: op.correlationId,
          resultSnapshot: toJson({
            linkedExistingInsteadOfCreating: true,
            externalItemId: existing.id,
            sku: existing.sku,
            preservedOverrides: effective.preservedOverrides,
            message: `Cadastro ${existing.id} já existia no Mock ERP para o SKU ${product.sku} e foi vinculado sem recriação.`,
          }),
        });
        return;
      }

      const result = await pool.publishErpCatalogItem(context, erp.id, {
        sku: product.sku,
        idempotencyKey: op.idempotencyKey,
        hubRevision: publishRevision,
        title: effective.effectiveTitle,
        basePriceCents: effective.effectivePriceCents,
        description: effective.effectiveDescription,
        imageUrl: effective.effectiveImageUrl,
        variantGroup: product.variantGroup,
        variantLabel: product.variantLabel,
        status: product.status === 'ACTIVE' ? 'ACTIVE' : 'INACTIVE',
        availableStockMirror: availableStock,
      });

      if (result.outcome === 'STALE_REVISION') {
        await this.finalizeOperation(op, {
          status: 'SUPERSEDED',
          safeAction: 'NONE',
          errorCode: 'SUPERSEDED_BY_NEWER_REVISION',
          errorMessage: 'Uma revisão mais recente já foi aplicada no Mock ERP.',
        });
        return;
      }
      if (result.outcome === 'CONFLICT') {
        await this.finalizeOperation(op, {
          status: 'CONFLICT',
          safeAction: 'RESOLVE_CONFLICT',
          errorCode: 'REMOTE_CONFLICT_DETECTED',
          errorMessage: 'Cadastro no Mock ERP diverge da última revisão conhecida.',
          resultSnapshot: toJson({ currentRemoteRevision: result.currentRemoteRevision, currentItem: result.currentItem }),
        });
        return;
      }

      await this.finalizeOperation(op, {
        status: 'APPLIED',
        safeAction: 'NONE',
        externalItemId: result.item.id,
        externalVariantId: '',
        externalStatus: result.item.status === 'ACTIVE' ? 'ACTIVE' : 'INACTIVE',
        remoteRevision: result.remoteRevision,
        productRevisionApplied: publishRevision,
        echoCorrelationId: op.correlationId,
        wroteRemoteState: true,
        resultSnapshot: toJson({
          created: result.created,
          externalItemId: result.item.id,
          sku: result.item.sku,
          appliedFields: ['title', 'basePriceCents', 'description', 'imageUrl', 'status'],
          preservedOverrides: effective.preservedOverrides,
        }),
      });
      return;
    }

    // Destino CONNECTION (Mercado Livre: LOCAL_FIXTURE ou OFFICIAL_TEST_USER)
    if (!conn) return;

    // 1) Verifica se já existe vínculo local em spoke_mappings ou anúncio remoto com o mesmo SKU (jamais recria!)
    const [existingLocalMap] = await this.db.select().from(spokeMappings).where(and(
      eq(spokeMappings.workspaceId, op.workspaceId),
      eq(spokeMappings.productId, product.id),
      eq(spokeMappings.connectionId, conn.id),
    )).limit(1);

    let existingRemote: ExternalCatalogItem | undefined;
    if (existingLocalMap) {
      if (conn.transportMode === 'LOCAL_FIXTURE') {
        existingRemote = getLocalFixtureCatalogItem(conn.id, existingLocalMap.externalItemId, existingLocalMap.externalVariantId) ?? undefined;
      } else {
        const store = this.runtime.connectionRuntime?.service.store;
        if (store) {
          const batch = await store.use(context, conn.id, client => client.getCatalogItemsByIds([existingLocalMap.externalItemId]));
          existingRemote = batch.items.find(i => i.externalItemId === existingLocalMap.externalItemId && i.externalVariantId === existingLocalMap.externalVariantId) ?? batch.items[0];
        }
      }
      if (!existingRemote) {
        await this.finalizeOperation(op, {
          status: 'APPLIED',
          safeAction: 'NONE',
          externalItemId: existingLocalMap.externalItemId,
          externalVariantId: existingLocalMap.externalVariantId,
          mappingId: existingLocalMap.id,
          productRevisionApplied: op.productRevision,
          resultSnapshot: toJson({
            linkedExistingInsteadOfCreating: true,
            externalItemId: existingLocalMap.externalItemId,
            externalVariantId: existingLocalMap.externalVariantId,
            message: `Vínculo local existente (${existingLocalMap.externalItemId}) reaproveitado sem criar novo anúncio.`,
          }),
        });
        return;
      }
    }

    if (!existingRemote) {
      if (conn.transportMode === 'LOCAL_FIXTURE') {
        existingRemote = findLocalFixtureCatalogItemsBySku(conn.id, product.sku)[0];
      } else {
        const store = this.runtime.connectionRuntime?.service.store;
        if (!store) throw new HubError(503, 'MELI_NOT_CONFIGURED', 'Custódia oficial do Mercado Livre indisponível.');
        const matches = await store.use(context, conn.id, client => client.findCatalogItemsBySku(product.sku));
        existingRemote = matches[0];
      }
    }

    if (existingRemote) {
      await this.finalizeOperation(op, {
        status: 'APPLIED',
        safeAction: 'NONE',
        externalItemId: existingRemote.externalItemId,
        externalVariantId: existingRemote.externalVariantId,
        externalStatus: existingRemote.externalStatus,
        remoteRevision: existingRemote.remoteRevision,
        productRevisionApplied: op.productRevision,
        reconciledRemoteStock: existingRemote.declaredStock,
        echoCorrelationId: op.correlationId,
        resultSnapshot: toJson({
          linkedExistingInsteadOfCreating: true,
          externalItemId: existingRemote.externalItemId,
          externalVariantId: existingRemote.externalVariantId,
          externalStatus: existingRemote.externalStatus,
          message: `Anúncio existente (${existingRemote.externalItemId}) encontrado pelo SKU ${product.sku} e vinculado sem recriação.`,
        }),
        syncMapping: {
          productId: product.id,
          connectionId: conn.id,
          externalItemId: existingRemote.externalItemId,
          externalVariantId: existingRemote.externalVariantId,
          externalSku: existingRemote.externalSku ?? product.sku,
          syncEnabled: cfg?.autoSyncStock === 'Y' && product.status === 'ACTIVE' ? 'Y' : 'N',
        },
      });
      return;
    }

    // 2) Validação rigorosa de campos obrigatórios da categoria (NUNCA inventar atributos ou dados!)
    const missingFields: string[] = [];
    const instructions: string[] = [];
    const pictureUrls = meta.pictureUrls?.length
      ? [...meta.pictureUrls]
      : effective.effectiveImageUrl
        ? [effective.effectiveImageUrl]
        : [];
    const categoryId = meta.categoryId?.trim() ?? '';

    if (effective.effectivePriceCents <= 0) {
      missingFields.push('basePriceCents');
      instructions.push('Defina um preço maior que R$ 0,00 (no produto ou no override do canal).');
    }
    if (availableStock < 1) {
      missingFields.push('availableStock');
      instructions.push('O Mercado Livre exige ao menos 1 unidade disponível para criar um anúncio novo. Registre saldo físico no Hub (ou reduza a margem de segurança) antes de publicar.');
    }
    if (!categoryId || !/^MLB[0-9]+$/.test(categoryId)) {
      missingFields.push('categoryId');
      instructions.push('Selecione uma categoria MLB válida usando a sugestão de categoria do Mercado Livre.');
    }
    if (conn.transportMode === 'OFFICIAL_TEST_USER' && !isSafeMeliTestListingTitle(effective.effectiveTitle)) {
      missingFields.push('title_safe_test_marker');
      instructions.push('Em contas de teste oficiais do Mercado Livre, informe no título (ou no override de título do canal) entre 12 e 60 caracteres contendo "Item de Teste - Não Ofertar".');
    }

    let categoryInfo: MeliCategoryInspection | null = null;
    if (categoryId && /^MLB[0-9]+$/.test(categoryId)) {
      if (conn.transportMode === 'LOCAL_FIXTURE') {
        categoryInfo = inspectLocalFixtureCategory(categoryId);
      } else {
        const store = this.runtime.connectionRuntime?.service.store!;
        categoryInfo = await store.use(context, conn.id, client => client.inspectCategory(categoryId));
      }
      if (!categoryInfo.listingAllowed) {
        missingFields.push('categoryId_not_leaf');
        instructions.push(`A categoria ${categoryId} não permite publicação direta; escolha uma categoria folha.`);
      }
      if (effective.effectiveTitle.length > categoryInfo.maxTitleLength) {
        missingFields.push('title_max_length');
        instructions.push(`O título excede o limite de ${categoryInfo.maxTitleLength} caracteres da categoria (use um override de título para este canal).`);
      }
      const priceBrl = Number((effective.effectivePriceCents / 100).toFixed(2));
      if (categoryInfo.minimumPrice !== null && priceBrl < categoryInfo.minimumPrice) {
        missingFields.push('basePriceCents_minimum');
        instructions.push(`Preço (R$ ${priceBrl.toFixed(2)}) abaixo do mínimo exigido pela categoria (R$ ${categoryInfo.minimumPrice.toFixed(2)}).`);
      }
      if (categoryInfo.maxPicturesPerItem > 0 && pictureUrls.length === 0) {
        missingFields.push('imageUrl');
        instructions.push('Informe ao menos uma URL HTTPS de imagem pública do produto.');
      }
      const providedAttrIds = new Set((meta.attributes ?? []).filter(a => a.value_name || a.value_id).map(a => a.id));
      for (const reqAttr of categoryInfo.requiredAttributes) {
        if (!providedAttrIds.has(reqAttr.id)) {
          missingFields.push(`attribute:${reqAttr.id}`);
          instructions.push(`Preencha o atributo obrigatório da categoria: ${reqAttr.name} (${reqAttr.id}).`);
        }
      }
    }

    if (missingFields.length > 0) {
      await this.finalizeOperation(op, {
        status: 'REQUIRES_DATA',
        safeAction: 'FIX_DATA',
        errorCode: 'MISSING_REQUIRED_CHANNEL_DATA',
        errorMessage: instructions[0] ?? 'Complete os campos obrigatórios do canal antes de publicar.',
        resultSnapshot: toJson({ missingFields, instructions, categoryId: categoryId || null }),
      });
      return;
    }

    const publishQty = availableStock;

    // 3) Publicação efetiva (single-shot POST; timeout/rede vira UNCERTAIN!)
    if (conn.transportMode === 'LOCAL_FIXTURE') {
      const published = publishLocalFixtureCatalogItem(conn.id, {
        sku: product.sku,
        title: effective.effectiveTitle,
        description: effective.effectiveDescription,
        imageUrl: pictureUrls[0] ?? null,
        priceCents: effective.effectivePriceCents,
        availableQuantity: publishQty,
        categoryId,
        attributes: meta.attributes,
      });

      await this.finalizeOperation(op, {
        status: 'APPLIED',
        safeAction: 'NONE',
        externalItemId: published.item.externalItemId,
        externalVariantId: '',
        externalStatus: published.item.externalStatus,
        remoteRevision: published.item.remoteRevision,
        productRevisionApplied: publishRevision,
        echoCorrelationId: op.correlationId,
        echoStock: publishQty,
        wroteRemoteState: true,
        resultSnapshot: toJson({
          created: true,
          mode: 'LOCAL_FIXTURE',
          externalItemId: published.item.externalItemId,
          categoryId: published.categoryId,
          publishedQuantity: publishQty,
          preservedOverrides: effective.preservedOverrides,
        }),
        syncMapping: {
          productId: product.id,
          connectionId: conn.id,
          externalItemId: published.item.externalItemId,
          externalVariantId: '',
          externalSku: product.sku,
          syncEnabled: cfg?.autoSyncStock === 'Y' && product.status === 'ACTIVE' ? 'Y' : 'N',
          lastSyncQuantity: publishQty,
        },
      });
      return;
    }

    // OFFICIAL_TEST_USER via custódia OAuth do servidor
    const store = this.runtime.connectionRuntime?.service.store;
    if (!store) throw new HubError(503, 'MELI_NOT_CONFIGURED', 'Custódia oficial do Mercado Livre indisponível.');

    const publishInput = {
      title: effective.effectiveTitle,
      categoryId,
      price: Number((effective.effectivePriceCents / 100).toFixed(2)),
      availableQuantity: publishQty,
      listingTypeId: meta.listingTypeId ?? 'gold_special',
      condition: meta.condition ?? 'new',
      pictureUrls,
      attributes: meta.attributes,
      titleMode: meta.titleMode ?? 'auto',
      ...(meta.shippingMode ? { shippingMode: meta.shippingMode } : {}),
      expectedSku: product.sku,
      checkExistingBeforePublish: false,
      validateBeforePost: false,
    };

    // Pré-validação oficial sem criar anúncio (POST /items/validate)
    const validation = await store.use(context, conn.id, client => client.validateTestItem(publishInput));
    if (!validation.canProceedToPublish) {
      await this.finalizeOperation(op, {
        status: 'REQUIRES_DATA',
        safeAction: 'FIX_DATA',
        errorCode: 'MELI_VALIDATION_BLOCKED',
        errorMessage: validation.blockingCauses[0]?.message ?? 'Validação oficial do Mercado Livre recusou o anúncio; ajuste os campos obrigatórios.',
        resultSnapshot: toJson({
          validationOutcome: validation.outcome,
          blockingCauses: validation.blockingCauses,
          warnings: validation.warnings,
          modelUsed: validation.modelUsed,
        }),
      });
      return;
    }

    // Revalida barreira de lease/estoque imediatamente antes do POST /items oficial
    const postFence = await this.verifyPreWriteFence(op);
    if (!postFence.ok) return;
    const latestAvail = Math.max(0, postFence.product.currentStock - postFence.product.reservedStock - postFence.product.safetyStock);
    if (latestAvail < 1) {
      await this.finalizeOperation(op, {
        status: 'REQUIRES_DATA',
        safeAction: 'FIX_DATA',
        errorCode: 'MISSING_REQUIRED_CHANNEL_DATA',
        errorMessage: 'O disponível no Hub caiu para 0 antes da publicação; ajuste o saldo antes de criar o anúncio.',
        resultSnapshot: toJson({ missingFields: ['availableStock'] }),
      });
      return;
    }
    const finalPostRev = Math.max(publishRevision, postFence.product.revision);
    const finalPublishInput = latestAvail !== publishQty
      ? { ...publishInput, availableQuantity: latestAvail }
      : publishInput;

    // POST /items único (sem retry cego!)
    const published = await store.use(context, conn.id, client => client.publishTestItem(finalPublishInput));

    // Descrição complementar em texto plano, se informada
    const publishWarnings: string[] = [];
    if (effective.effectiveDescription) {
      try {
        await store.use(context, conn.id, client =>
          client.updateListingFields(published.id, { description: effective.effectiveDescription }),
        );
      } catch {
        publishWarnings.push('DESCRIPTION_WRITE_FAILED_AFTER_PUBLISH');
      }
    }

    let remoteRevision = computeCatalogItemRevision({
      externalItemId: published.id,
      externalVariantId: '',
      externalSku: product.sku,
      title: effective.effectiveTitle,
      description: null,
      imageUrl: pictureUrls[0] ?? null,
      variantGroup: null,
      variantLabel: null,
      priceCents: Math.round(published.price * 100),
      currency: published.currencyId,
      externalStatus: published.status === 'active' ? 'ACTIVE' : published.status === 'paused' ? 'PAUSED' : published.status === 'under_review' ? 'UNDER_REVIEW' : 'UNKNOWN',
      declaredStock: published.availableQuantity,
      stockSemantics: 'DECLARED_AVAILABLE',
    });

    // Re-lê o item recém-criado para registrar a revisão remota real (ex.: URL de imagem normalizada pelo CDN do Mercado Livre),
    // evitando falso CONFLICT na primeira atualização de catálogo posterior.
    try {
      const refreshed = await store.use(context, conn.id, client => client.getCatalogItemsByIds([published.id]));
      const match = refreshed.items.find(i => i.externalItemId === published.id && i.externalVariantId === '');
      if (match) remoteRevision = match.remoteRevision;
    } catch {
      // Mantém a revisão calculada se a releitura imediata falhar temporariamente.
    }

    await this.finalizeOperation(op, {
      status: 'APPLIED',
      safeAction: 'NONE',
      externalItemId: published.id,
      externalVariantId: '',
      externalStatus: published.status === 'active' ? 'ACTIVE' : published.status === 'paused' ? 'PAUSED' : published.status === 'under_review' ? 'UNDER_REVIEW' : 'UNKNOWN',
      remoteRevision,
      productRevisionApplied: finalPostRev,
      echoCorrelationId: op.correlationId,
      echoStock: published.availableQuantity,
      wroteRemoteState: true,
      resultSnapshot: toJson({
        created: true,
        mode: 'OFFICIAL_TEST_USER',
        externalItemId: published.id,
        modelUsed: published.modelUsed,
        permalink: published.permalink,
        categoryId: published.categoryId,
        publishedQuantity: published.availableQuantity,
        preservedOverrides: effective.preservedOverrides,
        warnings: [...publishWarnings, ...validation.warnings.map(w => w.code)],
      }),
      syncMapping: {
        productId: product.id,
        connectionId: conn.id,
        externalItemId: published.id,
        externalVariantId: '',
        externalSku: product.sku,
        syncEnabled: cfg?.autoSyncStock === 'Y' && product.status === 'ACTIVE' ? 'Y' : 'N',
        lastSyncQuantity: published.availableQuantity,
      },
    });
  }

  private async executeUpdateCatalog(
    context: WorkspaceContext,
    op: typeof catalogSyncOperations.$inferSelect,
    initialProduct: typeof products.$inferSelect,
    conn: typeof connections.$inferSelect | undefined,
    erp: typeof erpDestinations.$inferSelect | undefined,
    initialCfg: typeof catalogDestinationConfigs.$inferSelect | undefined,
    payload: OperationPayload,
  ) {
    // Barreira autoritativa imediatamente antes da escrita remota (lease + revisão monotônica)
    const fence = await this.verifyPreWriteFence(op);
    if (!fence.ok) return;
    const product = fence.product ?? initialProduct;
    const cfg = fence.cfg ?? initialCfg;

    const effective = resolveEffectiveFields(product, cfg?.channelOverrides);
    const forceOverwrite = payload.forceOverwriteConflict === true;
    const expectedRemoteRevision = cfg?.lastKnownRemoteRevision ?? null;

    if (op.destinationKind === 'ERP' && erp) {
      const pool = this.runtime.managedMockErp;
      if (!pool) throw new HubError(503, 'ERP_POOL_UNAVAILABLE', 'Gerenciador de Mock ERP indisponível.');

      const result = await pool.publishErpCatalogItem(context, erp.id, {
        sku: product.sku,
        idempotencyKey: op.idempotencyKey,
        hubRevision: op.productRevision,
        expectedRemoteRevision,
        forceOverwrite,
        title: effective.effectiveTitle,
        basePriceCents: effective.effectivePriceCents,
        description: effective.effectiveDescription,
        imageUrl: effective.effectiveImageUrl,
        variantGroup: product.variantGroup,
        variantLabel: product.variantLabel,
        status: product.status === 'ACTIVE' ? 'ACTIVE' : 'INACTIVE',
      });

      if (result.outcome === 'STALE_REVISION') {
        await this.finalizeOperation(op, {
          status: 'SUPERSEDED',
          safeAction: 'NONE',
          errorCode: 'SUPERSEDED_BY_NEWER_REVISION',
          errorMessage: 'Uma revisão mais recente já foi aplicada no Mock ERP.',
        });
        return;
      }
      if (result.outcome === 'CONFLICT') {
        await this.finalizeOperation(op, {
          status: 'CONFLICT',
          safeAction: 'RESOLVE_CONFLICT',
          errorCode: 'REMOTE_CONFLICT_DETECTED',
          errorMessage: 'O item foi alterado diretamente no Mock ERP desde a última sincronização; confirme antes de sobrescrever.',
          resultSnapshot: toJson({
            lastKnownRemoteRevision: expectedRemoteRevision,
            currentRemoteRevision: result.currentRemoteRevision,
            remoteTitle: result.currentItem?.title ?? null,
            remotePriceCents: result.currentItem?.basePriceCents ?? null,
            hubTitle: effective.effectiveTitle,
            hubPriceCents: effective.effectivePriceCents,
          }),
        });
        return;
      }

      await this.finalizeOperation(op, {
        status: 'APPLIED',
        safeAction: 'NONE',
        externalItemId: result.item.id,
        externalVariantId: '',
        externalStatus: result.item.status === 'ACTIVE' ? 'ACTIVE' : 'INACTIVE',
        remoteRevision: result.remoteRevision,
        productRevisionApplied: op.productRevision,
        echoCorrelationId: op.correlationId,
        wroteRemoteState: true,
        resultSnapshot: toJson({
          externalItemId: result.item.id,
          appliedFields: ['title', 'basePriceCents', 'description', 'imageUrl', 'status'],
          preservedOverrides: effective.preservedOverrides,
          idempotent: result.idempotent,
        }),
      });
      return;
    }

    // Destino CONNECTION (Mercado Livre)
    if (!conn) return;
    const extItemId = (cfg?.externalItemId ?? payload.externalItemId ?? op.externalItemId ?? '').trim();
    const extVarId = (cfg?.externalVariantId ?? payload.externalVariantId ?? op.externalVariantId ?? '').trim();
    if (!extItemId) {
      await this.finalizeOperation(op, {
        status: 'REQUIRES_DATA',
        safeAction: 'FIX_DATA',
        errorCode: 'DESTINATION_NOT_LINKED',
        errorMessage: 'Este produto ainda não está vinculado ou publicado nesta loja.',
      });
      return;
    }

    const updateInput = {
      externalVariantId: extVarId,
      title: effective.effectiveTitle,
      priceCents: effective.effectivePriceCents,
      description: effective.effectiveDescription,
      imageUrl: effective.effectiveImageUrl,
      expectedRemoteRevision,
      forceOverwrite,
    };

    const result = conn.transportMode === 'LOCAL_FIXTURE'
      ? updateLocalFixtureCatalogItem(conn.id, extItemId, updateInput)
      : await (async () => {
          const store = this.runtime.connectionRuntime?.service.store;
          if (!store) throw new HubError(503, 'MELI_NOT_CONFIGURED', 'Custódia oficial do Mercado Livre indisponível.');
          return store.use(context, conn.id, client => client.updateListingFields(extItemId, updateInput));
        })();

    if (result.outcome === 'CONFLICT') {
      await this.finalizeOperation(op, {
        status: 'CONFLICT',
        safeAction: 'RESOLVE_CONFLICT',
        errorCode: 'REMOTE_CONFLICT_DETECTED',
        errorMessage: 'O anúncio foi modificado externamente no Mercado Livre desde a última sincronização; a fonte externa não foi sobrescrita automaticamente.',
        resultSnapshot: toJson({
          externalItemId: result.itemId,
          lastKnownRemoteRevision: expectedRemoteRevision,
          currentRemoteRevision: result.currentRemoteRevision,
          remoteTitle: result.currentItem.title,
          remotePriceCents: result.currentItem.priceCents,
          remoteStatus: result.currentItem.externalStatus,
          hubTitle: effective.effectiveTitle,
          hubPriceCents: effective.effectivePriceCents,
        }),
      });
      return;
    }

    await this.finalizeOperation(op, {
      status: 'APPLIED',
      safeAction: 'NONE',
      externalItemId: result.itemId,
      externalVariantId: result.externalVariantId,
      externalStatus: result.externalStatus,
      remoteRevision: result.remoteRevision,
      productRevisionApplied: op.productRevision,
      echoCorrelationId: op.correlationId,
      wroteRemoteState: true,
      resultSnapshot: toJson({
        externalItemId: result.itemId,
        appliedFields: result.appliedFields,
        preservedOverrides: effective.preservedOverrides,
        warnings: result.warnings,
      }),
    });
  }

  private async executeSyncStock(
    context: WorkspaceContext,
    op: typeof catalogSyncOperations.$inferSelect,
    initialProduct: typeof products.$inferSelect,
    conn: typeof connections.$inferSelect,
    initialCfg: typeof catalogDestinationConfigs.$inferSelect | undefined,
    payload: OperationPayload,
  ) {
    // Barreira autoritativa imediatamente antes do envio remoto de saldo (lease + revisão monotônica)
    const fence = await this.verifyPreWriteFence(op);
    if (!fence.ok) return;
    const product = fence.product ?? initialProduct;
    const cfg = fence.cfg ?? initialCfg;

    const extItemId = (cfg?.externalItemId ?? payload.externalItemId ?? op.externalItemId ?? '').trim();
    const extVarId = (cfg?.externalVariantId ?? payload.externalVariantId ?? op.externalVariantId ?? '').trim();
    if (!extItemId) {
      await this.finalizeOperation(op, {
        status: 'REQUIRES_DATA',
        safeAction: 'FIX_DATA',
        errorCode: 'DESTINATION_NOT_LINKED',
        errorMessage: 'Vincule ou publique o anúncio antes de sincronizar o estoque disponível.',
      });
      return;
    }

    // Sempre envia o disponível mais recente calculado pelo Hub (físico - reservado - segurança), nunca saldo obsoleto!
    const availableStock = Math.max(0, product.currentStock - product.reservedStock - product.safetyStock);

    let updatedRemoteRevision: string | null = cfg?.lastKnownRemoteRevision ?? null;
    if (conn.transportMode === 'LOCAL_FIXTURE') {
      const updatedItem = updateLocalFixtureStock(conn.id, extItemId, extVarId, availableStock);
      if (updatedItem) updatedRemoteRevision = updatedItem.remoteRevision;
    } else {
      const store = this.runtime.connectionRuntime?.service.store;
      if (!store) throw new HubError(503, 'MELI_NOT_CONFIGURED', 'Custódia oficial do Mercado Livre indisponível.');
      await store.use(context, conn.id, client => client.updateStock(extItemId, extVarId, availableStock));
      // Re-lê revisão atualizada para que a própria escrita de estoque não gere falso conflito na próxima edição de catálogo!
      try {
        const refreshed = await store.use(context, conn.id, client => client.getCatalogItemsByIds([extItemId]));
        const match = refreshed.items.find(i => i.externalItemId === extItemId && i.externalVariantId === extVarId);
        if (match) updatedRemoteRevision = match.remoteRevision;
      } catch {
        // Não falha o sync de estoque já aplicado se a releitura de revisão falhar temporariamente.
      }
    }

    // Zero gravação em inventory_ledger (sem ERP_SYNC / sem loop!)
    await this.finalizeOperation(op, {
      status: 'APPLIED',
      safeAction: 'NONE',
      externalItemId: extItemId,
      externalVariantId: extVarId,
      remoteRevision: updatedRemoteRevision,
      productRevisionApplied: op.productRevision,
      echoCorrelationId: op.correlationId,
      echoStock: availableStock,
      wroteRemoteState: true,
      resultSnapshot: toJson({
        externalItemId: extItemId,
        externalVariantId: extVarId,
        syncedAvailableStock: availableStock,
        echoCorrelationId: op.correlationId,
      }),
      syncMapping: {
        productId: product.id,
        connectionId: conn.id,
        externalItemId: extItemId,
        externalVariantId: extVarId,
        externalSku: product.sku,
        syncEnabled: 'Y',
        lastSyncQuantity: availableStock,
        lastSyncError: null,
      },
    });
  }
}
