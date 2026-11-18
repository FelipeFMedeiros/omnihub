import type {
  CanonicalProduct,
  CanonicalStockMovement,
  CatalogProvenanceSource,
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
export interface Destination { id: string; name: string; state: string; contract: string }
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
