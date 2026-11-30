import { Type } from '@sinclair/typebox';
import { ExternalCatalogItemStatusSchema, ExternalCatalogSourceKindSchema } from './catalog-import';

export type CatalogDestinationKind = 'CONNECTION' | 'ERP';

export type CatalogSyncOperationType =
  | 'LINK_EXISTING'
  | 'PUBLISH_NEW'
  | 'UPDATE_CATALOG'
  | 'SYNC_STOCK'
  | 'RECONCILE_UNCERTAIN';

export type CatalogSyncStatus =
  | 'QUEUED'
  | 'PROCESSING'
  | 'APPLIED'
  | 'REQUIRES_DATA'
  | 'UNSUPPORTED'
  | 'FAILED'
  | 'UNCERTAIN'
  | 'CONFLICT'
  | 'SUPERSEDED';

export type CatalogSyncSafeAction =
  | 'NONE'
  | 'RETRY'
  | 'RECONCILE'
  | 'FIX_DATA'
  | 'REAUTH'
  | 'RESOLVE_CONFLICT';

export type CatalogSyncableField =
  | 'title'
  | 'basePriceCents'
  | 'description'
  | 'imageUrl'
  | 'status'
  | 'stock';

export interface CatalogChannelOverrides {
  readonly title?: string | null;
  readonly priceCents?: number | null;
  readonly description?: string | null;
}

export interface CatalogChannelAttributeInput {
  readonly id: string;
  readonly value_name?: string | null;
  readonly value_id?: string | null;
}

export interface CatalogChannelMetadata {
  readonly categoryId?: string | null;
  readonly listingTypeId?: 'gold_special' | 'free' | 'gold_pro' | null;
  readonly condition?: 'new' | 'used' | null;
  readonly shippingMode?: 'me2' | 'custom' | 'not_specified' | null;
  readonly titleMode?: 'auto' | 'classic' | 'family_name' | null;
  readonly pictureUrls?: readonly string[];
  readonly attributes?: readonly CatalogChannelAttributeInput[];
}

export interface CatalogDestinationCapabilities {
  readonly canLinkExisting: boolean;
  readonly canPublishNew: boolean;
  readonly canUpdateFields: boolean;
  readonly canSyncStock: boolean;
  readonly supportedFields: readonly CatalogSyncableField[];
  readonly requiresChannelData: readonly string[];
  readonly unsupportedCode: string | null;
  readonly unsupportedReason: string | null;
  readonly modeLabel: string;
}

const strict = { additionalProperties: false } as const;

export const CatalogDestinationKindSchema = ExternalCatalogSourceKindSchema;

export const CatalogSyncOperationTypeSchema = Type.Union([
  Type.Literal('LINK_EXISTING'),
  Type.Literal('PUBLISH_NEW'),
  Type.Literal('UPDATE_CATALOG'),
  Type.Literal('SYNC_STOCK'),
  Type.Literal('RECONCILE_UNCERTAIN'),
]);

export const CatalogSyncStatusSchema = Type.Union([
  Type.Literal('QUEUED'),
  Type.Literal('PROCESSING'),
  Type.Literal('APPLIED'),
  Type.Literal('REQUIRES_DATA'),
  Type.Literal('UNSUPPORTED'),
  Type.Literal('FAILED'),
  Type.Literal('UNCERTAIN'),
  Type.Literal('CONFLICT'),
  Type.Literal('SUPERSEDED'),
]);

export const CatalogSyncSafeActionSchema = Type.Union([
  Type.Literal('NONE'),
  Type.Literal('RETRY'),
  Type.Literal('RECONCILE'),
  Type.Literal('FIX_DATA'),
  Type.Literal('REAUTH'),
  Type.Literal('RESOLVE_CONFLICT'),
]);

export const CatalogSyncableFieldSchema = Type.Union([
  Type.Literal('title'),
  Type.Literal('basePriceCents'),
  Type.Literal('description'),
  Type.Literal('imageUrl'),
  Type.Literal('status'),
  Type.Literal('stock'),
]);

export const CatalogChannelOverridesSchema = Type.Object({
  title: Type.Optional(Type.Union([Type.String({ maxLength: 500 }), Type.Null()])),
  priceCents: Type.Optional(Type.Union([Type.Integer({ minimum: 0, maximum: 2_147_483_647 }), Type.Null()])),
  description: Type.Optional(Type.Union([Type.String({ maxLength: 4000 }), Type.Null()])),
}, strict);

export const CatalogChannelAttributeInputSchema = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 80 }),
  value_name: Type.Optional(Type.Union([Type.String({ maxLength: 255 }), Type.Null()])),
  value_id: Type.Optional(Type.Union([Type.String({ maxLength: 80 }), Type.Null()])),
}, strict);

export const CatalogChannelMetadataSchema = Type.Object({
  categoryId: Type.Optional(Type.Union([Type.String({ maxLength: 40 }), Type.Null()])),
  listingTypeId: Type.Optional(Type.Union([Type.Literal('gold_special'), Type.Literal('free'), Type.Literal('gold_pro'), Type.Null()])),
  condition: Type.Optional(Type.Union([Type.Literal('new'), Type.Literal('used'), Type.Null()])),
  shippingMode: Type.Optional(Type.Union([Type.Literal('me2'), Type.Literal('custom'), Type.Literal('not_specified'), Type.Null()])),
  titleMode: Type.Optional(Type.Union([Type.Literal('auto'), Type.Literal('classic'), Type.Literal('family_name'), Type.Null()])),
  pictureUrls: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 1000 }), { maxItems: 12 })),
  attributes: Type.Optional(Type.Array(CatalogChannelAttributeInputSchema, { maxItems: 40 })),
}, strict);

export const CatalogDestinationCapabilitiesSchema = Type.Object({
  canLinkExisting: Type.Boolean(),
  canPublishNew: Type.Boolean(),
  canUpdateFields: Type.Boolean(),
  canSyncStock: Type.Boolean(),
  supportedFields: Type.Array(CatalogSyncableFieldSchema),
  requiresChannelData: Type.Array(Type.String({ minLength: 1, maxLength: 60 })),
  unsupportedCode: Type.Union([Type.String({ maxLength: 80 }), Type.Null()]),
  unsupportedReason: Type.Union([Type.String({ maxLength: 300 }), Type.Null()]),
  modeLabel: Type.String({ minLength: 1, maxLength: 60 }),
}, strict);

export const CatalogExternalStatusNullableSchema = Type.Union([ExternalCatalogItemStatusSchema, Type.Null()]);
