import type { CanonicalProduct, CanonicalStockMovement } from '@omnihub/canonical-ir';

export interface Account {
  user: { id: string; name: string; email: string };
  workspace: { id: string; name: string };
  expiresAt: string;
  csrfToken: string;
}
export interface Page<T> { data: T[]; limit: number; offset: number }
export type Product = Omit<CanonicalProduct, 'updatedAt'> & { updatedAt: string; availableStock: number };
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
  lastSyncedAt: string | null; lastSyncError: string | null; lastSyncQuantity: number | null; sku: string; implementation: string;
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
