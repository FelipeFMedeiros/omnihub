import { Type } from '@sinclair/typebox';
import { PrimaryReferenceKindSchema } from './schemas';

export type ExternalCatalogSourceKind = 'CONNECTION' | 'ERP';

export type ExternalCatalogItemStatus =
  | 'ACTIVE'
  | 'PAUSED'
  | 'CLOSED'
  | 'UNDER_REVIEW'
  | 'INACTIVE'
  | 'UNKNOWN';

export type ExternalCatalogStockSemantics =
  | 'DECLARED_AVAILABLE'
  | 'WAREHOUSE_PHYSICAL'
  | 'REFERENCE_RANGE'
  | 'UNKNOWN';

export type CatalogImportPlanAction =
  | 'CREATE'
  | 'LINK_EXISTING'
  | 'UPDATE_ALLOWED'
  | 'SKIP_IDENTICAL'
  | 'CONFLICT';

export type CatalogImportConflictCode =
  | 'MISSING_SKU'
  | 'AMBIGUOUS_SKU_MATCH'
  | 'EXISTING_LOCAL_EDITS_OR_RESERVATIONS'
  | 'ARCHIVED_PRODUCT_CONFLICT'
  | 'DUPLICATE_EXTERNAL_SKU_IN_BATCH'
  | 'REMOTE_ITEM_CHANGED'
  | 'INVALID_PRICE';

export type CatalogImportJobMode = 'SELECTED' | 'ALL';

export type CatalogImportJobStatus =
  | 'RUNNING'
  | 'COMPLETED'
  | 'COMPLETED_WITH_ERRORS'
  | 'FAILED';

export type CatalogImportItemOutcome =
  | 'PENDING'
  | 'CREATED'
  | 'LINKED'
  | 'UPDATED'
  | 'SKIPPED'
  | 'CONFLICT'
  | 'FAILED';

export interface ExternalCatalogItem {
  readonly externalItemId: string;
  readonly externalVariantId: string;
  readonly externalSku: string | null;
  readonly title: string;
  readonly description: string | null;
  readonly imageUrl: string | null;
  readonly variantGroup: string | null;
  readonly variantLabel: string | null;
  readonly priceCents: number;
  readonly currency: string;
  readonly externalStatus: ExternalCatalogItemStatus;
  readonly declaredStock: number;
  readonly stockSemantics: ExternalCatalogStockSemantics;
  readonly remoteRevision: string;
  readonly missingFields: readonly string[];
  readonly warnings: readonly string[];
}

export interface ExternalCatalogPage {
  readonly sourceKind: ExternalCatalogSourceKind;
  readonly sourceId: string;
  readonly items: readonly ExternalCatalogItem[];
  readonly paging: {
    readonly total: number | null;
    readonly limit: number;
    readonly offset: number;
    readonly nextCursor: string | null;
    readonly hasMore: boolean;
  };
  readonly warnings: readonly string[];
}

const strict = { additionalProperties: false } as const;

export const ExternalCatalogSourceKindSchema = PrimaryReferenceKindSchema;

export const ExternalCatalogItemStatusSchema = Type.Union([
  Type.Literal('ACTIVE'),
  Type.Literal('PAUSED'),
  Type.Literal('CLOSED'),
  Type.Literal('UNDER_REVIEW'),
  Type.Literal('INACTIVE'),
  Type.Literal('UNKNOWN'),
]);

export const ExternalCatalogStockSemanticsSchema = Type.Union([
  Type.Literal('DECLARED_AVAILABLE'),
  Type.Literal('WAREHOUSE_PHYSICAL'),
  Type.Literal('REFERENCE_RANGE'),
  Type.Literal('UNKNOWN'),
]);

export const CatalogImportPlanActionSchema = Type.Union([
  Type.Literal('CREATE'),
  Type.Literal('LINK_EXISTING'),
  Type.Literal('UPDATE_ALLOWED'),
  Type.Literal('SKIP_IDENTICAL'),
  Type.Literal('CONFLICT'),
]);

export const CatalogImportConflictCodeSchema = Type.Union([
  Type.Literal('MISSING_SKU'),
  Type.Literal('AMBIGUOUS_SKU_MATCH'),
  Type.Literal('EXISTING_LOCAL_EDITS_OR_RESERVATIONS'),
  Type.Literal('ARCHIVED_PRODUCT_CONFLICT'),
  Type.Literal('DUPLICATE_EXTERNAL_SKU_IN_BATCH'),
  Type.Literal('REMOTE_ITEM_CHANGED'),
  Type.Literal('INVALID_PRICE'),
]);

export const CatalogImportJobModeSchema = Type.Union([
  Type.Literal('SELECTED'),
  Type.Literal('ALL'),
]);

export const CatalogImportJobStatusSchema = Type.Union([
  Type.Literal('RUNNING'),
  Type.Literal('COMPLETED'),
  Type.Literal('COMPLETED_WITH_ERRORS'),
  Type.Literal('FAILED'),
]);

export const CatalogImportItemOutcomeSchema = Type.Union([
  Type.Literal('PENDING'),
  Type.Literal('CREATED'),
  Type.Literal('LINKED'),
  Type.Literal('UPDATED'),
  Type.Literal('SKIPPED'),
  Type.Literal('CONFLICT'),
  Type.Literal('FAILED'),
]);

export const ExternalCatalogItemSchema = Type.Object({
  externalItemId: Type.String({ minLength: 1, maxLength: 150 }),
  externalVariantId: Type.String({ maxLength: 100 }),
  externalSku: Type.Union([Type.String({ minLength: 1, maxLength: 150 }), Type.Null()]),
  title: Type.String({ minLength: 1, maxLength: 500 }),
  description: Type.Union([Type.String({ maxLength: 4000 }), Type.Null()]),
  imageUrl: Type.Union([Type.String({ maxLength: 1000 }), Type.Null()]),
  variantGroup: Type.Union([Type.String({ maxLength: 120 }), Type.Null()]),
  variantLabel: Type.Union([Type.String({ maxLength: 120 }), Type.Null()]),
  priceCents: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  currency: Type.String({ minLength: 3, maxLength: 3, pattern: '^[A-Z]{3}$' }),
  externalStatus: ExternalCatalogItemStatusSchema,
  declaredStock: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  stockSemantics: ExternalCatalogStockSemanticsSchema,
  remoteRevision: Type.String({ minLength: 8, maxLength: 64 }),
  missingFields: Type.Array(Type.String({ minLength: 1, maxLength: 60 })),
  warnings: Type.Array(Type.String({ minLength: 1, maxLength: 80 })),
}, strict);
