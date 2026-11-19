import type {
  CatalogImportConflictCode,
  CatalogImportItemOutcome,
  CatalogImportJobMode,
  CatalogImportJobStatus,
  CatalogImportPlanAction,
  ExternalCatalogItem,
  ExternalCatalogSourceKind,
  ExternalCatalogStockSemantics,
} from '@omnihub/canonical-ir';
import {
  catalogImportJobItems,
  catalogImportJobs,
  connections,
  erpDestinations,
  inventoryLedger,
  products,
  spokeMappings,
  workspaceCatalogSettings,
  workspaces,
  type Database,
} from '@omnihub/database';
import {
  AdapterError,
  computeCatalogItemRevision,
  getLocalFixtureCatalogItemsByIds,
  listLocalFixtureCatalogPage,
} from '@omnihub/marketplace-adapters';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import type { PipelineRuntime } from '../config/runtime';
import { HubError } from '../errors';
import { assertWorkspaceNotReconciling, type WorkspaceContext } from './context';
import type { MockErpCatalogEntry } from './managed-mock-erp.service';
import { inTransaction, sqlState, type Transaction } from './transaction';

const CONTROL_OR_SPACE = /[\u0000-\u001f\u007f\s]/;
const RUNNING_JOB_STALE_MS = 60_000;
const DEFAULT_ALL_MAX_ITEMS = 500;
const MAX_ALL_ITEMS_LIMIT = 1_000;
const MAX_ALL_PAGES = 100;

export type CatalogStatusFilter = 'ALL' | 'ACTIVE' | 'PAUSED' | 'CLOSED';

export interface MutableExternalCatalogItem {
  externalItemId: string;
  externalVariantId: string;
  externalSku: string | null;
  title: string;
  description: string | null;
  imageUrl: string | null;
  variantGroup: string | null;
  variantLabel: string | null;
  priceCents: number;
  currency: string;
  externalStatus: ExternalCatalogItem['externalStatus'];
  declaredStock: number;
  stockSemantics: ExternalCatalogStockSemantics;
  remoteRevision: string;
  missingFields: string[];
  warnings: string[];
}

export interface CatalogImportSourceView {
  kind: ExternalCatalogSourceKind;
  id: string;
  name: string;
  platform?: string;
  transportMode?: string;
  providerKind?: 'OPERATOR_EXTERNAL' | 'MANAGED_MOCK_TEMPLATE';
  state: 'ACTIVE' | 'DISABLED';
  supported: boolean;
  unsupportedCode: string | null;
  unsupportedReason: string | null;
  isPrimaryReference: boolean;
  stockSemantics: ExternalCatalogStockSemantics;
  stockSemanticsNotice: string;
}

export interface CatalogMatchedProductView {
  id: string;
  sku: string;
  title: string;
  status: 'DRAFT' | 'ACTIVE' | 'ARCHIVED';
  basePriceCents: number;
  currentStock: number;
  reservedStock: number;
  revision: number;
}

export interface EvaluatedCatalogItemView {
  item: MutableExternalCatalogItem;
  effectiveSku: string | null;
  plan: CatalogImportPlanAction;
  conflictCode: CatalogImportConflictCode | null;
  conflictMessage: string | null;
  matchedProduct: CatalogMatchedProductView | null;
  existingMappingId: string | null;
  proposedInitialStock: number;
  warnings: string[];
}

export interface BrowseCatalogInput {
  readonly limit?: number;
  readonly offset?: number;
  readonly cursor?: string;
  readonly status?: CatalogStatusFilter;
  readonly q?: string;
  readonly applyInitialStock?: boolean;
}

export interface SelectedCatalogImportItemInput {
  readonly externalItemId: string;
  readonly externalVariantId?: string;
  readonly expectedRemoteRevision: string;
  readonly skuOverride?: string | null;
}

export interface PreviewCatalogImportInput {
  readonly sourceKind: ExternalCatalogSourceKind;
  readonly sourceId: string;
  readonly mode: CatalogImportJobMode;
  readonly applyInitialStock?: boolean;
  readonly statusFilter?: CatalogStatusFilter;
  readonly selectedItems?: readonly SelectedCatalogImportItemInput[];
  readonly limit?: number;
  readonly offset?: number;
}

export interface StartCatalogImportJobInput {
  readonly idempotencyKey: string;
  readonly sourceKind: ExternalCatalogSourceKind;
  readonly sourceId: string;
  readonly mode: CatalogImportJobMode;
  readonly applyInitialStock?: boolean;
  readonly statusFilter?: CatalogStatusFilter;
  readonly selectedItems?: readonly SelectedCatalogImportItemInput[];
  readonly maxItems?: number;
  readonly pageSize?: number;
}

export interface CatalogImportJobItemView {
  id: string;
  externalItemId: string;
  externalVariantId: string;
  externalSku: string | null;
  effectiveSku: string | null;
  title: string;
  remoteRevision: string;
  plannedAction: CatalogImportPlanAction;
  outcome: CatalogImportItemOutcome;
  conflictCode: CatalogImportConflictCode | null;
  errorMessage: string | null;
  productId: string | null;
  mappingId: string | null;
  updatedAt: string;
}

export interface CatalogImportJobView {
  id: string;
  idempotencyKey: string;
  sourceKind: ExternalCatalogSourceKind;
  sourceId: string;
  sourceName: string;
  mode: CatalogImportJobMode;
  status: CatalogImportJobStatus;
  applyInitialStock: boolean;
  nextCursor: string | null;
  currentOffset: number;
  pagesProcessed: number;
  totalDiscovered: number;
  eligibleCount: number;
  processedCount: number;
  createdCount: number;
  linkedCount: number;
  updatedCount: number;
  skippedCount: number;
  conflictCount: number;
  failedCount: number;
  resumable: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  items?: CatalogImportJobItemView[];
}

type ResolvedSource =
  | {
      readonly kind: 'CONNECTION';
      readonly id: string;
      readonly name: string;
      readonly connection: typeof connections.$inferSelect;
    }
  | {
      readonly kind: 'ERP';
      readonly id: string;
      readonly name: string;
      readonly destination: typeof erpDestinations.$inferSelect;
    };

interface LocalCatalogSnapshot {
  readonly productsById: ReadonlyMap<string, typeof products.$inferSelect>;
  readonly productsBySku: ReadonlyMap<string, typeof products.$inferSelect>;
  readonly activeTitlesLower: ReadonlySet<string>;
  readonly mappingsByExternalKey: ReadonlyMap<string, typeof spokeMappings.$inferSelect>;
  readonly mappingsByProductId: ReadonlyMap<string, readonly (typeof spokeMappings.$inferSelect)[]>;
}

interface StoredResumeCursor {
  readonly cursor: string | null;
  readonly offset: number;
  readonly pagesProcessed: number;
  readonly paginationDone: boolean;
  readonly statusFilter: CatalogStatusFilter;
  readonly pageSize: number;
  readonly errorMessage: string | null;
}

const CONFLICT_MESSAGES: Readonly<Record<CatalogImportConflictCode, string>> = {
  MISSING_SKU: 'Item externo sem SKU válido. Informe um SKU canônico explícito para importar; o Hub nunca funde itens apenas pelo título.',
  AMBIGUOUS_SKU_MATCH: 'O SKU informado já pertence a um produto vinculado a outro anúncio nesta mesma loja.',
  EXISTING_LOCAL_EDITS_OR_RESERVATIONS: 'Produto já possui edições locais no Hub ou reservas ativas; atualização automática bloqueada para preservar sua edição.',
  ARCHIVED_PRODUCT_CONFLICT: 'Produto correspondente está arquivado no Hub; restaure-o antes de vincular ou atualizar.',
  DUPLICATE_EXTERNAL_SKU_IN_BATCH: 'SKU duplicado no mesmo lote de importação; resolva a colisão sem somar estoques.',
  REMOTE_ITEM_CHANGED: 'O anúncio ou item mudou na origem desde a prévia; atualize a prévia e confirme novamente.',
  INVALID_PRICE: 'Item externo sem preço positivo válido em centavos.',
};

const UPSTREAM_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  UPSTREAM_UNAUTHORIZED: 'Autorização externa recusada ou expirada (401). Reconecte a loja antes de continuar.',
  SOURCE_OWNERSHIP_MISMATCH: 'Divergência de titularidade do vendedor esperado na origem externa (403).',
  UPSTREAM_FORBIDDEN: 'Acesso negado pela origem externa (403).',
  UPSTREAM_RATE_LIMITED: 'Limite de requisições da origem externa atingido (429). Aguarde e retome a importação.',
  UPSTREAM_TIMEOUT: 'Tempo limite excedido ao consultar a origem externa. Você pode retomar a importação do ponto salvo.',
  UPSTREAM_UNAVAILABLE: 'Falha temporária ao consultar o catálogo na origem externa.',
  SOURCE_DISABLED_DURING_IMPORT: 'A origem foi desativada ou desconectada durante a importação.',
  BATCH_LIMIT_REACHED: 'Limite de itens por etapa atingido; clique em Retomar importação para continuar do ponto salvo sem duplicar itens.',
  PARTIAL_ITEM_FAILURES: 'Alguns itens falharam ao consultar ou aplicar na origem; clique em Retomar importação para reprocessar apenas as pendências.',
};

function parseStatusFilter(raw: unknown): CatalogStatusFilter {
  return raw === 'ACTIVE' || raw === 'PAUSED' || raw === 'CLOSED' || raw === 'ALL' ? raw : 'ALL';
}

function parseResumeCursor(raw: string | null): StoredResumeCursor {
  const defaults: StoredResumeCursor = {
    cursor: null,
    offset: 0,
    pagesProcessed: 0,
    paginationDone: false,
    statusFilter: 'ALL',
    pageSize: 20,
    errorMessage: null,
  };
  if (!raw) return defaults;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      cursor: typeof parsed.cursor === 'string' && parsed.cursor ? parsed.cursor : null,
      offset: typeof parsed.offset === 'number' && Number.isInteger(parsed.offset) && parsed.offset >= 0 ? parsed.offset : 0,
      pagesProcessed: typeof parsed.pagesProcessed === 'number' && Number.isInteger(parsed.pagesProcessed) && parsed.pagesProcessed >= 0 ? parsed.pagesProcessed : 0,
      paginationDone: parsed.paginationDone === true,
      statusFilter: parseStatusFilter(parsed.statusFilter),
      pageSize: typeof parsed.pageSize === 'number' && Number.isInteger(parsed.pageSize) && parsed.pageSize >= 1 && parsed.pageSize <= 50 ? parsed.pageSize : 20,
      errorMessage: typeof parsed.errorMessage === 'string' && parsed.errorMessage ? parsed.errorMessage : null,
    };
  } catch {
    return { ...defaults, cursor: raw };
  }
}

function serializeResumeCursor(state: StoredResumeCursor): string {
  return JSON.stringify(state);
}

function toMutableCatalogItem(item: ExternalCatalogItem): MutableExternalCatalogItem {
  return {
    externalItemId: item.externalItemId,
    externalVariantId: item.externalVariantId,
    externalSku: item.externalSku,
    title: item.title,
    description: item.description,
    imageUrl: item.imageUrl,
    variantGroup: item.variantGroup,
    variantLabel: item.variantLabel,
    priceCents: item.priceCents,
    currency: item.currency,
    externalStatus: item.externalStatus,
    declaredStock: item.declaredStock,
    stockSemantics: item.stockSemantics,
    remoteRevision: item.remoteRevision,
    missingFields: [...item.missingFields],
    warnings: [...item.warnings],
  };
}

function externalCompositeKey(externalItemId: string, externalVariantId: string): string {
  return `${externalItemId}::${externalVariantId}`;
}

function normalizeCandidateSku(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 100 || CONTROL_OR_SPACE.test(trimmed)) return null;
  return trimmed;
}

function sanitizeUpstreamError(error: unknown): { readonly status: HubError['status']; readonly code: string; readonly message: string } {
  if (error instanceof HubError) {
    return { status: error.status, code: error.code, message: error.message };
  }
  if (error instanceof AdapterError) {
    if (error.status === 401 || error.code === 'REAUTH_REQUIRED' || error.diagnostics?.logicalEndpoint === '/oauth/token') {
      return { status: 502, code: 'UPSTREAM_UNAUTHORIZED', message: UPSTREAM_ERROR_MESSAGES.UPSTREAM_UNAUTHORIZED! };
    }
    if (error.code === 'ADAPTER_RESOURCE_MISMATCH' || error.status === 403) {
      const code = error.code === 'ADAPTER_RESOURCE_MISMATCH' ? 'SOURCE_OWNERSHIP_MISMATCH' : 'UPSTREAM_FORBIDDEN';
      return { status: 403, code, message: UPSTREAM_ERROR_MESSAGES[code]! };
    }
    if (error.status === 429) {
      return { status: 429, code: 'UPSTREAM_RATE_LIMITED', message: UPSTREAM_ERROR_MESSAGES.UPSTREAM_RATE_LIMITED! };
    }
    if (error.status === 504 || error.code === 'MELI_NETWORK_ERROR') {
      return { status: 504, code: 'UPSTREAM_TIMEOUT', message: UPSTREAM_ERROR_MESSAGES.UPSTREAM_TIMEOUT! };
    }
    return { status: error.status >= 500 ? 503 : 502, code: 'UPSTREAM_UNAVAILABLE', message: UPSTREAM_ERROR_MESSAGES.UPSTREAM_UNAVAILABLE! };
  }
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return { status: 504, code: 'UPSTREAM_TIMEOUT', message: UPSTREAM_ERROR_MESSAGES.UPSTREAM_TIMEOUT! };
  }
  return { status: 503, code: 'UPSTREAM_UNAVAILABLE', message: UPSTREAM_ERROR_MESSAGES.UPSTREAM_UNAVAILABLE! };
}

function normalizeErpCatalogEntry(entry: MockErpCatalogEntry): ExternalCatalogItem {
  const missingFields: string[] = [];
  const warnings: string[] = [];
  if (entry.basePriceCents <= 0) missingFields.push('price');
  if (entry.status !== 'ACTIVE') warnings.push('REMOTE_STATUS_NOT_ACTIVE');
  const base = {
    externalItemId: entry.sku,
    externalVariantId: '',
    externalSku: entry.sku,
    title: entry.title,
    description: entry.description ?? null,
    imageUrl: entry.imageUrl ?? null,
    variantGroup: entry.variantGroup ?? null,
    variantLabel: entry.variantLabel ?? null,
    priceCents: entry.basePriceCents,
    currency: 'BRL',
    externalStatus: entry.status === 'ACTIVE' ? 'ACTIVE' as const : 'INACTIVE' as const,
    declaredStock: Math.max(0, entry.warehouseStock),
    stockSemantics: 'WAREHOUSE_PHYSICAL' as const,
    missingFields,
    warnings,
  };
  return {
    ...base,
    remoteRevision: computeCatalogItemRevision({
      externalItemId: base.externalItemId,
      externalVariantId: base.externalVariantId,
      externalSku: base.externalSku,
      title: base.title,
      description: base.description,
      imageUrl: base.imageUrl,
      variantGroup: base.variantGroup,
      variantLabel: base.variantLabel,
      priceCents: base.priceCents,
      currency: base.currency,
      externalStatus: base.externalStatus,
      declaredStock: base.declaredStock,
      stockSemantics: base.stockSemantics,
    }),
  };
}

function matchesProductCatalogFields(
  product: typeof products.$inferSelect,
  item: ExternalCatalogItem,
): boolean {
  return (
    product.title === item.title &&
    product.basePriceCents === item.priceCents &&
    (product.description ?? null) === (item.description ?? null) &&
    (product.imageUrl ?? null) === (item.imageUrl ?? null) &&
    (product.variantGroup ?? null) === (item.variantGroup ?? null) &&
    (product.variantLabel ?? null) === (item.variantLabel ?? null)
  );
}

function toMatchedProductView(product: typeof products.$inferSelect): CatalogMatchedProductView {
  return {
    id: product.id,
    sku: product.sku,
    title: product.title,
    status: product.status,
    basePriceCents: product.basePriceCents,
    currentStock: product.currentStock,
    reservedStock: product.reservedStock,
    revision: product.revision,
  };
}

function evaluateSingleItem(
  sourceKind: ExternalCatalogSourceKind,
  item: ExternalCatalogItem,
  snapshot: LocalCatalogSnapshot,
  options: {
    readonly skuOverride?: string | null;
    readonly applyInitialStock: boolean;
    readonly seenSkusInBatch?: Set<string>;
  },
): EvaluatedCatalogItemView {
  const mutableItem = toMutableCatalogItem(item);
  const warnings = [...item.warnings];
  const rawCandidate = options.skuOverride !== undefined && options.skuOverride !== null && options.skuOverride.trim() !== ''
    ? options.skuOverride
    : item.externalSku;
  const effectiveSku = normalizeCandidateSku(rawCandidate);
  if (rawCandidate && !effectiveSku) {
    warnings.push('INVALID_SKU_FORMAT');
  }

  const key = externalCompositeKey(item.externalItemId, item.externalVariantId);
  const existingMapping = sourceKind === 'CONNECTION' ? snapshot.mappingsByExternalKey.get(key) : undefined;

  if (item.priceCents <= 0) {
    return {
      item: mutableItem,
      effectiveSku,
      plan: 'CONFLICT',
      conflictCode: 'INVALID_PRICE',
      conflictMessage: CONFLICT_MESSAGES.INVALID_PRICE,
      matchedProduct: existingMapping ? (snapshot.productsById.get(existingMapping.productId) ? toMatchedProductView(snapshot.productsById.get(existingMapping.productId)!) : null) : null,
      existingMappingId: existingMapping?.id ?? null,
      proposedInitialStock: 0,
      warnings,
    };
  }

  if (existingMapping) {
    const product = snapshot.productsById.get(existingMapping.productId) ?? null;
    if (product) {
      if (options.seenSkusInBatch) options.seenSkusInBatch.add(product.sku);
      if (product.status === 'ARCHIVED') {
        return {
          item: mutableItem,
          effectiveSku: product.sku,
          plan: 'CONFLICT',
          conflictCode: 'ARCHIVED_PRODUCT_CONFLICT',
          conflictMessage: CONFLICT_MESSAGES.ARCHIVED_PRODUCT_CONFLICT,
          matchedProduct: toMatchedProductView(product),
          existingMappingId: existingMapping.id,
          proposedInitialStock: 0,
          warnings,
        };
      }
      if (matchesProductCatalogFields(product, item) || product.lastImportedRemoteRevision === item.remoteRevision) {
        return {
          item: mutableItem,
          effectiveSku: product.sku,
          plan: 'SKIP_IDENTICAL',
          conflictCode: null,
          conflictMessage: null,
          matchedProduct: toMatchedProductView(product),
          existingMappingId: existingMapping.id,
          proposedInitialStock: 0,
          warnings,
        };
      }
      const hasLocalProtection =
        product.reservedStock > 0 ||
        product.lastImportedProductRevision === null ||
        product.revision !== product.lastImportedProductRevision;
      if (hasLocalProtection) {
        return {
          item: mutableItem,
          effectiveSku: product.sku,
          plan: 'CONFLICT',
          conflictCode: 'EXISTING_LOCAL_EDITS_OR_RESERVATIONS',
          conflictMessage: CONFLICT_MESSAGES.EXISTING_LOCAL_EDITS_OR_RESERVATIONS,
          matchedProduct: toMatchedProductView(product),
          existingMappingId: existingMapping.id,
          proposedInitialStock: 0,
          warnings,
        };
      }
      return {
        item: mutableItem,
        effectiveSku: product.sku,
        plan: 'UPDATE_ALLOWED',
        conflictCode: null,
        conflictMessage: null,
        matchedProduct: toMatchedProductView(product),
        existingMappingId: existingMapping.id,
        proposedInitialStock: 0,
        warnings,
      };
    }
  }

  if (!effectiveSku) {
    if (snapshot.activeTitlesLower.has(item.title.trim().toLowerCase())) {
      warnings.push('SIMILAR_TITLE_EXISTS_NOT_AUTO_MERGED');
    }
    return {
      item: mutableItem,
      effectiveSku: null,
      plan: 'CONFLICT',
      conflictCode: 'MISSING_SKU',
      conflictMessage: CONFLICT_MESSAGES.MISSING_SKU,
      matchedProduct: null,
      existingMappingId: null,
      proposedInitialStock: 0,
      warnings,
    };
  }

  if (options.seenSkusInBatch?.has(effectiveSku)) {
    return {
      item: mutableItem,
      effectiveSku,
      plan: 'CONFLICT',
      conflictCode: 'DUPLICATE_EXTERNAL_SKU_IN_BATCH',
      conflictMessage: CONFLICT_MESSAGES.DUPLICATE_EXTERNAL_SKU_IN_BATCH,
      matchedProduct: snapshot.productsBySku.get(effectiveSku) ? toMatchedProductView(snapshot.productsBySku.get(effectiveSku)!) : null,
      existingMappingId: null,
      proposedInitialStock: 0,
      warnings,
    };
  }
  options.seenSkusInBatch?.add(effectiveSku);

  const existingProduct = snapshot.productsBySku.get(effectiveSku);
  if (!existingProduct) {
    if (snapshot.activeTitlesLower.has(item.title.trim().toLowerCase())) {
      warnings.push('SIMILAR_TITLE_EXISTS_NOT_AUTO_MERGED');
    }
    return {
      item: mutableItem,
      effectiveSku,
      plan: 'CREATE',
      conflictCode: null,
      conflictMessage: null,
      matchedProduct: null,
      existingMappingId: null,
      proposedInitialStock: options.applyInitialStock ? item.declaredStock : 0,
      warnings,
    };
  }

  if (existingProduct.status === 'ARCHIVED') {
    return {
      item: mutableItem,
      effectiveSku,
      plan: 'CONFLICT',
      conflictCode: 'ARCHIVED_PRODUCT_CONFLICT',
      conflictMessage: CONFLICT_MESSAGES.ARCHIVED_PRODUCT_CONFLICT,
      matchedProduct: toMatchedProductView(existingProduct),
      existingMappingId: null,
      proposedInitialStock: 0,
      warnings,
    };
  }

  if (sourceKind === 'CONNECTION') {
    const productMappings = snapshot.mappingsByProductId.get(existingProduct.id) ?? [];
    if (productMappings.some(m => externalCompositeKey(m.externalItemId, m.externalVariantId) !== key)) {
      return {
        item: mutableItem,
        effectiveSku,
        plan: 'CONFLICT',
        conflictCode: 'AMBIGUOUS_SKU_MATCH',
        conflictMessage: CONFLICT_MESSAGES.AMBIGUOUS_SKU_MATCH,
        matchedProduct: toMatchedProductView(existingProduct),
        existingMappingId: null,
        proposedInitialStock: 0,
        warnings,
      };
    }
    return {
      item: mutableItem,
      effectiveSku,
      plan: 'LINK_EXISTING',
      conflictCode: null,
      conflictMessage: null,
      matchedProduct: toMatchedProductView(existingProduct),
      existingMappingId: null,
      proposedInitialStock: 0,
      warnings,
    };
  }

  if (matchesProductCatalogFields(existingProduct, item) || existingProduct.lastImportedRemoteRevision === item.remoteRevision) {
    return {
      item: mutableItem,
      effectiveSku,
      plan: 'SKIP_IDENTICAL',
      conflictCode: null,
      conflictMessage: null,
      matchedProduct: toMatchedProductView(existingProduct),
      existingMappingId: null,
      proposedInitialStock: 0,
      warnings,
    };
  }

  const hasLocalProtection =
    existingProduct.reservedStock > 0 ||
    existingProduct.lastImportedProductRevision === null ||
    existingProduct.revision !== existingProduct.lastImportedProductRevision;
  if (hasLocalProtection) {
    return {
      item: mutableItem,
      effectiveSku,
      plan: 'CONFLICT',
      conflictCode: 'EXISTING_LOCAL_EDITS_OR_RESERVATIONS',
      conflictMessage: CONFLICT_MESSAGES.EXISTING_LOCAL_EDITS_OR_RESERVATIONS,
      matchedProduct: toMatchedProductView(existingProduct),
      existingMappingId: null,
      proposedInitialStock: 0,
      warnings,
    };
  }

  return {
    item: mutableItem,
    effectiveSku,
    plan: 'UPDATE_ALLOWED',
    conflictCode: null,
    conflictMessage: null,
    matchedProduct: toMatchedProductView(existingProduct),
    existingMappingId: null,
    proposedInitialStock: 0,
    warnings,
  };
}

function toJobItemView(row: typeof catalogImportJobItems.$inferSelect): CatalogImportJobItemView {
  return {
    id: row.id,
    externalItemId: row.externalItemId,
    externalVariantId: row.externalVariantId,
    externalSku: row.externalSku,
    effectiveSku: row.resolvedSku,
    title: row.title,
    remoteRevision: row.remoteRevision,
    plannedAction: row.plannedAction,
    outcome: row.outcome,
    conflictCode: (row.conflictCode as CatalogImportConflictCode | null) ?? null,
    errorMessage: row.message,
    productId: row.productId,
    mappingId: row.mappingId,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toJobView(
  row: typeof catalogImportJobs.$inferSelect,
  sourceName: string,
  items?: readonly (typeof catalogImportJobItems.$inferSelect)[],
): CatalogImportJobView {
  const resume = parseResumeCursor(row.nextCursor);
  const processedCount = row.createdCount + row.linkedCount + row.updatedCount + row.skippedCount + row.conflictCount + row.failedCount;
  const errorMessage = resume.errorMessage ?? (row.errorCode ? (UPSTREAM_ERROR_MESSAGES[row.errorCode] ?? 'Importação interrompida por erro externo.') : null);
  return {
    id: row.id,
    idempotencyKey: row.idempotencyKey,
    sourceKind: row.sourceKind,
    sourceId: row.sourceKind === 'CONNECTION' ? row.connectionId! : row.erpDestinationId!,
    sourceName,
    mode: row.mode,
    status: row.status,
    applyInitialStock: row.applyInitialStock === 'Y',
    nextCursor: resume.cursor,
    currentOffset: resume.offset,
    pagesProcessed: resume.pagesProcessed,
    totalDiscovered: row.totalDiscovered,
    eligibleCount: row.eligibleCount,
    processedCount,
    createdCount: row.createdCount,
    linkedCount: row.linkedCount,
    updatedCount: row.updatedCount,
    skippedCount: row.skippedCount,
    conflictCount: row.conflictCount,
    failedCount: row.failedCount,
    resumable: row.status === 'FAILED' || row.status === 'COMPLETED_WITH_ERRORS',
    errorCode: row.errorCode,
    errorMessage,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
    ...(items ? { items: items.map(toJobItemView) } : {}),
  };
}

export class CatalogImportService {
  constructor(
    private readonly db: Database,
    private readonly runtime: PipelineRuntime,
  ) {}

  async listSources(context: WorkspaceContext): Promise<{
    primaryReference: { kind: ExternalCatalogSourceKind; id: string } | null;
    sources: CatalogImportSourceView[];
  }> {
    await this.runtime.managedMockErp?.ensureHydrated(context.workspaceId);
    const [settings] = await this.db.select().from(workspaceCatalogSettings)
      .where(eq(workspaceCatalogSettings.workspaceId, context.workspaceId));
    const primaryKind = settings?.primarySourceKind ?? null;
    const primaryId = primaryKind === 'CONNECTION'
      ? settings?.primaryConnectionId ?? null
      : primaryKind === 'ERP'
        ? settings?.primaryErpDestinationId ?? null
        : null;

    const connRows = await this.db.select().from(connections)
      .where(eq(connections.workspaceId, context.workspaceId))
      .orderBy(asc(connections.createdAt), asc(connections.id));
    const erpRows = await this.db.select().from(erpDestinations)
      .where(eq(erpDestinations.workspaceId, context.workspaceId))
      .orderBy(asc(erpDestinations.createdAt), asc(erpDestinations.id));
    const allowedTargets = (this.runtime.erpTargets ?? []).filter(t => t.workspaceId === context.workspaceId);

    const sources: CatalogImportSourceView[] = [];
    for (const row of connRows) {
      const isPrimary = primaryKind === 'CONNECTION' && primaryId === row.id;
      if (row.platform !== 'MERCADO_LIVRE') {
        sources.push({
          kind: 'CONNECTION',
          id: row.id,
          name: row.name,
          platform: row.platform,
          transportMode: row.transportMode,
          state: row.state,
          supported: false,
          unsupportedCode: 'CATALOG_IMPORT_NOT_SUPPORTED',
          unsupportedReason: 'Importação de catálogo ainda não implementada para este canal; o contrato canônico já está preparado para futuras integrações.',
          isPrimaryReference: isPrimary,
          stockSemantics: 'UNKNOWN',
          stockSemanticsNotice: 'Canal sem conector de importação de catálogo nesta entrega.',
        });
        continue;
      }
      const ready = row.state === 'ACTIVE' && row.credentialState === 'CONNECTED';
      sources.push({
        kind: 'CONNECTION',
        id: row.id,
        name: row.name,
        platform: row.platform,
        transportMode: row.transportMode,
        state: row.state,
        supported: ready,
        unsupportedCode: ready ? null : 'SOURCE_NOT_READY',
        unsupportedReason: ready ? null : 'Conecte e ative esta loja Mercado Livre antes de importar o catálogo.',
        isPrimaryReference: isPrimary,
        stockSemantics: 'DECLARED_AVAILABLE',
        stockSemanticsNotice: 'O saldo informado pelo Mercado Livre é apenas referência declarada do anúncio; no Hub o estoque físico inicial só é definido se você autorizar expressamente.',
      });
    }

    for (const row of erpRows) {
      if (!allowedTargets.some(t => t.erpDestinationId === row.id && t.configKey === row.configKey)) continue;
      const isPrimary = primaryKind === 'ERP' && primaryId === row.id;
      const ready = row.state === 'ACTIVE';
      sources.push({
        kind: 'ERP',
        id: row.id,
        name: row.configKey,
        providerKind: row.providerKind,
        state: row.state,
        supported: ready,
        unsupportedCode: ready ? null : 'SOURCE_NOT_READY',
        unsupportedReason: ready ? null : 'Ative este destino Mock ERP antes de importar o catálogo.',
        isPrimaryReference: isPrimary,
        stockSemantics: 'WAREHOUSE_PHYSICAL',
        stockSemanticsNotice: 'Saldo de armazém do Mock ERP (em memória); a importação aplica estoque inicial somente para produtos novos quando autorizado, sem restaurar recibos ou sobrescrever reservas.',
      });
    }

    return {
      primaryReference: primaryKind && primaryId ? { kind: primaryKind, id: primaryId } : null,
      sources,
    };
  }

  private async resolveSource(
    context: WorkspaceContext,
    sourceKind: ExternalCatalogSourceKind,
    sourceId: string,
  ): Promise<ResolvedSource> {
    if (sourceKind === 'CONNECTION') {
      const [row] = await this.db.select().from(connections).where(and(
        eq(connections.workspaceId, context.workspaceId),
        eq(connections.id, sourceId),
      ));
      if (!row) throw new HubError(404, 'SOURCE_NOT_FOUND', 'Conexão de origem não encontrada neste negócio.');
      if (row.platform !== 'MERCADO_LIVRE') {
        throw new HubError(
          501,
          'CATALOG_IMPORT_NOT_SUPPORTED',
          `Importação de catálogo para ${row.platform} ainda não está implementada; contrato canônico reservado para evolução futura.`,
        );
      }
      if (row.state !== 'ACTIVE' || row.credentialState !== 'CONNECTED') {
        throw new HubError(409, 'SOURCE_NOT_READY', 'A conexão Mercado Livre precisa estar ativa e conectada para importar catálogo.');
      }
      return { kind: 'CONNECTION', id: row.id, name: row.name, connection: row };
    }

    await this.runtime.managedMockErp?.ensureHydrated(context.workspaceId);
    const [dest] = await this.db.select().from(erpDestinations).where(and(
      eq(erpDestinations.workspaceId, context.workspaceId),
      eq(erpDestinations.id, sourceId),
    ));
    if (!dest) throw new HubError(404, 'SOURCE_NOT_FOUND', 'Destino ERP de origem não encontrado neste negócio.');
    if (dest.state !== 'ACTIVE') {
      throw new HubError(409, 'SOURCE_NOT_READY', 'Ative este destino ERP antes de importar o catálogo.');
    }
    return { kind: 'ERP', id: dest.id, name: dest.configKey, destination: dest };
  }

  private async loadLocalSnapshot(
    context: WorkspaceContext,
    source: ResolvedSource,
  ): Promise<LocalCatalogSnapshot> {
    const productRows = await this.db.select().from(products)
      .where(eq(products.workspaceId, context.workspaceId));
    const productsById = new Map<string, typeof products.$inferSelect>();
    const productsBySku = new Map<string, typeof products.$inferSelect>();
    const activeTitlesLower = new Set<string>();
    for (const p of productRows) {
      productsById.set(p.id, p);
      productsBySku.set(p.sku, p);
      if (p.status !== 'ARCHIVED') {
        activeTitlesLower.add(p.title.trim().toLowerCase());
      }
    }

    const mappingsByExternalKey = new Map<string, typeof spokeMappings.$inferSelect>();
    const mappingsByProductId = new Map<string, (typeof spokeMappings.$inferSelect)[]>();
    if (source.kind === 'CONNECTION') {
      const mappingRows = await this.db.select().from(spokeMappings).where(and(
        eq(spokeMappings.workspaceId, context.workspaceId),
        eq(spokeMappings.connectionId, source.id),
      ));
      for (const m of mappingRows) {
        mappingsByExternalKey.set(externalCompositeKey(m.externalItemId, m.externalVariantId), m);
        const list = mappingsByProductId.get(m.productId) ?? [];
        list.push(m);
        mappingsByProductId.set(m.productId, list);
      }
    }
    return { productsById, productsBySku, activeTitlesLower, mappingsByExternalKey, mappingsByProductId };
  }

  private async fetchRemotePage(
    context: WorkspaceContext,
    source: ResolvedSource,
    options: {
      readonly limit: number;
      readonly offset: number;
      readonly cursor?: string;
      readonly scanMode?: boolean;
      readonly status?: CatalogStatusFilter;
      readonly q?: string;
    },
  ): Promise<{
    items: ExternalCatalogItem[];
    paging: { total: number | null; limit: number; offset: number; nextCursor: string | null; hasMore: boolean };
    warnings: string[];
    itemErrors: { externalItemId: string; httpStatus: number; code: string }[];
  }> {
    try {
      if (source.kind === 'CONNECTION') {
        const statusParam = options.status && options.status !== 'ALL'
          ? options.status.toLowerCase() as 'active' | 'paused' | 'closed'
          : undefined;
        if (source.connection.transportMode === 'LOCAL_FIXTURE') {
          const page = listLocalFixtureCatalogPage(source.id, {
            limit: options.limit,
            offset: options.offset,
            cursor: options.cursor,
            status: statusParam,
          });
          const needle = options.q?.trim().toLowerCase();
          const filtered = needle
            ? page.items.filter(item =>
                item.title.toLowerCase().includes(needle) ||
                (item.externalSku?.toLowerCase().includes(needle) ?? false) ||
                item.externalItemId.toLowerCase().includes(needle),
              )
            : [...page.items];
          return {
            items: filtered,
            paging: { ...page.paging },
            warnings: [...page.warnings],
            itemErrors: page.itemErrors.map(e => ({ ...e })),
          };
        }
        const store = this.runtime.connectionRuntime?.service.store;
        if (!store) {
          throw new HubError(503, 'MELI_NOT_CONFIGURED', 'Custódia oficial do Mercado Livre não está configurada neste Hub.');
        }
        const page = await store.use(context, source.id, client =>
          client.listCatalogPage({
            limit: options.limit,
            offset: options.offset,
            cursor: options.cursor,
            scanMode: options.scanMode,
            status: statusParam,
          }),
        );
        const needle = options.q?.trim().toLowerCase();
        const filtered = needle
          ? page.items.filter(item =>
              item.title.toLowerCase().includes(needle) ||
              (item.externalSku?.toLowerCase().includes(needle) ?? false) ||
              item.externalItemId.toLowerCase().includes(needle),
            )
          : [...page.items];
        return {
          items: filtered,
          paging: { ...page.paging },
          warnings: [...page.warnings],
          itemErrors: page.itemErrors.map(e => ({ ...e })),
        };
      }

      const pool = this.runtime.managedMockErp;
      if (!pool) {
        throw new HubError(503, 'ERP_POOL_UNAVAILABLE', 'Gerenciador de Mock ERP indisponível.');
      }
      const res = await pool.listErpCatalog(context, source.id, {
        limit: options.limit,
        offset: options.offset,
        q: options.q,
      });
      const normalized = res.data.map(normalizeErpCatalogEntry).filter((item) => {
        if (!options.status || options.status === 'ALL') return true;
        if (options.status === 'ACTIVE') return item.externalStatus === 'ACTIVE';
        return item.externalStatus !== 'ACTIVE';
      });
      return {
        items: normalized,
        paging: {
          total: res.paging.total,
          limit: res.paging.limit,
          offset: res.paging.offset,
          nextCursor: null,
          hasMore: res.paging.hasMore,
        },
        warnings: [],
        itemErrors: [],
      };
    } catch (error) {
      const sanitized = sanitizeUpstreamError(error);
      throw new HubError(sanitized.status, sanitized.code, sanitized.message);
    }
  }

  private async fetchRemoteItemsByIds(
    context: WorkspaceContext,
    source: ResolvedSource,
    externalItemIds: readonly string[],
  ): Promise<{
    items: ExternalCatalogItem[];
    itemErrors: { externalItemId: string; httpStatus: number; code: string }[];
  }> {
    const uniqueIds = [...new Set(externalItemIds)];
    try {
      if (source.kind === 'CONNECTION') {
        if (source.connection.transportMode === 'LOCAL_FIXTURE') {
          const batch = getLocalFixtureCatalogItemsByIds(source.id, uniqueIds);
          return {
            items: [...batch.items],
            itemErrors: batch.itemErrors.map(e => ({ ...e })),
          };
        }
        const store = this.runtime.connectionRuntime?.service.store;
        if (!store) {
          throw new HubError(503, 'MELI_NOT_CONFIGURED', 'Custódia oficial do Mercado Livre não está configurada neste Hub.');
        }
        const batch = await store.use(context, source.id, client => client.getCatalogItemsByIds(uniqueIds));
        return { items: [...batch.items], itemErrors: batch.itemErrors.map(e => ({ ...e })) };
      }

      const pool = this.runtime.managedMockErp;
      if (!pool) {
        throw new HubError(503, 'ERP_POOL_UNAVAILABLE', 'Gerenciador de Mock ERP indisponível.');
      }
      const wanted = new Set(uniqueIds);
      const collected: ExternalCatalogItem[] = [];
      let offset = 0;
      for (let page = 0; page < MAX_ALL_PAGES; page++) {
        const res = await pool.listErpCatalog(context, source.id, { limit: 100, offset });
        for (const entry of res.data) {
          if (wanted.has(entry.sku)) {
            collected.push(normalizeErpCatalogEntry(entry));
          }
        }
        if (!res.paging.hasMore || res.data.length === 0 || collected.length >= wanted.size) break;
        offset += res.data.length;
      }
      return { items: collected, itemErrors: [] };
    } catch (error) {
      const sanitized = sanitizeUpstreamError(error);
      throw new HubError(sanitized.status, sanitized.code, sanitized.message);
    }
  }

  async browseRemoteCatalog(
    context: WorkspaceContext,
    sourceKind: ExternalCatalogSourceKind,
    sourceId: string,
    input: BrowseCatalogInput = {},
  ) {
    const source = await this.resolveSource(context, sourceKind, sourceId);
    const limit = input.limit ?? 20;
    const offset = input.offset ?? 0;
    const applyInitialStock = input.applyInitialStock === true;

    const remote = await this.fetchRemotePage(context, source, {
      limit,
      offset,
      cursor: input.cursor,
      status: input.status ?? 'ALL',
      q: input.q,
    });
    const snapshot = await this.loadLocalSnapshot(context, source);
    const seenSkusInBatch = new Set<string>();
    const evaluated = remote.items.map(item =>
      evaluateSingleItem(source.kind, item, snapshot, { applyInitialStock, seenSkusInBatch }),
    );

    return {
      source: {
        kind: source.kind,
        id: source.id,
        name: source.name,
        stockSemantics: source.kind === 'ERP' ? 'WAREHOUSE_PHYSICAL' as const : 'DECLARED_AVAILABLE' as const,
      },
      items: evaluated,
      paging: remote.paging,
      summary: {
        totalOnPage: evaluated.length,
        createCount: evaluated.filter(e => e.plan === 'CREATE').length,
        linkCount: evaluated.filter(e => e.plan === 'LINK_EXISTING').length,
        updateCount: evaluated.filter(e => e.plan === 'UPDATE_ALLOWED').length,
        skipCount: evaluated.filter(e => e.plan === 'SKIP_IDENTICAL').length,
        conflictCount: evaluated.filter(e => e.plan === 'CONFLICT').length,
      },
      warnings: remote.warnings,
    };
  }

  async previewImport(context: WorkspaceContext, input: PreviewCatalogImportInput) {
    const source = await this.resolveSource(context, input.sourceKind, input.sourceId);
    const applyInitialStock = input.applyInitialStock === true;

    if (input.mode === 'SELECTED') {
      const selected = input.selectedItems ?? [];
      if (selected.length === 0 || selected.length > 100) {
        throw new HubError(422, 'INVALID_IMPORT_SELECTION', 'Selecione entre 1 e 100 itens para prévia.');
      }
      const remote = await this.fetchRemoteItemsByIds(
        context,
        source,
        selected.map(s => s.externalItemId),
      );
      const byKey = new Map(remote.items.map(item => [externalCompositeKey(item.externalItemId, item.externalVariantId), item]));
      const snapshot = await this.loadLocalSnapshot(context, source);
      const seenSkusInBatch = new Set<string>();
      const evaluated: EvaluatedCatalogItemView[] = [];
      const missingIds: string[] = [];

      for (const req of selected) {
        const variantId = req.externalVariantId ?? '';
        const item = byKey.get(externalCompositeKey(req.externalItemId, variantId));
        if (!item) {
          missingIds.push(variantId ? `${req.externalItemId}:${variantId}` : req.externalItemId);
          continue;
        }
        if (req.expectedRemoteRevision && item.remoteRevision !== req.expectedRemoteRevision) {
          evaluated.push({
            item: toMutableCatalogItem(item),
            effectiveSku: normalizeCandidateSku(req.skuOverride ?? item.externalSku),
            plan: 'CONFLICT',
            conflictCode: 'REMOTE_ITEM_CHANGED',
            conflictMessage: CONFLICT_MESSAGES.REMOTE_ITEM_CHANGED,
            matchedProduct: null,
            existingMappingId: null,
            proposedInitialStock: 0,
            warnings: [...item.warnings, 'REMOTE_REVISION_MISMATCH'],
          });
          continue;
        }
        evaluated.push(evaluateSingleItem(source.kind, item, snapshot, {
          skuOverride: req.skuOverride,
          applyInitialStock,
          seenSkusInBatch,
        }));
      }

      return {
        mode: 'SELECTED' as const,
        source: { kind: source.kind, id: source.id, name: source.name },
        applyInitialStock,
        items: evaluated,
        missingExternalRefs: missingIds,
        summary: {
          evaluatedCount: evaluated.length,
          createCount: evaluated.filter(e => e.plan === 'CREATE').length,
          linkCount: evaluated.filter(e => e.plan === 'LINK_EXISTING').length,
          updateCount: evaluated.filter(e => e.plan === 'UPDATE_ALLOWED').length,
          skipCount: evaluated.filter(e => e.plan === 'SKIP_IDENTICAL').length,
          conflictCount: evaluated.filter(e => e.plan === 'CONFLICT').length,
        },
      };
    }

    const page = await this.browseRemoteCatalog(context, input.sourceKind, input.sourceId, {
      limit: input.limit ?? 20,
      offset: input.offset ?? 0,
      status: input.statusFilter ?? 'ALL',
      applyInitialStock,
    });
    return {
      mode: 'ALL' as const,
      source: { kind: source.kind, id: source.id, name: source.name },
      applyInitialStock,
      items: page.items,
      paging: page.paging,
      missingExternalRefs: [] as string[],
      summary: {
        evaluatedCount: page.items.length,
        createCount: page.summary.createCount,
        linkCount: page.summary.linkCount,
        updateCount: page.summary.updateCount,
        skipCount: page.summary.skipCount,
        conflictCount: page.summary.conflictCount,
      },
    };
  }

  private async recordJobItemOutcome(
    tx: Transaction,
    jobId: string,
    workspaceId: string,
    data: {
      readonly externalItemId: string;
      readonly externalVariantId: string;
      readonly externalSku: string | null;
      readonly resolvedSku: string | null;
      readonly title: string;
      readonly remoteRevision: string;
      readonly plannedAction: CatalogImportPlanAction;
      readonly outcome: CatalogImportItemOutcome;
      readonly conflictCode?: CatalogImportConflictCode | null;
      readonly message?: string | null;
      readonly productId?: string | null;
      readonly mappingId?: string | null;
    },
  ) {
    const truncatedMessage = data.message ? data.message.slice(0, 240) : null;
    await tx.insert(catalogImportJobItems).values({
      workspaceId,
      jobId,
      externalItemId: data.externalItemId,
      externalVariantId: data.externalVariantId,
      externalSku: data.externalSku,
      resolvedSku: data.resolvedSku,
      title: data.title,
      remoteRevision: data.remoteRevision,
      plannedAction: data.plannedAction,
      outcome: data.outcome,
      conflictCode: data.conflictCode ?? null,
      message: truncatedMessage,
      productId: data.productId ?? null,
      mappingId: data.mappingId ?? null,
      updatedAt: new Date(),
    }).onConflictDoUpdate({
      target: [catalogImportJobItems.jobId, catalogImportJobItems.externalItemId, catalogImportJobItems.externalVariantId],
      set: {
        externalSku: data.externalSku,
        resolvedSku: data.resolvedSku,
        title: data.title,
        remoteRevision: data.remoteRevision,
        plannedAction: data.plannedAction,
        outcome: data.outcome,
        conflictCode: data.conflictCode ?? null,
        message: truncatedMessage,
        productId: data.productId ?? null,
        mappingId: data.mappingId ?? null,
        updatedAt: new Date(),
      },
    });
  }

  private async applyItemAtomically(
    context: WorkspaceContext,
    actorUserId: string | null,
    jobId: string,
    source: ResolvedSource,
    item: ExternalCatalogItem,
    options: {
      readonly applyInitialStock: boolean;
      readonly skuOverride?: string | null;
      readonly expectedRemoteRevision?: string;
      readonly seenSkusInJob: Set<string>;
    },
  ): Promise<CatalogImportItemOutcome> {
    const attemptApply = async (): Promise<CatalogImportItemOutcome> => {
      return inTransaction(this.db, async (tx) => {
        // Ordem canônica: workspaces -> connections/erp_destinations -> products -> spoke_mappings -> catalog_import_job_items
        const [workspace] = await tx.select({ id: workspaces.id }).from(workspaces)
          .where(eq(workspaces.id, context.workspaceId))
          .for('share');
        if (!workspace) throw new HubError(404, 'WORKSPACE_NOT_FOUND', 'Workspace não encontrado.');

        if (source.kind === 'CONNECTION') {
          const [conn] = await tx.select().from(connections).where(and(
            eq(connections.workspaceId, context.workspaceId),
            eq(connections.id, source.id),
          )).for('share');
          if (!conn || conn.state !== 'ACTIVE' || conn.credentialState !== 'CONNECTED' || conn.platform !== 'MERCADO_LIVRE') {
            throw new HubError(409, 'SOURCE_DISABLED_DURING_IMPORT', UPSTREAM_ERROR_MESSAGES.SOURCE_DISABLED_DURING_IMPORT!);
          }
        } else {
          const [dest] = await tx.select().from(erpDestinations).where(and(
            eq(erpDestinations.workspaceId, context.workspaceId),
            eq(erpDestinations.id, source.id),
          )).for('share');
          if (!dest || dest.state !== 'ACTIVE') {
            throw new HubError(409, 'SOURCE_DISABLED_DURING_IMPORT', UPSTREAM_ERROR_MESSAGES.SOURCE_DISABLED_DURING_IMPORT!);
          }
        }

        const [existingJobItem] = await tx.select().from(catalogImportJobItems).where(and(
          eq(catalogImportJobItems.workspaceId, context.workspaceId),
          eq(catalogImportJobItems.jobId, jobId),
          eq(catalogImportJobItems.externalItemId, item.externalItemId),
          eq(catalogImportJobItems.externalVariantId, item.externalVariantId),
        )).for('update');
        if (existingJobItem && !['PENDING', 'FAILED'].includes(existingJobItem.outcome)) {
          if (existingJobItem.resolvedSku) options.seenSkusInJob.add(existingJobItem.resolvedSku);
          return existingJobItem.outcome;
        }

        const rawCandidate = options.skuOverride !== undefined && options.skuOverride !== null && options.skuOverride.trim() !== ''
          ? options.skuOverride
          : item.externalSku;
        const effectiveSku = normalizeCandidateSku(rawCandidate);

        if (options.expectedRemoteRevision && item.remoteRevision !== options.expectedRemoteRevision) {
          await this.recordJobItemOutcome(tx, jobId, context.workspaceId, {
            externalItemId: item.externalItemId,
            externalVariantId: item.externalVariantId,
            externalSku: item.externalSku,
            resolvedSku: effectiveSku,
            title: item.title,
            remoteRevision: item.remoteRevision,
            plannedAction: 'CONFLICT',
            outcome: 'CONFLICT',
            conflictCode: 'REMOTE_ITEM_CHANGED',
            message: CONFLICT_MESSAGES.REMOTE_ITEM_CHANGED,
          });
          return 'CONFLICT';
        }

        if (item.priceCents <= 0) {
          await this.recordJobItemOutcome(tx, jobId, context.workspaceId, {
            externalItemId: item.externalItemId,
            externalVariantId: item.externalVariantId,
            externalSku: item.externalSku,
            resolvedSku: effectiveSku,
            title: item.title,
            remoteRevision: item.remoteRevision,
            plannedAction: 'CONFLICT',
            outcome: 'CONFLICT',
            conflictCode: 'INVALID_PRICE',
            message: CONFLICT_MESSAGES.INVALID_PRICE,
          });
          return 'CONFLICT';
        }

        const existingMappingLookup = source.kind === 'CONNECTION'
          ? await tx.select().from(spokeMappings).where(and(
              eq(spokeMappings.workspaceId, context.workspaceId),
              eq(spokeMappings.connectionId, source.id),
              eq(spokeMappings.externalItemId, item.externalItemId),
              eq(spokeMappings.externalVariantId, item.externalVariantId),
            ))
          : [];
        const existingMappingId = existingMappingLookup[0]?.id ?? null;
        const mappedProductId = existingMappingLookup[0]?.productId ?? null;

        const productIdsToLock = new Set<string>();
        if (mappedProductId) productIdsToLock.add(mappedProductId);
        if (effectiveSku) {
          const [skuCandidate] = await tx.select({ id: products.id }).from(products).where(and(
            eq(products.workspaceId, context.workspaceId),
            eq(products.sku, effectiveSku),
          ));
          if (skuCandidate) productIdsToLock.add(skuCandidate.id);
        }

        const lockedProducts = productIdsToLock.size > 0
          ? await tx.select().from(products)
              .where(and(eq(products.workspaceId, context.workspaceId), inArray(products.id, [...productIdsToLock])))
              .orderBy(asc(products.id))
              .for('update')
          : [];
        const lockedById = new Map(lockedProducts.map(p => [p.id, p]));
        const lockedBySku = new Map(lockedProducts.map(p => [p.sku, p]));

        const lockedMapping = existingMappingId
          ? (await tx.select().from(spokeMappings).where(and(
              eq(spokeMappings.workspaceId, context.workspaceId),
              eq(spokeMappings.id, existingMappingId),
            )).for('update'))[0] ?? null
          : null;

        if (lockedMapping) {
          const product = lockedById.get(lockedMapping.productId);
          if (product) {
            options.seenSkusInJob.add(product.sku);
            if (product.status === 'ARCHIVED') {
              await this.recordJobItemOutcome(tx, jobId, context.workspaceId, {
                externalItemId: item.externalItemId,
                externalVariantId: item.externalVariantId,
                externalSku: item.externalSku,
                resolvedSku: product.sku,
                title: item.title,
                remoteRevision: item.remoteRevision,
                plannedAction: 'CONFLICT',
                outcome: 'CONFLICT',
                conflictCode: 'ARCHIVED_PRODUCT_CONFLICT',
                message: CONFLICT_MESSAGES.ARCHIVED_PRODUCT_CONFLICT,
                productId: product.id,
                mappingId: lockedMapping.id,
              });
              return 'CONFLICT';
            }
            if (matchesProductCatalogFields(product, item) || product.lastImportedRemoteRevision === item.remoteRevision) {
              await this.recordJobItemOutcome(tx, jobId, context.workspaceId, {
                externalItemId: item.externalItemId,
                externalVariantId: item.externalVariantId,
                externalSku: item.externalSku,
                resolvedSku: product.sku,
                title: item.title,
                remoteRevision: item.remoteRevision,
                plannedAction: 'SKIP_IDENTICAL',
                outcome: 'SKIPPED',
                productId: product.id,
                mappingId: lockedMapping.id,
              });
              return 'SKIPPED';
            }
            const hasLocalProtection =
              product.reservedStock > 0 ||
              product.lastImportedProductRevision === null ||
              product.revision !== product.lastImportedProductRevision;
            if (hasLocalProtection) {
              await this.recordJobItemOutcome(tx, jobId, context.workspaceId, {
                externalItemId: item.externalItemId,
                externalVariantId: item.externalVariantId,
                externalSku: item.externalSku,
                resolvedSku: product.sku,
                title: item.title,
                remoteRevision: item.remoteRevision,
                plannedAction: 'CONFLICT',
                outcome: 'CONFLICT',
                conflictCode: 'EXISTING_LOCAL_EDITS_OR_RESERVATIONS',
                message: CONFLICT_MESSAGES.EXISTING_LOCAL_EDITS_OR_RESERVATIONS,
                productId: product.id,
                mappingId: lockedMapping.id,
              });
              return 'CONFLICT';
            }
            const nextRevision = product.revision + 1;
            await tx.update(products).set({
              title: item.title,
              basePriceCents: item.priceCents,
              description: item.description,
              imageUrl: item.imageUrl,
              variantGroup: item.variantGroup,
              variantLabel: item.variantLabel,
              revision: nextRevision,
              lastImportedRemoteRevision: item.remoteRevision,
              lastImportedProductRevision: nextRevision,
              updatedAt: new Date(),
            }).where(and(eq(products.workspaceId, context.workspaceId), eq(products.id, product.id)));

            await this.recordJobItemOutcome(tx, jobId, context.workspaceId, {
              externalItemId: item.externalItemId,
              externalVariantId: item.externalVariantId,
              externalSku: item.externalSku,
              resolvedSku: product.sku,
              title: item.title,
              remoteRevision: item.remoteRevision,
              plannedAction: 'UPDATE_ALLOWED',
              outcome: 'UPDATED',
              productId: product.id,
              mappingId: lockedMapping.id,
            });
            return 'UPDATED';
          }
        }

        if (!effectiveSku) {
          await this.recordJobItemOutcome(tx, jobId, context.workspaceId, {
            externalItemId: item.externalItemId,
            externalVariantId: item.externalVariantId,
            externalSku: item.externalSku,
            resolvedSku: null,
            title: item.title,
            remoteRevision: item.remoteRevision,
            plannedAction: 'CONFLICT',
            outcome: 'CONFLICT',
            conflictCode: 'MISSING_SKU',
            message: CONFLICT_MESSAGES.MISSING_SKU,
          });
          return 'CONFLICT';
        }

        if (options.seenSkusInJob.has(effectiveSku)) {
          await this.recordJobItemOutcome(tx, jobId, context.workspaceId, {
            externalItemId: item.externalItemId,
            externalVariantId: item.externalVariantId,
            externalSku: item.externalSku,
            resolvedSku: effectiveSku,
            title: item.title,
            remoteRevision: item.remoteRevision,
            plannedAction: 'CONFLICT',
            outcome: 'CONFLICT',
            conflictCode: 'DUPLICATE_EXTERNAL_SKU_IN_BATCH',
            message: CONFLICT_MESSAGES.DUPLICATE_EXTERNAL_SKU_IN_BATCH,
            productId: lockedBySku.get(effectiveSku)?.id ?? null,
          });
          return 'CONFLICT';
        }

        const existingProduct = lockedBySku.get(effectiveSku);

        if (!existingProduct) {
          if (options.applyInitialStock) {
            await assertWorkspaceNotReconciling(tx, context);
          }
          const initialStock = options.applyInitialStock ? item.declaredStock : 0;
          const externalRef = item.externalVariantId
            ? `${item.externalItemId}:${item.externalVariantId}`
            : item.externalItemId;
          const [createdProduct] = await tx.insert(products).values({
            workspaceId: context.workspaceId,
            sku: effectiveSku,
            title: item.title,
            status: item.externalStatus === 'ACTIVE' ? 'ACTIVE' : 'DRAFT',
            description: item.description,
            imageUrl: item.imageUrl,
            variantGroup: item.variantGroup,
            variantLabel: item.variantLabel,
            basePriceCents: item.priceCents,
            currentStock: initialStock,
            reservedStock: 0,
            safetyStock: 0,
            revision: 1,
            provenanceSource: source.kind === 'CONNECTION' ? 'CONNECTION' : 'ERP',
            provenanceConnectionId: source.kind === 'CONNECTION' ? source.id : null,
            provenanceErpDestinationId: source.kind === 'ERP' ? source.id : null,
            provenanceExternalRef: externalRef.slice(0, 150),
            provenanceRecordedAt: new Date(),
            lastImportedRemoteRevision: item.remoteRevision,
            lastImportedProductRevision: 1,
          }).returning();
          if (!createdProduct) throw new Error('Falha ao criar produto importado.');

          await tx.insert(inventoryLedger).values({
            workspaceId: context.workspaceId,
            erpDestinationId: source.kind === 'ERP' ? source.id : null,
            productId: createdProduct.id,
            orderId: null,
            delta: initialStock,
            reason: 'INITIAL_BASELINE',
            availableAfter: initialStock,
            actorUserId,
            note: options.applyInitialStock
              ? `Importação de catálogo (${source.kind}): linha de base inicial autorizada (${initialStock} un.).`
              : `Importação de catálogo (${source.kind}): produto criado sem aplicar saldo inicial declarado.`,
          });

          let createdMappingId: string | null = null;
          if (source.kind === 'CONNECTION') {
            const [mapping] = await tx.insert(spokeMappings).values({
              workspaceId: context.workspaceId,
              connectionId: source.id,
              productId: createdProduct.id,
              marketplace: 'MERCADO_LIVRE',
              externalItemId: item.externalItemId,
              externalVariantId: item.externalVariantId,
              externalSku: item.externalSku,
              syncEnabled: 'N',
              provenanceSource: 'CONNECTION',
            }).returning({ id: spokeMappings.id });
            createdMappingId = mapping?.id ?? null;
          }

          options.seenSkusInJob.add(effectiveSku);
          await this.recordJobItemOutcome(tx, jobId, context.workspaceId, {
            externalItemId: item.externalItemId,
            externalVariantId: item.externalVariantId,
            externalSku: item.externalSku,
            resolvedSku: effectiveSku,
            title: item.title,
            remoteRevision: item.remoteRevision,
            plannedAction: 'CREATE',
            outcome: 'CREATED',
            productId: createdProduct.id,
            mappingId: createdMappingId,
          });
          return 'CREATED';
        }

        if (existingProduct.status === 'ARCHIVED') {
          await this.recordJobItemOutcome(tx, jobId, context.workspaceId, {
            externalItemId: item.externalItemId,
            externalVariantId: item.externalVariantId,
            externalSku: item.externalSku,
            resolvedSku: effectiveSku,
            title: item.title,
            remoteRevision: item.remoteRevision,
            plannedAction: 'CONFLICT',
            outcome: 'CONFLICT',
            conflictCode: 'ARCHIVED_PRODUCT_CONFLICT',
            message: CONFLICT_MESSAGES.ARCHIVED_PRODUCT_CONFLICT,
            productId: existingProduct.id,
          });
          return 'CONFLICT';
        }

        if (source.kind === 'CONNECTION') {
          const existingForProduct = await tx.select().from(spokeMappings).where(and(
            eq(spokeMappings.workspaceId, context.workspaceId),
            eq(spokeMappings.connectionId, source.id),
            eq(spokeMappings.productId, existingProduct.id),
          )).for('update');
          if (existingForProduct.some(m => externalCompositeKey(m.externalItemId, m.externalVariantId) !== externalCompositeKey(item.externalItemId, item.externalVariantId))) {
            await this.recordJobItemOutcome(tx, jobId, context.workspaceId, {
              externalItemId: item.externalItemId,
              externalVariantId: item.externalVariantId,
              externalSku: item.externalSku,
              resolvedSku: effectiveSku,
              title: item.title,
              remoteRevision: item.remoteRevision,
              plannedAction: 'CONFLICT',
              outcome: 'CONFLICT',
              conflictCode: 'AMBIGUOUS_SKU_MATCH',
              message: CONFLICT_MESSAGES.AMBIGUOUS_SKU_MATCH,
              productId: existingProduct.id,
            });
            return 'CONFLICT';
          }
          const [mapping] = await tx.insert(spokeMappings).values({
            workspaceId: context.workspaceId,
            connectionId: source.id,
            productId: existingProduct.id,
            marketplace: 'MERCADO_LIVRE',
            externalItemId: item.externalItemId,
            externalVariantId: item.externalVariantId,
            externalSku: item.externalSku,
            syncEnabled: 'N',
            provenanceSource: 'CONNECTION',
          }).returning({ id: spokeMappings.id });

          options.seenSkusInJob.add(effectiveSku);
          await this.recordJobItemOutcome(tx, jobId, context.workspaceId, {
            externalItemId: item.externalItemId,
            externalVariantId: item.externalVariantId,
            externalSku: item.externalSku,
            resolvedSku: effectiveSku,
            title: item.title,
            remoteRevision: item.remoteRevision,
            plannedAction: 'LINK_EXISTING',
            outcome: 'LINKED',
            productId: existingProduct.id,
            mappingId: mapping?.id ?? null,
          });
          return 'LINKED';
        }

        options.seenSkusInJob.add(effectiveSku);
        if (matchesProductCatalogFields(existingProduct, item) || existingProduct.lastImportedRemoteRevision === item.remoteRevision) {
          await this.recordJobItemOutcome(tx, jobId, context.workspaceId, {
            externalItemId: item.externalItemId,
            externalVariantId: item.externalVariantId,
            externalSku: item.externalSku,
            resolvedSku: effectiveSku,
            title: item.title,
            remoteRevision: item.remoteRevision,
            plannedAction: 'SKIP_IDENTICAL',
            outcome: 'SKIPPED',
            productId: existingProduct.id,
          });
          return 'SKIPPED';
        }

        const hasLocalProtection =
          existingProduct.reservedStock > 0 ||
          existingProduct.lastImportedProductRevision === null ||
          existingProduct.revision !== existingProduct.lastImportedProductRevision;
        if (hasLocalProtection) {
          await this.recordJobItemOutcome(tx, jobId, context.workspaceId, {
            externalItemId: item.externalItemId,
            externalVariantId: item.externalVariantId,
            externalSku: item.externalSku,
            resolvedSku: effectiveSku,
            title: item.title,
            remoteRevision: item.remoteRevision,
            plannedAction: 'CONFLICT',
            outcome: 'CONFLICT',
            conflictCode: 'EXISTING_LOCAL_EDITS_OR_RESERVATIONS',
            message: CONFLICT_MESSAGES.EXISTING_LOCAL_EDITS_OR_RESERVATIONS,
            productId: existingProduct.id,
          });
          return 'CONFLICT';
        }

        const nextRevision = existingProduct.revision + 1;
        await tx.update(products).set({
          title: item.title,
          basePriceCents: item.priceCents,
          description: item.description,
          imageUrl: item.imageUrl,
          variantGroup: item.variantGroup,
          variantLabel: item.variantLabel,
          revision: nextRevision,
          lastImportedRemoteRevision: item.remoteRevision,
          lastImportedProductRevision: nextRevision,
          updatedAt: new Date(),
        }).where(and(eq(products.workspaceId, context.workspaceId), eq(products.id, existingProduct.id)));

        await this.recordJobItemOutcome(tx, jobId, context.workspaceId, {
          externalItemId: item.externalItemId,
          externalVariantId: item.externalVariantId,
          externalSku: item.externalSku,
          resolvedSku: effectiveSku,
          title: item.title,
          remoteRevision: item.remoteRevision,
          plannedAction: 'UPDATE_ALLOWED',
          outcome: 'UPDATED',
          productId: existingProduct.id,
        });
        return 'UPDATED';
      });
    };

    try {
      return await attemptApply();
    } catch (error) {
      if (sqlState(error) === '23505') {
        return attemptApply();
      }
      throw error;
    }
  }

  private async refreshJobProgress(
    context: WorkspaceContext,
    jobId: string,
    patch: {
      readonly status?: CatalogImportJobStatus;
      readonly resumeState?: StoredResumeCursor;
      readonly totalDiscovered?: number;
      readonly errorCode?: string | null;
      readonly finishedAt?: Date | null;
    },
  ): Promise<{
    job: typeof catalogImportJobs.$inferSelect;
    items: (typeof catalogImportJobItems.$inferSelect)[];
    pendingCount: number;
  }> {
    const items = await this.db.select().from(catalogImportJobItems).where(and(
      eq(catalogImportJobItems.workspaceId, context.workspaceId),
      eq(catalogImportJobItems.jobId, jobId),
    )).orderBy(asc(catalogImportJobItems.createdAt), asc(catalogImportJobItems.id));

    let createdCount = 0, linkedCount = 0, updatedCount = 0, skippedCount = 0, conflictCount = 0, failedCount = 0, pendingCount = 0;
    for (const item of items) {
      if (item.outcome === 'CREATED') createdCount++;
      else if (item.outcome === 'LINKED') linkedCount++;
      else if (item.outcome === 'UPDATED') updatedCount++;
      else if (item.outcome === 'SKIPPED') skippedCount++;
      else if (item.outcome === 'CONFLICT') conflictCount++;
      else if (item.outcome === 'FAILED') failedCount++;
      else if (item.outcome === 'PENDING') pendingCount++;
    }
    const eligibleCount = createdCount + linkedCount + updatedCount;
    const processedCount = eligibleCount + skippedCount + conflictCount + failedCount;

    const [updated] = await this.db.update(catalogImportJobs).set({
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.resumeState !== undefined ? { nextCursor: serializeResumeCursor(patch.resumeState) } : {}),
      ...(patch.totalDiscovered !== undefined ? { totalDiscovered: Math.max(patch.totalDiscovered, processedCount + pendingCount) } : {}),
      ...(patch.errorCode !== undefined ? { errorCode: patch.errorCode } : {}),
      ...(patch.finishedAt !== undefined ? { finishedAt: patch.finishedAt } : {}),
      eligibleCount,
      createdCount,
      linkedCount,
      updatedCount,
      skippedCount,
      conflictCount,
      failedCount,
      updatedAt: new Date(),
    }).where(and(
      eq(catalogImportJobs.workspaceId, context.workspaceId),
      eq(catalogImportJobs.id, jobId),
    )).returning();
    if (!updated) throw new HubError(404, 'IMPORT_JOB_NOT_FOUND', 'Trabalho de importação não encontrado.');
    return { job: updated, items, pendingCount };
  }

  async startOrResumeJob(
    context: WorkspaceContext,
    actorUserId: string | null,
    input: StartCatalogImportJobInput,
  ): Promise<CatalogImportJobView> {
    const idempotencyKey = input.idempotencyKey.trim();
    if (idempotencyKey.length < 8 || idempotencyKey.length > 120) {
      throw new HubError(422, 'INVALID_IDEMPOTENCY_KEY', 'Informe uma chave de idempotência válida (8 a 120 caracteres).');
    }
    const source = await this.resolveSource(context, input.sourceKind, input.sourceId);
    const applyInitialStock = input.applyInitialStock === true;
    const statusFilter: CatalogStatusFilter = input.statusFilter ?? 'ALL';
    const maxItems = Math.min(Math.max(input.maxItems ?? DEFAULT_ALL_MAX_ITEMS, 1), MAX_ALL_ITEMS_LIMIT);
    const pageSize = Math.min(Math.max(input.pageSize ?? 20, 1), 50);

    if (input.mode === 'SELECTED') {
      const selected = input.selectedItems ?? [];
      if (selected.length === 0 || selected.length > 100) {
        throw new HubError(422, 'INVALID_IMPORT_SELECTION', 'Selecione entre 1 e 100 itens para importar.');
      }
      for (const s of selected) {
        if (!s.externalItemId.trim() || !s.expectedRemoteRevision.trim()) {
          throw new HubError(422, 'INVALID_IMPORT_SELECTION', 'Cada item selecionado precisa informar externalItemId e expectedRemoteRevision.');
        }
        if (s.skuOverride !== undefined && s.skuOverride !== null && s.skuOverride.trim() !== '' && !normalizeCandidateSku(s.skuOverride)) {
          throw new HubError(422, 'INVALID_SKU_OVERRIDE', 'SKU manual informado é inválido (use 1 a 100 caracteres sem espaços).');
        }
      }
    }

    const phase1 = await inTransaction(this.db, async (tx) => {
      await tx.select({ id: workspaces.id }).from(workspaces)
        .where(eq(workspaces.id, context.workspaceId))
        .for('share');

      const [existing] = await tx.select().from(catalogImportJobs).where(and(
        eq(catalogImportJobs.workspaceId, context.workspaceId),
        eq(catalogImportJobs.idempotencyKey, idempotencyKey),
      )).for('update');

      if (existing) {
        const existingSourceId = existing.sourceKind === 'CONNECTION' ? existing.connectionId : existing.erpDestinationId;
        if (existing.sourceKind !== source.kind || existingSourceId !== source.id || existing.mode !== input.mode) {
          throw new HubError(409, 'IDEMPOTENCY_KEY_REUSED', 'Esta chave de idempotência já foi utilizada em outra origem ou modo de importação.');
        }
        if (existing.status === 'COMPLETED') {
          return { action: 'RETURN_EXISTING' as const, job: existing };
        }
        if (existing.status === 'RUNNING' && Date.now() - existing.updatedAt.getTime() < RUNNING_JOB_STALE_MS) {
          throw new HubError(409, 'IMPORT_JOB_IN_PROGRESS', 'Esta importação já está em execução; aguarde a conclusão.');
        }
        const prevResume = parseResumeCursor(existing.nextCursor);
        const [restarted] = await tx.update(catalogImportJobs).set({
          status: 'RUNNING',
          errorCode: null,
          nextCursor: serializeResumeCursor({ ...prevResume, errorMessage: null }),
          finishedAt: null,
          updatedAt: new Date(),
        }).where(eq(catalogImportJobs.id, existing.id)).returning();
        return { action: 'EXECUTE' as const, job: restarted!, resumed: true as const };
      }

      const [inserted] = await tx.insert(catalogImportJobs).values({
        workspaceId: context.workspaceId,
        idempotencyKey,
        sourceKind: source.kind,
        connectionId: source.kind === 'CONNECTION' ? source.id : null,
        erpDestinationId: source.kind === 'ERP' ? source.id : null,
        mode: input.mode,
        status: 'RUNNING',
        applyInitialStock: applyInitialStock ? 'Y' : 'N',
        actorUserId,
        maxItems,
        nextCursor: serializeResumeCursor({
          cursor: null,
          offset: 0,
          pagesProcessed: 0,
          paginationDone: input.mode === 'SELECTED',
          statusFilter,
          pageSize,
          errorMessage: null,
        }),
        totalDiscovered: input.mode === 'SELECTED' ? (input.selectedItems?.length ?? 0) : 0,
      }).returning();
      if (!inserted) throw new Error('Falha ao criar job de importação.');

      if (input.mode === 'SELECTED' && input.selectedItems) {
        for (const s of input.selectedItems) {
          await tx.insert(catalogImportJobItems).values({
            workspaceId: context.workspaceId,
            jobId: inserted.id,
            externalItemId: s.externalItemId,
            externalVariantId: s.externalVariantId ?? '',
            externalSku: null,
            resolvedSku: normalizeCandidateSku(s.skuOverride),
            title: s.externalItemId,
            remoteRevision: s.expectedRemoteRevision,
            plannedAction: 'CREATE',
            outcome: 'PENDING',
          }).onConflictDoNothing();
        }
      }
      return { action: 'EXECUTE' as const, job: inserted, resumed: false as const };
    });

    if (phase1.action === 'RETURN_EXISTING') {
      const items = await this.db.select().from(catalogImportJobItems).where(and(
        eq(catalogImportJobItems.workspaceId, context.workspaceId),
        eq(catalogImportJobItems.jobId, phase1.job.id),
      )).orderBy(asc(catalogImportJobItems.createdAt), asc(catalogImportJobItems.id));
      return toJobView(phase1.job, source.name, items);
    }

    const savedResume = parseResumeCursor(phase1.job.nextCursor);
    return this.executeJob(context, actorUserId, phase1.job, source, {
      statusFilter: phase1.resumed ? savedResume.statusFilter : statusFilter,
      selectedItems: input.selectedItems,
      maxItems: phase1.job.maxItems,
      pageSize: phase1.resumed ? (input.pageSize !== undefined ? pageSize : savedResume.pageSize) : pageSize,
    });
  }

  async resumeJob(
    context: WorkspaceContext,
    actorUserId: string | null,
    jobId: string,
    options: { readonly pageSize?: number } = {},
  ): Promise<CatalogImportJobView> {
    const existing = await inTransaction(this.db, async (tx) => {
      const [row] = await tx.select().from(catalogImportJobs).where(and(
        eq(catalogImportJobs.workspaceId, context.workspaceId),
        eq(catalogImportJobs.id, jobId),
      )).for('update');
      if (!row) throw new HubError(404, 'IMPORT_JOB_NOT_FOUND', 'Trabalho de importação não encontrado.');
      if (row.status === 'COMPLETED') return { alreadyDone: true as const, job: row };
      if (row.status === 'RUNNING' && Date.now() - row.updatedAt.getTime() < RUNNING_JOB_STALE_MS) {
        throw new HubError(409, 'IMPORT_JOB_IN_PROGRESS', 'Esta importação já está em execução.');
      }
      const prevResume = parseResumeCursor(row.nextCursor);
      const [restarted] = await tx.update(catalogImportJobs).set({
        status: 'RUNNING',
        errorCode: null,
        nextCursor: serializeResumeCursor({ ...prevResume, errorMessage: null }),
        finishedAt: null,
        updatedAt: new Date(),
      }).where(eq(catalogImportJobs.id, row.id)).returning();
      return { alreadyDone: false as const, job: restarted! };
    });

    const sourceId = existing.job.sourceKind === 'CONNECTION' ? existing.job.connectionId! : existing.job.erpDestinationId!;
    const source = await this.resolveSource(context, existing.job.sourceKind, sourceId);

    if (existing.alreadyDone) {
      const items = await this.db.select().from(catalogImportJobItems).where(and(
        eq(catalogImportJobItems.workspaceId, context.workspaceId),
        eq(catalogImportJobItems.jobId, existing.job.id),
      )).orderBy(asc(catalogImportJobItems.createdAt), asc(catalogImportJobItems.id));
      return toJobView(existing.job, source.name, items);
    }

    let selectedForResume: SelectedCatalogImportItemInput[] | undefined;
    if (existing.job.mode === 'SELECTED') {
      const pendingOrFailed = await this.db.select().from(catalogImportJobItems).where(and(
        eq(catalogImportJobItems.workspaceId, context.workspaceId),
        eq(catalogImportJobItems.jobId, existing.job.id),
        inArray(catalogImportJobItems.outcome, ['PENDING', 'FAILED']),
      )).orderBy(asc(catalogImportJobItems.createdAt), asc(catalogImportJobItems.id));
      selectedForResume = pendingOrFailed.map(row => ({
        externalItemId: row.externalItemId,
        externalVariantId: row.externalVariantId,
        expectedRemoteRevision: row.remoteRevision,
        skuOverride: row.resolvedSku,
      }));
    }

    const savedResume = parseResumeCursor(existing.job.nextCursor);
    return this.executeJob(context, actorUserId, existing.job, source, {
      statusFilter: savedResume.statusFilter,
      selectedItems: selectedForResume,
      maxItems: existing.job.maxItems,
      pageSize: Math.min(Math.max(options.pageSize ?? savedResume.pageSize, 1), 50),
    });
  }

  private async executeJob(
    context: WorkspaceContext,
    actorUserId: string | null,
    job: typeof catalogImportJobs.$inferSelect,
    source: ResolvedSource,
    options: {
      readonly statusFilter: CatalogStatusFilter;
      readonly selectedItems?: readonly SelectedCatalogImportItemInput[];
      readonly maxItems: number;
      readonly pageSize: number;
    },
  ): Promise<CatalogImportJobView> {
    const applyInitialStock = job.applyInitialStock === 'Y';
    const existingItems = await this.db.select().from(catalogImportJobItems).where(and(
      eq(catalogImportJobItems.workspaceId, context.workspaceId),
      eq(catalogImportJobItems.jobId, job.id),
    )).orderBy(asc(catalogImportJobItems.createdAt), asc(catalogImportJobItems.id));
    const seenSkusInJob = new Set<string>();
    const terminalKeys = new Set<string>();
    for (const row of existingItems) {
      if (!['PENDING', 'FAILED'].includes(row.outcome)) {
        terminalKeys.add(externalCompositeKey(row.externalItemId, row.externalVariantId));
        if (row.resolvedSku) seenSkusInJob.add(row.resolvedSku);
      }
    }

    const initialResume = parseResumeCursor(job.nextCursor);
    let cursor = initialResume.cursor ?? undefined;
    let offset = initialResume.offset;
    let pagesProcessed = initialResume.pagesProcessed;
    let paginationDone = initialResume.paginationDone;
    let totalDiscovered = job.totalDiscovered;

    const applyItemSafely = async (
      item: ExternalCatalogItem,
      opts: {
        readonly skuOverride?: string | null;
        readonly expectedRemoteRevision?: string;
      } = {},
    ): Promise<CatalogImportItemOutcome> => {
      try {
        return await this.applyItemAtomically(context, actorUserId, job.id, source, item, {
          applyInitialStock,
          skuOverride: opts.skuOverride,
          expectedRemoteRevision: opts.expectedRemoteRevision,
          seenSkusInJob,
        });
      } catch (error) {
        if (
          error instanceof HubError &&
          (error.code === 'SOURCE_DISABLED_DURING_IMPORT' || error.code === 'WORKSPACE_NOT_FOUND')
        ) {
          throw error;
        }
        const message = error instanceof HubError
          ? error.message
          : 'Falha interna ao aplicar item durante a importação.';
        await inTransaction(this.db, tx =>
          this.recordJobItemOutcome(tx, job.id, context.workspaceId, {
            externalItemId: item.externalItemId,
            externalVariantId: item.externalVariantId,
            externalSku: item.externalSku,
            resolvedSku: normalizeCandidateSku(opts.skuOverride ?? item.externalSku),
            title: item.title,
            remoteRevision: item.remoteRevision,
            plannedAction: 'CONFLICT',
            outcome: 'FAILED',
            message,
          }),
        );
        return 'FAILED';
      }
    };

    try {
      if (job.mode === 'SELECTED') {
        const targets = (options.selectedItems ?? []).filter(
          s => !terminalKeys.has(externalCompositeKey(s.externalItemId, s.externalVariantId ?? '')),
        );
        if (targets.length > 0) {
          const remote = await this.fetchRemoteItemsByIds(context, source, targets.map(t => t.externalItemId));
          const byKey = new Map(remote.items.map(item => [externalCompositeKey(item.externalItemId, item.externalVariantId), item]));

          for (const req of targets) {
            const variantId = req.externalVariantId ?? '';
            const fresh = byKey.get(externalCompositeKey(req.externalItemId, variantId));
            if (!fresh) {
              const itemErr = remote.itemErrors.find(e => e.externalItemId === req.externalItemId);
              await inTransaction(this.db, tx =>
                this.recordJobItemOutcome(tx, job.id, context.workspaceId, {
                  externalItemId: req.externalItemId,
                  externalVariantId: variantId,
                  externalSku: null,
                  resolvedSku: normalizeCandidateSku(req.skuOverride),
                  title: req.externalItemId,
                  remoteRevision: req.expectedRemoteRevision,
                  plannedAction: 'CONFLICT',
                  outcome: 'FAILED',
                  message: itemErr
                    ? `Falha ao reler item externo na origem (HTTP ${itemErr.httpStatus}).`
                    : 'Item não encontrado na origem ao confirmar a importação.',
                }),
              );
              continue;
            }
            await applyItemSafely(fresh, {
              skuOverride: req.skuOverride,
              expectedRemoteRevision: req.expectedRemoteRevision,
            });
          }
        }
        pagesProcessed = Math.max(pagesProcessed, 1);
        paginationDone = true;
        const finalized = await this.refreshJobProgress(context, job.id, {
          resumeState: {
            cursor: null,
            offset: 0,
            pagesProcessed,
            paginationDone: true,
            statusFilter: options.statusFilter,
            pageSize: options.pageSize,
            errorMessage: null,
          },
          totalDiscovered: Math.max(totalDiscovered, existingItems.length, options.selectedItems?.length ?? 0),
          finishedAt: new Date(),
          status: 'COMPLETED',
        });
        if (finalized.job.failedCount > 0 || finalized.pendingCount > 0) {
          const finalResult = await this.refreshJobProgress(context, job.id, {
            status: 'COMPLETED_WITH_ERRORS',
            errorCode: 'PARTIAL_ITEM_FAILURES',
            resumeState: {
              cursor: null,
              offset: 0,
              pagesProcessed,
              paginationDone: true,
              statusFilter: options.statusFilter,
              pageSize: options.pageSize,
              errorMessage: UPSTREAM_ERROR_MESSAGES.PARTIAL_ITEM_FAILURES ?? null,
            },
            finishedAt: new Date(),
          });
          return toJobView(finalResult.job, source.name, finalResult.items);
        }
        return toJobView(finalized.job, source.name, finalized.items);
      }

      let itemsVisitedThisRun = 0;
      let reachedCap = false;

      // Etapa 1 (retomada): reprocessar itens PENDING (de parada no limite de lote) e FAILED (de erro individual/bulk)
      const retryableRows = existingItems.filter(
        row => row.outcome === 'PENDING' || row.outcome === 'FAILED',
      );
      if (retryableRows.length > 0) {
        const rowsToProcess = retryableRows.slice(0, Math.max(0, options.maxItems - itemsVisitedThisRun));
        if (retryableRows.length > rowsToProcess.length) {
          reachedCap = true;
        }
        if (rowsToProcess.length > 0) {
          const retryExternalItemIds = [...new Set(rowsToProcess.map(r => r.externalItemId))];
          const remote = await this.fetchRemoteItemsByIds(context, source, retryExternalItemIds);
          const byExactKey = new Map<string, ExternalCatalogItem>();
          const byExternalItemId = new Map<string, ExternalCatalogItem[]>();
          for (const item of remote.items) {
            byExactKey.set(externalCompositeKey(item.externalItemId, item.externalVariantId), item);
            const list = byExternalItemId.get(item.externalItemId) ?? [];
            list.push(item);
            byExternalItemId.set(item.externalItemId, list);
          }
          const errByItemId = new Map(remote.itemErrors.map(e => [e.externalItemId, e]));

          for (const row of rowsToProcess) {
            if (itemsVisitedThisRun >= options.maxItems) {
              reachedCap = true;
              break;
            }
            const key = externalCompositeKey(row.externalItemId, row.externalVariantId);
            if (terminalKeys.has(key)) continue;

            if (row.externalVariantId !== '') {
              const fresh = byExactKey.get(key);
              if (!fresh) {
                const itemErr = errByItemId.get(row.externalItemId);
                itemsVisitedThisRun += 1;
                await inTransaction(this.db, tx =>
                  this.recordJobItemOutcome(tx, job.id, context.workspaceId, {
                    externalItemId: row.externalItemId,
                    externalVariantId: row.externalVariantId,
                    externalSku: row.externalSku,
                    resolvedSku: row.resolvedSku,
                    title: row.title,
                    remoteRevision: row.remoteRevision,
                    plannedAction: 'CONFLICT',
                    outcome: 'FAILED',
                    message: itemErr
                      ? `Falha ao consultar detalhe do anúncio externo (HTTP ${itemErr.httpStatus}).`
                      : 'Item não encontrado na origem ao retomar a importação.',
                  }),
                );
                continue;
              }
              itemsVisitedThisRun += 1;
              const outcome = await applyItemSafely(fresh);
              if (outcome !== 'FAILED') terminalKeys.add(key);
              continue;
            }

            const exactSingle = byExactKey.get(key);
            if (exactSingle) {
              itemsVisitedThisRun += 1;
              const outcome = await applyItemSafely(exactSingle);
              if (outcome !== 'FAILED') terminalKeys.add(key);
              continue;
            }

            const expandedVariants = byExternalItemId.get(row.externalItemId) ?? [];
            if (expandedVariants.length > 0) {
              await inTransaction(this.db, async (tx) => {
                await tx.delete(catalogImportJobItems).where(and(
                  eq(catalogImportJobItems.workspaceId, context.workspaceId),
                  eq(catalogImportJobItems.jobId, job.id),
                  eq(catalogImportJobItems.externalItemId, row.externalItemId),
                  eq(catalogImportJobItems.externalVariantId, ''),
                  inArray(catalogImportJobItems.outcome, ['PENDING', 'FAILED']),
                ));
                for (const variant of expandedVariants) {
                  const vKey = externalCompositeKey(variant.externalItemId, variant.externalVariantId);
                  if (terminalKeys.has(vKey)) continue;
                  await this.recordJobItemOutcome(tx, job.id, context.workspaceId, {
                    externalItemId: variant.externalItemId,
                    externalVariantId: variant.externalVariantId,
                    externalSku: variant.externalSku,
                    resolvedSku: normalizeCandidateSku(variant.externalSku),
                    title: variant.title,
                    remoteRevision: variant.remoteRevision,
                    plannedAction: 'CREATE',
                    outcome: 'PENDING',
                  });
                }
              });

              for (const variant of expandedVariants) {
                const vKey = externalCompositeKey(variant.externalItemId, variant.externalVariantId);
                if (terminalKeys.has(vKey)) continue;
                if (itemsVisitedThisRun >= options.maxItems) {
                  reachedCap = true;
                  continue;
                }
                itemsVisitedThisRun += 1;
                const outcome = await applyItemSafely(variant);
                if (outcome !== 'FAILED') terminalKeys.add(vKey);
              }
              continue;
            }

            const itemErr = errByItemId.get(row.externalItemId);
            itemsVisitedThisRun += 1;
            await inTransaction(this.db, tx =>
              this.recordJobItemOutcome(tx, job.id, context.workspaceId, {
                externalItemId: row.externalItemId,
                externalVariantId: '',
                externalSku: row.externalSku,
                resolvedSku: row.resolvedSku,
                title: row.title,
                remoteRevision: row.remoteRevision,
                plannedAction: 'CONFLICT',
                outcome: 'FAILED',
                message: itemErr
                  ? `Falha ao consultar detalhe do anúncio externo (HTTP ${itemErr.httpStatus}).`
                  : 'Item não encontrado na origem ao retomar a importação.',
              }),
            );
          }

          await this.refreshJobProgress(context, job.id, {
            resumeState: {
              cursor: paginationDone ? null : (cursor ?? null),
              offset,
              pagesProcessed,
              paginationDone,
              statusFilter: options.statusFilter,
              pageSize: options.pageSize,
              errorMessage: null,
            },
            totalDiscovered,
          });
        }
      }

      // Etapa 2: continuar paginação remota apenas se ainda restarem páginas e houver orçamento neste lote
      if (!paginationDone && !reachedCap && itemsVisitedThisRun < options.maxItems) {
        for (let step = 0; step < MAX_ALL_PAGES; step++) {
          if (itemsVisitedThisRun >= options.maxItems) {
            reachedCap = true;
            break;
          }
          const useScan =
            source.kind === 'CONNECTION' &&
            source.connection.transportMode === 'OFFICIAL_TEST_USER' &&
            (Boolean(cursor) || offset >= 1000);

          const page = await this.fetchRemotePage(context, source, {
            limit: options.pageSize,
            offset,
            cursor,
            scanMode: useScan,
            status: options.statusFilter,
          });

          const deferredItems: ExternalCatalogItem[] = [];
          for (const item of page.items) {
            const key = externalCompositeKey(item.externalItemId, item.externalVariantId);
            if (terminalKeys.has(key)) continue;
            if (itemsVisitedThisRun >= options.maxItems) {
              reachedCap = true;
              deferredItems.push(item);
              continue;
            }
            itemsVisitedThisRun += 1;
            const outcome = await applyItemSafely(item);
            if (outcome !== 'FAILED') terminalKeys.add(key);
          }

          if (deferredItems.length > 0) {
            await inTransaction(this.db, async (tx) => {
              for (const item of deferredItems) {
                await this.recordJobItemOutcome(tx, job.id, context.workspaceId, {
                  externalItemId: item.externalItemId,
                  externalVariantId: item.externalVariantId,
                  externalSku: item.externalSku,
                  resolvedSku: normalizeCandidateSku(item.externalSku),
                  title: item.title,
                  remoteRevision: item.remoteRevision,
                  plannedAction: 'CREATE',
                  outcome: 'PENDING',
                });
              }
            });
          }

          for (const err of page.itemErrors) {
            itemsVisitedThisRun += 1;
            await inTransaction(this.db, tx =>
              this.recordJobItemOutcome(tx, job.id, context.workspaceId, {
                externalItemId: err.externalItemId,
                externalVariantId: '',
                externalSku: null,
                resolvedSku: null,
                title: err.externalItemId,
                remoteRevision: 'error-read',
                plannedAction: 'CONFLICT',
                outcome: 'FAILED',
                message: `Falha ao consultar detalhe do anúncio externo (HTTP ${err.httpStatus}).`,
              }),
            );
          }

          pagesProcessed += 1;
          if (page.paging.total !== null) {
            totalDiscovered = Math.max(totalDiscovered, page.paging.total);
          } else {
            totalDiscovered = Math.max(totalDiscovered, offset + page.items.length + page.itemErrors.length);
          }

          const nextCursor = page.paging.nextCursor ?? null;
          const nextOffset = nextCursor ? offset : offset + options.pageSize;
          const pageHasMore = page.paging.hasMore && (page.items.length > 0 || page.itemErrors.length > 0);
          paginationDone = !pageHasMore;

          if (itemsVisitedThisRun >= options.maxItems && (!paginationDone || deferredItems.length > 0)) {
            reachedCap = true;
          }

          cursor = pageHasMore ? (nextCursor ?? undefined) : undefined;
          offset = nextOffset;

          await this.refreshJobProgress(context, job.id, {
            resumeState: {
              cursor: pageHasMore ? nextCursor : null,
              offset,
              pagesProcessed,
              paginationDone,
              statusFilter: options.statusFilter,
              pageSize: options.pageSize,
              errorMessage: null,
            },
            totalDiscovered,
          });

          if (paginationDone || reachedCap) break;
        }
      }

      const progress = await this.refreshJobProgress(context, job.id, {
        resumeState: {
          cursor: paginationDone ? null : (cursor ?? null),
          offset,
          pagesProcessed,
          paginationDone,
          statusFilter: options.statusFilter,
          pageSize: options.pageSize,
          errorMessage: null,
        },
        totalDiscovered,
      });

      const hasRemainingWork = !paginationDone || progress.pendingCount > 0;
      let finalStatus: CatalogImportJobStatus = 'COMPLETED';
      let finalErrorCode: string | null = null;
      let finalErrorMessage: string | null = null;

      if (hasRemainingWork) {
        finalStatus = 'COMPLETED_WITH_ERRORS';
        finalErrorCode = progress.job.failedCount > 0 ? 'PARTIAL_ITEM_FAILURES' : 'BATCH_LIMIT_REACHED';
        finalErrorMessage = UPSTREAM_ERROR_MESSAGES[finalErrorCode] ?? null;
      } else if (progress.job.failedCount > 0) {
        finalStatus = 'COMPLETED_WITH_ERRORS';
        finalErrorCode = 'PARTIAL_ITEM_FAILURES';
        finalErrorMessage = UPSTREAM_ERROR_MESSAGES.PARTIAL_ITEM_FAILURES ?? null;
      }

      const finalResult = await this.refreshJobProgress(context, job.id, {
        status: finalStatus,
        errorCode: finalErrorCode,
        resumeState: {
          cursor: paginationDone ? null : (cursor ?? null),
          offset,
          pagesProcessed,
          paginationDone,
          statusFilter: options.statusFilter,
          pageSize: options.pageSize,
          errorMessage: finalErrorMessage,
        },
        totalDiscovered,
        finishedAt: new Date(),
      });
      return toJobView(finalResult.job, source.name, finalResult.items);
    } catch (error) {
      const sanitized = sanitizeUpstreamError(error);
      const failed = await this.refreshJobProgress(context, job.id, {
        status: 'FAILED',
        errorCode: sanitized.code,
        resumeState: {
          cursor: cursor ?? null,
          offset,
          pagesProcessed,
          paginationDone,
          statusFilter: options.statusFilter,
          pageSize: options.pageSize,
          errorMessage: sanitized.message,
        },
        finishedAt: new Date(),
      });
      return toJobView(failed.job, source.name, failed.items);
    }
  }

  async listJobs(context: WorkspaceContext, limit = 20): Promise<{ data: CatalogImportJobView[] }> {
    const rows = await this.db.select().from(catalogImportJobs)
      .where(eq(catalogImportJobs.workspaceId, context.workspaceId))
      .orderBy(desc(catalogImportJobs.createdAt), desc(catalogImportJobs.id))
      .limit(Math.min(Math.max(limit, 1), 50));

    const connRows = await this.db.select({ id: connections.id, name: connections.name }).from(connections)
      .where(eq(connections.workspaceId, context.workspaceId));
    const erpRows = await this.db.select({ id: erpDestinations.id, name: erpDestinations.configKey }).from(erpDestinations)
      .where(eq(erpDestinations.workspaceId, context.workspaceId));
    const connNames = new Map(connRows.map(c => [c.id, c.name]));
    const erpNames = new Map(erpRows.map(e => [e.id, e.name]));

    return {
      data: rows.map(row => {
        const name = row.sourceKind === 'CONNECTION'
          ? (connNames.get(row.connectionId!) ?? 'Loja Mercado Livre')
          : (erpNames.get(row.erpDestinationId!) ?? 'Mock ERP');
        return toJobView(row, name);
      }),
    };
  }

  async getJob(context: WorkspaceContext, jobId: string): Promise<CatalogImportJobView> {
    const [row] = await this.db.select().from(catalogImportJobs).where(and(
      eq(catalogImportJobs.workspaceId, context.workspaceId),
      eq(catalogImportJobs.id, jobId),
    ));
    if (!row) throw new HubError(404, 'IMPORT_JOB_NOT_FOUND', 'Trabalho de importação não encontrado.');

    let sourceName = row.sourceKind === 'CONNECTION' ? 'Loja Mercado Livre' : 'Mock ERP';
    if (row.sourceKind === 'CONNECTION' && row.connectionId) {
      const [c] = await this.db.select({ name: connections.name }).from(connections).where(eq(connections.id, row.connectionId));
      if (c) sourceName = c.name;
    } else if (row.sourceKind === 'ERP' && row.erpDestinationId) {
      const [e] = await this.db.select({ name: erpDestinations.configKey }).from(erpDestinations).where(eq(erpDestinations.id, row.erpDestinationId));
      if (e) sourceName = e.name;
    }

    const items = await this.db.select().from(catalogImportJobItems).where(and(
      eq(catalogImportJobItems.workspaceId, context.workspaceId),
      eq(catalogImportJobItems.jobId, row.id),
    )).orderBy(asc(catalogImportJobItems.createdAt), asc(catalogImportJobItems.id));

    return toJobView(row, sourceName, items);
  }
}
