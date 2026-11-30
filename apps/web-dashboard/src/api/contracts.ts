import type {
  CanonicalProduct,
  CanonicalStockMovement,
  CatalogChannelMetadata,
  CatalogChannelOverrides,
  CatalogDestinationCapabilities,
  CatalogDestinationKind,
  CatalogImportConflictCode,
  CatalogImportItemOutcome,
  CatalogImportJobMode,
  CatalogImportJobStatus,
  CatalogImportPlanAction,
  CatalogProvenanceSource,
  CatalogSyncOperationType,
  CatalogSyncSafeAction,
  CatalogSyncStatus,
  ExternalCatalogItem,
  ExternalCatalogItemStatus,
  ExternalCatalogSourceKind,
  ExternalCatalogStockSemantics,
  PrimaryReferenceKind,
  ProductStatus,
  StockAuthorityPolicy,
} from '@omnihub/canonical-ir';

export interface Account {
  user: { id: string; name: string; email: string };
  workspace: { id: string; name: string };
  expiresAt: string;
  csrfToken: string;
}
export interface Page<T> { data: T[]; limit: number; offset: number }
export interface ProductProvenance {
  source: CatalogProvenanceSource;
  sourceId: string | null;
  externalRef: string | null;
  recordedAt: string;
}
export type Product = Omit<CanonicalProduct, 'updatedAt' | 'archivedAt' | 'provenance'> & {
  archivedAt: string | null;
  provenance: ProductProvenance;
  updatedAt: string;
  availableStock: number;
  mappingsCount: number;
  activeSyncMappingsCount: number;
};
export type { ProductStatus, CatalogProvenanceSource, PrimaryReferenceKind, StockAuthorityPolicy };
export type Movement = Omit<CanonicalStockMovement, 'timestamp'> & { timestamp: string };
export type Mode = 'LOCAL_FIXTURE' | 'OFFICIAL_TEST_USER';
export interface Connection {
  id: string; name: string; platform: string; transportMode: Mode; state: string; status: string;
  createdAt: string; checkedAt: string | null; checkStatus: string | null; latencyMs: number | null;
}
export interface Measurement { id: string; name: string; transportMode: Mode; state: string; status: string; checkedAt: string | null; latencyMs: number | null }
export interface Destination {
  id: string;
  name: string;
  state: string;
  contract: string;
  providerKind?: 'OPERATOR_EXTERNAL' | 'MANAGED_MOCK_TEMPLATE';
  inMemorySimulator?: boolean;
}
export interface ErpDestinationStatus {
  destinationId: string;
  name: string;
  state: 'ACTIVE' | 'DISABLED';
  providerKind: 'OPERATOR_EXTERNAL' | 'MANAGED_MOCK_TEMPLATE';
  contract: 'MOCK_ERP_V1';
  reachable: boolean;
  inMemorySimulator: true;
  inMemoryLimitNotice: string;
  instanceStartedAt: string | null;
  catalogCount: number;
  warehouseSkuCount: number;
  receiptsCount: number;
  coherent: boolean | null;
  quiescent: boolean;
  missingErpReceiptsCount: number;
  unexpectedErpReceiptsCount: number;
  unexpectedWarehouseSkusCount: number;
  mismatchedSkusCount: number;
  needsReconciliation: boolean;
}
export interface MockErpCatalogEntry {
  id: string;
  sku: string;
  title: string;
  description: string | null;
  imageUrl: string | null;
  basePriceCents: number;
  status: 'ACTIVE' | 'INACTIVE';
  variantGroup: string | null;
  variantLabel: string | null;
  revision: number;
  updatedAt: string;
  warehouseStock: number;
}
export interface CatalogImportSource {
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
export interface CatalogMatchedProduct {
  id: string;
  sku: string;
  title: string;
  status: ProductStatus;
  basePriceCents: number;
  currentStock: number;
  reservedStock: number;
  revision: number;
}
export interface EvaluatedCatalogItem {
  item: ExternalCatalogItem;
  effectiveSku: string | null;
  plan: CatalogImportPlanAction;
  conflictCode: CatalogImportConflictCode | null;
  conflictMessage: string | null;
  matchedProduct: CatalogMatchedProduct | null;
  existingMappingId: string | null;
  proposedInitialStock: number;
  warnings: string[];
}
export interface CatalogImportBrowseResponse {
  source: {
    kind: ExternalCatalogSourceKind;
    id: string;
    name: string;
    stockSemantics: ExternalCatalogStockSemantics;
  };
  items: EvaluatedCatalogItem[];
  paging: {
    total: number | null;
    limit: number;
    offset: number;
    nextCursor: string | null;
    hasMore: boolean;
  };
  summary: {
    totalOnPage: number;
    createCount: number;
    linkCount: number;
    updateCount: number;
    skipCount: number;
    conflictCount: number;
  };
  warnings: string[];
}
export interface CatalogImportJobItem {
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
export interface CatalogImportJob {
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
  items?: CatalogImportJobItem[];
}
export type {
  CatalogChannelMetadata,
  CatalogChannelOverrides,
  CatalogDestinationCapabilities,
  CatalogDestinationKind,
  CatalogImportConflictCode,
  CatalogImportItemOutcome,
  CatalogImportJobMode,
  CatalogImportJobStatus,
  CatalogImportPlanAction,
  CatalogSyncOperationType,
  CatalogSyncSafeAction,
  CatalogSyncStatus,
  ExternalCatalogItemStatus,
  ExternalCatalogSourceKind,
  ExternalCatalogStockSemantics,
};
export interface CatalogSyncOperation {
  id: string;
  idempotencyKey: string;
  productId: string;
  destinationKind: CatalogDestinationKind;
  destinationId: string;
  destinationName: string;
  operationType: CatalogSyncOperationType;
  productRevision: number;
  status: CatalogSyncStatus;
  safeAction: CatalogSyncSafeAction;
  externalItemId: string | null;
  externalVariantId: string;
  correlationId: string;
  attempts: number;
  errorCode: string | null;
  errorMessage: string | null;
  resultSnapshot: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}
export interface ProductDestinationBinding {
  destinationKind: CatalogDestinationKind;
  destinationId: string;
  destinationName: string;
  platform: string | null;
  transportMode: string | null;
  providerKind: 'OPERATOR_EXTERNAL' | 'MANAGED_MOCK_TEMPLATE' | null;
  destinationState: 'ACTIVE' | 'DISABLED';
  capabilities: CatalogDestinationCapabilities;
  linked: boolean;
  mappingId: string | null;
  externalItemId: string | null;
  externalVariantId: string;
  externalStatus: ExternalCatalogItemStatus | null;
  autoSyncCatalog: boolean;
  autoSyncStock: boolean;
  consentRecordedAt: string | null;
  overrides: CatalogChannelOverrides;
  channelMetadata: CatalogChannelMetadata;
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
export interface ProductDestinationsResponse {
  product: {
    id: string;
    sku: string;
    title: string;
    status: ProductStatus;
    basePriceCents: number;
    availableStock: number;
    revision: number;
  };
  destinations: ProductDestinationBinding[];
  recentOperations: CatalogSyncOperation[];
}
export interface PublishDestinationsResponse {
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
  operations: CatalogSyncOperation[];
}
export interface MeliCategoryPredictionView {
  categoryId: string;
  categoryName: string;
  domainId: string | null;
  domainName: string | null;
}
export interface MeliCategoryAttributeView {
  id: string;
  name: string;
  valueType: string;
  allowedValues: string[];
}
export interface MeliCategoryInspectionView {
  categoryId: string;
  name: string;
  listingAllowed: boolean;
  buyingModes: string[];
  shippingModes: string[];
  minimumPrice: number | null;
  maximumPrice: number | null;
  requiredAttributes: MeliCategoryAttributeView[];
  conditionalRequiredAttributes: MeliCategoryAttributeView[];
  maxPicturesPerItem: number;
  maxTitleLength: number;
  itemConditions: string[];
  catalogDomain: string | null;
}
export interface MeliSellerCapabilitiesView {
  connectionId: string;
  transportMode: string;
  recommendedTitleField: 'title' | 'family_name';
  requiresSafeTestTitle: boolean;
  seller: {
    id: string;
    siteId: string;
    isTestUser: boolean;
    userProductSeller: boolean;
    scalableStock: boolean;
    capabilityTags: string[];
  };
}
export interface Attempt { attemptId: string; status: string; expiresAt: string }
export interface Mapping {
  id: string; workspaceId: string; connectionId: string; productId: string; marketplace: string;
  externalItemId: string; externalVariantId: string; externalSku: string | null; syncEnabled: string;
  provenanceSource?: string; lastSyncedAt: string | null; lastSyncError: string | null; lastSyncQuantity: number | null;
  createdAt?: string; updatedAt?: string; sku: string; productStatus?: ProductStatus; implementation: string;
}
export type AuthorityBlockReason =
  | 'ACTIVE_RESERVATIONS'
  | 'OPEN_ORDERS'
  | 'PENDING_JOBS'
  | 'PENDING_DISPATCHES'
  | 'ACTIVE_RECONCILIATION';
export interface PrimarySourceView {
  kind: PrimaryReferenceKind;
  id: string;
  name: string;
  state: 'ACTIVE' | 'DISABLED';
  platform?: string;
  transportMode?: string;
  contract?: string;
}
export interface PreferenceAuditEvent {
  id: string;
  eventType: 'PRIMARY_SET' | 'PRIMARY_CLEARED' | 'PRIMARY_INVALIDATED' | 'STOCK_AUTHORITY_CHANGED';
  previousPrimaryKind: PrimaryReferenceKind | null;
  previousPrimaryId: string | null;
  nextPrimaryKind: PrimaryReferenceKind | null;
  nextPrimaryId: string | null;
  previousStockAuthority: StockAuthorityPolicy | null;
  nextStockAuthority: StockAuthorityPolicy | null;
  reason: string | null;
  createdAt: string;
}
export interface WorkspaceCatalogSettings {
  primarySource: PrimarySourceView | null;
  primarySelectionPending: boolean;
  primaryPendingReason: string | null;
  stockAuthority: StockAuthorityPolicy;
  revision: number;
  updatedAt: string;
  authorityChangeBlocked: boolean;
  authorityBlockReasons: AuthorityBlockReason[];
  activeErpAvailable: boolean;
  recentAudit: PreferenceAuditEvent[];
}
export interface JobDiagnosticCause {
  department?: string;
  causeId?: number;
  type: 'error' | 'warning' | 'unknown';
  code: string;
  references: string[];
  message?: string;
}
export interface JobDiagnostics {
  httpStatus: number;
  logicalEndpoint?: string;
  externalError?: string;
  externalCode?: string;
  blockedBy?: string;
  externalMessage?: string;
  causes: JobDiagnosticCause[];
}
export interface Processing {
  id: string; connectionId: string; orderId: string | null; source: string; transportMode: Mode;
  externalOrderId: string; state: string; outcome: string | null; errorCode: string | null;
  diagnostics?: JobDiagnostics | null;
  receiptCount: number; createdAt: string; finishedAt: string | null;
}
export interface Transformation { id: string; label: string; description: string; paths: { raw: string[]; canonical: string[]; erp: string[] } }
export interface Trace extends Omit<Processing, 'id' | 'externalOrderId' | 'receiptCount'> {
  processingId: string; snapshots: { raw: unknown; canonical: unknown; erp: unknown };
  timingsMs: Record<string, number> | null; dispatchState: string; reservationState: string;
  transformations: Transformation[]; redacted: boolean; timingScope: string;
  attempts: { ordinal: number; httpStatus: number | null; outcome: string; durationMs: number | null; startedAt: string; finishedAt: string | null }[];
}
export interface Metrics {
  from: string; to: string; collectedAt: string; windowBasis: string; acceptedOrders: number;
  receivedNotifications: number; duplicateReceipts: number; duplicateOrders: number; stockRejections: number;
  failedProcessings: number; rejectedProcessings: number; technicalFailures: number;
  delivery: { confirmed: number; eligibleOrders: number; pendingOrFailed: number; rate: number | null };
  durations: { stage: string; samples: number; averageMs: number | null }[];
  transportModes: { officialProcessings: number; localFixtureProcessings: number };
  units: { counts: string; duration: string; rate: string };
}
