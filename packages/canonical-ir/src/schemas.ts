import { Type } from '@sinclair/typebox';

// Patterns explícitos mantêm a validação independente de registros globais de formatos.
const uuid = () => Type.String({
  minLength: 36, maxLength: 36,
  pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$',
});
const digits = (length: number) => Type.String({ minLength: length, maxLength: length, pattern: '^[0-9]+$' });
const cents = () => Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const stock = () => Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const strict = { additionalProperties: false } as const;

export const MarketplaceSourceSchema = Type.Union([
  Type.Literal('MERCADO_LIVRE'), Type.Literal('SHOPEE'),
  Type.Literal('AMAZON'), Type.Literal('MANUAL'),
]);

export const CanonicalOrderStatusSchema = Type.Union([
  Type.Literal('PENDING'), Type.Literal('PAID'), Type.Literal('INVOICED'),
  Type.Literal('SHIPPED'), Type.Literal('DELIVERED'), Type.Literal('CANCELLED'),
]);

export const ProductStatusSchema = Type.Union([
  Type.Literal('DRAFT'), Type.Literal('ACTIVE'), Type.Literal('ARCHIVED'),
]);

export const CatalogProvenanceSourceSchema = Type.Union([
  Type.Literal('HUB_MANUAL'), Type.Literal('CONNECTION'), Type.Literal('ERP'),
]);

export const PrimaryReferenceKindSchema = Type.Union([
  Type.Literal('CONNECTION'), Type.Literal('ERP'),
]);

export const StockAuthorityPolicySchema = Type.Union([
  Type.Literal('HUB'), Type.Literal('ERP'),
]);

export const CatalogProvenanceSchema = Type.Object({
  source: CatalogProvenanceSourceSchema,
  sourceId: Type.Union([uuid(), Type.Null()]),
  externalRef: Type.Union([Type.String({ minLength: 1, maxLength: 150 }), Type.Null()]),
  recordedAt: Type.Date(),
}, strict);

export const StockMovementReasonSchema = Type.Union([
  Type.Literal('INITIAL_BASELINE'), Type.Literal('SALE'), Type.Literal('CANCELLATION'),
  Type.Literal('ERP_SYNC'), Type.Literal('MANUAL_ADJUST'), Type.Literal('FULFILLMENT'),
]);

export const CanonicalOrderItemSchema = Type.Object({
  sku: Type.String({ minLength: 1, maxLength: 100 }),
  externalItemId: Type.String({ minLength: 1, maxLength: 150 }),
  title: Type.String({ minLength: 1, maxLength: 500 }),
  unitPriceCents: cents(),
  quantity: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  currency: Type.String({ minLength: 3, maxLength: 3, pattern: '^[A-Z]{3}$', default: 'BRL' }),
}, strict);

export const CanonicalCustomerSchema = Type.Object({
  externalCustomerId: Type.String({ minLength: 1, maxLength: 100 }),
  documentNumber: Type.Union([digits(11), digits(14), Type.Null()]),
  name: Type.String({ minLength: 2, maxLength: 200 }),
  email: Type.Union([Type.String({ maxLength: 254, pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' }), Type.Null()]),
  unavailableData: Type.Optional(Type.Object({
    documentNumber: Type.Optional(Type.Union([Type.Literal('NOT_PROVIDED'), Type.Literal('ACCESS_DENIED')])),
    email: Type.Optional(Type.Union([Type.Literal('NOT_PROVIDED'), Type.Literal('ACCESS_DENIED')])),
  }, strict)),
  phone: Type.Optional(Type.String({ maxLength: 30 })),
}, strict);

export const CanonicalShippingAddressSchema = Type.Object({
  street: Type.String({ minLength: 1, maxLength: 255 }),
  number: Type.String({ minLength: 1, maxLength: 30 }),
  complement: Type.Optional(Type.String({ maxLength: 120 })),
  neighborhood: Type.String({ minLength: 1, maxLength: 120 }),
  city: Type.String({ minLength: 1, maxLength: 120 }),
  state: Type.String({ minLength: 2, maxLength: 2, pattern: '^[A-Z]{2}$' }),
  postalCode: digits(8),
}, strict);

export const CanonicalOrderSchema = Type.Object({
  id: uuid(),
  source: MarketplaceSourceSchema,
  externalOrderId: Type.String({ minLength: 1, maxLength: 100 }),
  createdAt: Type.Date(),
  status: CanonicalOrderStatusSchema,
  totalAmountCents: cents(),
  customer: CanonicalCustomerSchema,
  shippingAddress: Type.Union([CanonicalShippingAddressSchema, Type.Object({ kind: Type.Literal('ARRANGED'), reason: Type.Literal('NO_SHIPPING') }, strict)]),
  items: Type.Array(CanonicalOrderItemSchema, { minItems: 1 }),
}, strict);

export const CanonicalProductSchema = Type.Object({
  id: uuid(),
  sku: Type.String({ minLength: 1, maxLength: 100 }),
  title: Type.String({ minLength: 1, maxLength: 500 }),
  status: ProductStatusSchema,
  description: Type.Union([Type.String({ maxLength: 4000 }), Type.Null()]),
  imageUrl: Type.Union([Type.String({ maxLength: 1000 }), Type.Null()]),
  variantGroup: Type.Union([Type.String({ maxLength: 120 }), Type.Null()]),
  variantLabel: Type.Union([Type.String({ maxLength: 120 }), Type.Null()]),
  basePriceCents: cents(),
  currentStock: stock(),
  reservedStock: stock(),
  safetyStock: stock(),
  revision: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  archivedAt: Type.Union([Type.Date(), Type.Null()]),
  provenance: CatalogProvenanceSchema,
  updatedAt: Type.Date(),
}, strict);

export const CanonicalStockMovementSchema = Type.Object({
  id: uuid(),
  productId: uuid(),
  sku: Type.String({ minLength: 1, maxLength: 100 }),
  orderId: Type.Optional(uuid()),
  delta: Type.Integer({ minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER }),
  reason: StockMovementReasonSchema,
  availableAfter: stock(),
  note: Type.Optional(Type.Union([Type.String({ maxLength: 200 }), Type.Null()])),
  timestamp: Type.Date(),
}, strict);
