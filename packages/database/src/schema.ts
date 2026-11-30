import type {
  CanonicalOrder, CanonicalOrderStatus, CatalogChannelMetadata, CatalogChannelOverrides,
  CatalogDestinationKind, CatalogImportItemOutcome, CatalogImportJobMode,
  CatalogImportJobStatus, CatalogImportPlanAction, CatalogProvenanceSource,
  CatalogSyncOperationType, CatalogSyncSafeAction, CatalogSyncStatus,
  ExternalCatalogItemStatus, ExternalCatalogSourceKind,
  MarketplaceSource, PrimaryReferenceKind, ProductStatus, StockAuthorityPolicy, StockMovementReason,
} from '@omnihub/canonical-ir';
import { sql } from 'drizzle-orm';
import {
  check, foreignKey, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid, varchar,
} from 'drizzle-orm/pg-core';

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

const primaryId = () => uuid('id').primaryKey().$defaultFn(() => Bun.randomUUIDv7());
const utc = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/** Identidade da conta; não atribui propriedade às tabelas globais da PoC. */
export const users = pgTable('users', {
  id: primaryId(),
  name: varchar('name', { length: 120 }).notNull(),
  email: varchar('email', { length: 254 }).notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  createdAt: utc('created_at').defaultNow().notNull(),
}, table => [
  check('users_email_normalized', sql`${table.email} = lower(btrim(${table.email}))`),
  check('users_name_nonempty', sql`length(btrim(${table.name})) > 0`),
]);

export const workspaces = pgTable('workspaces', {
  id: primaryId(),
  ownerId: uuid('owner_id').unique().references(() => users.id, { onDelete: 'cascade' }),
  kind: varchar('kind', { length: 20 }).$type<'ACCOUNT' | 'LEGACY_CLOSED'>().notNull().default('ACCOUNT'),
  name: varchar('name', { length: 120 }).notNull().default('Meu negócio'),
  createdAt: utc('created_at').defaultNow().notNull(),
}, table => [check('workspaces_owner_kind', sql`(${table.kind} = 'ACCOUNT' AND ${table.ownerId} IS NOT NULL) OR (${table.kind} = 'LEGACY_CLOSED' AND ${table.ownerId} IS NULL)`)]);

export type TransportMode = 'OFFICIAL_TEST_USER' | 'LOCAL_FIXTURE';
export type Channel = Exclude<MarketplaceSource, 'MANUAL'>;
const workspaceId = () => uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'restrict' });
/** Identidade validada na borda; credenciais/OAuth por loja pertencem à TASK-014. */
export const connections = pgTable('connections', {
  id: primaryId(), workspaceId: workspaceId(),
  platform: varchar('platform', { length: 30 }).$type<Channel>().notNull(),
  transportMode: varchar('transport_mode', { length: 30 }).$type<TransportMode>().notNull(),
  externalAccountId: varchar('external_account_id', { length: 150 }),
  state: varchar('state', { length: 20 }).$type<'ACTIVE' | 'DISABLED'>().notNull().default('DISABLED'),
  name: varchar('name', { length: 120 }).notNull(), createdAt: utc('created_at').defaultNow().notNull(),
  credentialState: varchar('credential_state', { length: 25 }).$type<'NOT_CONNECTED' | 'CONNECTED' | 'REAUTH_REQUIRED' | 'ERROR'>().notNull().default('NOT_CONNECTED'),
  generation: integer('generation').notNull().default(0),
  checkedAt: utc('checked_at'), checkStatus: varchar('check_status', { length: 30 }), checkLatencyMs: integer('check_latency_ms'),
}, table => [
  uniqueIndex('connections_scope_id').on(table.workspaceId, table.id),
  uniqueIndex('connections_scope_channel').on(table.workspaceId, table.id, table.platform),
  uniqueIndex('connections_scope_transport').on(table.workspaceId, table.id, table.platform, table.transportMode),
  uniqueIndex('connections_external_identity').on(table.platform, table.externalAccountId).where(sql`${table.externalAccountId} IS NOT NULL`),
  check('connections_platform', sql`${table.platform} IN ('MERCADO_LIVRE','SHOPEE','AMAZON')`),
  check('connections_transport', sql`${table.transportMode} IN ('LOCAL_FIXTURE','OFFICIAL_TEST_USER')`),
  check('connections_state', sql`${table.state} IN ('ACTIVE','DISABLED') AND (${table.state} <> 'ACTIVE' OR ${table.externalAccountId} IS NOT NULL)`),
  check('connections_identity_nonempty', sql`${table.externalAccountId} IS NULL OR length(btrim(${table.externalAccountId})) > 0`),
  check('connections_credentials_state', sql`${table.credentialState} IN ('NOT_CONNECTED','CONNECTED','REAUTH_REQUIRED','ERROR') AND ${table.generation} >= 0`),
]);

/** Chave de configuração permitida pelo operador ou template gerenciado; URLs/segredos não vêm do navegador. */
export type ErpProviderKind = 'OPERATOR_EXTERNAL' | 'MANAGED_MOCK_TEMPLATE';
export const erpDestinations = pgTable('erp_destinations', {
  id: primaryId(), workspaceId: workspaceId(), configKey: varchar('config_key', { length: 120 }).notNull().unique(),
  endpointOrigin: varchar('endpoint_origin', { length: 200 }).unique(),
  providerKind: varchar('provider_kind', { length: 30 }).$type<ErpProviderKind>().notNull().default('OPERATOR_EXTERNAL'),
  state: varchar('state', { length: 20 }).$type<'ACTIVE' | 'DISABLED'>().notNull().default('DISABLED'),
  reconcileLeaseToken: uuid('reconcile_lease_token'),
  reconcileLeaseUntil: utc('reconcile_lease_until'),
  reconcileEpoch: integer('reconcile_epoch').notNull().default(0),
  createdAt: utc('created_at').defaultNow().notNull(),
}, table => [
  uniqueIndex('erp_destinations_scope_id').on(table.workspaceId, table.id),
  uniqueIndex('erp_destinations_one_active').on(table.workspaceId).where(sql`${table.state} = 'ACTIVE'`),
  check('erp_destinations_state', sql`${table.state} IN ('ACTIVE','DISABLED')`),
  check('erp_destinations_provider_kind', sql`${table.providerKind} IN ('OPERATOR_EXTERNAL','MANAGED_MOCK_TEMPLATE')`),
  check('erp_destinations_endpoint', sql`(${table.state} <> 'ACTIVE' OR ${table.endpointOrigin} IS NOT NULL) AND (${table.endpointOrigin} IS NULL OR ${table.endpointOrigin} ~ '^http://(127[.]0[.]0[.]1|[a-z][a-z0-9-]*):[0-9]{1,5}$')`),
  check('erp_destinations_reconcile_lease_pair', sql`(${table.reconcileLeaseToken} IS NULL) = (${table.reconcileLeaseUntil} IS NULL)`),
  check('erp_destinations_reconcile_epoch_nonnegative', sql`${table.reconcileEpoch} >= 0`),
]);

export const authSessions = pgTable('auth_sessions', {
  id: primaryId(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  issuedAt: utc('issued_at').notNull(),
  expiresAt: utc('expires_at').notNull(),
  revokedAt: utc('revoked_at'),
}, table => [
  index('auth_sessions_user_idx').on(table.userId),
  index('auth_sessions_expiry_idx').on(table.expiresAt),
  check('auth_sessions_expiry_valid', sql`${table.expiresAt} > ${table.issuedAt}`),
]);

/** Authenticated ciphertext only; key material lives outside PostgreSQL. */
export const connectionCredentials = pgTable('connection_credentials', {
  connectionId: uuid('connection_id').primaryKey(), workspaceId: workspaceId(),
  appId: varchar('app_id', { length: 100 }).notNull(), envelope: text('envelope').notNull(),
  revision: integer('revision').notNull().default(1),
  phase: varchar('phase', { length: 20 }).$type<'READY' | 'ROTATING'>().notNull().default('READY'),
  leaseToken: uuid('lease_token'), leaseUntil: utc('lease_until'), updatedAt: utc('updated_at').defaultNow().notNull(),
}, table => [
  foreignKey({ columns: [table.workspaceId, table.connectionId], foreignColumns: [connections.workspaceId, connections.id], name: 'credentials_connection_scope' }).onDelete('cascade'),
  check('credentials_revision_phase', sql`${table.revision} > 0 AND ${table.phase} IN ('READY','ROTATING')`),
]);

export const connectionAuthorizations = pgTable('connection_authorizations', {
  id: primaryId(), workspaceId: workspaceId(), connectionId: uuid('connection_id').notNull(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  sessionId: uuid('session_id').notNull().references(() => authSessions.id, { onDelete: 'cascade' }),
  generation: integer('generation').notNull(), stateHash: varchar('state_hash', { length: 64 }).notNull().unique(),
  envelope: text('envelope'), status: varchar('status', { length: 20 }).$type<'STARTED' | 'EXCHANGING' | 'PENDING' | 'CONFIRMED' | 'FAILED'>().notNull().default('STARTED'),
  expiresAt: utc('expires_at').notNull(), createdAt: utc('created_at').defaultNow().notNull(),
}, table => [
  foreignKey({ columns: [table.workspaceId, table.connectionId], foreignColumns: [connections.workspaceId, connections.id], name: 'authorization_connection_scope' }).onDelete('cascade'),
  index('authorization_session_connection').on(table.sessionId, table.connectionId),
  check('authorization_status', sql`${table.status} IN ('STARTED','EXCHANGING','PENDING','CONFIRMED','FAILED')`),
]);

export const connectionImports = pgTable('connection_imports', {
  connectionId: uuid('connection_id').primaryKey(), workspaceId: workspaceId(),
  sourceDigest: varchar('source_digest', { length: 64 }).notNull().unique(),
  verificationReference: varchar('verification_reference', { length: 200 }).notNull(), importedAt: utc('imported_at').defaultNow().notNull(),
}, table => [foreignKey({ columns: [table.workspaceId, table.connectionId], foreignColumns: [connections.workspaceId, connections.id], name: 'import_connection_scope' }).onDelete('cascade')]);

export const products = pgTable('products', {
  id: primaryId(),
  workspaceId: workspaceId(),
  sku: varchar('sku', { length: 100 }).notNull(),
  title: text('title').notNull(),
  status: varchar('status', { length: 20 }).$type<ProductStatus>().notNull().default('ACTIVE'),
  description: text('description'),
  imageUrl: varchar('image_url', { length: 1000 }),
  variantGroup: varchar('variant_group', { length: 120 }),
  variantLabel: varchar('variant_label', { length: 120 }),
  basePriceCents: integer('base_price_cents').notNull(),
  currentStock: integer('current_stock').notNull().default(0),
  reservedStock: integer('reserved_stock').notNull().default(0),
  safetyStock: integer('safety_stock').notNull().default(2),
  revision: integer('revision').notNull().default(1),
  archivedAt: utc('archived_at'),
  provenanceSource: varchar('provenance_source', { length: 30 }).$type<CatalogProvenanceSource>().notNull().default('HUB_MANUAL'),
  provenanceConnectionId: uuid('provenance_connection_id'),
  provenanceErpDestinationId: uuid('provenance_erp_destination_id'),
  provenanceExternalRef: varchar('provenance_external_ref', { length: 150 }),
  provenanceRecordedAt: utc('provenance_recorded_at').defaultNow().notNull(),
  lastImportedRemoteRevision: varchar('last_imported_remote_revision', { length: 64 }),
  lastImportedProductRevision: integer('last_imported_product_revision'),
  createdAt: utc('created_at').defaultNow().notNull(),
  updatedAt: utc('updated_at').defaultNow().notNull(),
}, (table) => [
  uniqueIndex('products_scope_id').on(table.workspaceId, table.id),
  uniqueIndex('products_workspace_sku').on(table.workspaceId, table.sku),
  index('products_workspace_status_idx').on(table.workspaceId, table.status, table.sku),
  foreignKey({ columns: [table.workspaceId, table.provenanceConnectionId], foreignColumns: [connections.workspaceId, connections.id], name: 'products_provenance_connection_scope' }),
  foreignKey({ columns: [table.workspaceId, table.provenanceErpDestinationId], foreignColumns: [erpDestinations.workspaceId, erpDestinations.id], name: 'products_provenance_erp_scope' }),
  check('products_price_nonnegative', sql`${table.basePriceCents} >= 0`),
  check('products_stock_nonnegative', sql`${table.currentStock} >= 0 AND ${table.reservedStock} >= 0 AND ${table.safetyStock} >= 0`),
  check('products_status_valid', sql`${table.status} IN ('DRAFT', 'ACTIVE', 'ARCHIVED')`),
  check('products_revision_positive', sql`${table.revision} >= 1`),
  check('products_last_imported_revision_positive', sql`${table.lastImportedProductRevision} IS NULL OR ${table.lastImportedProductRevision} >= 1`),
  check('products_archived_at_pair', sql`(${table.status} = 'ARCHIVED' AND ${table.archivedAt} IS NOT NULL) OR (${table.status} <> 'ARCHIVED' AND ${table.archivedAt} IS NULL)`),
  check('products_provenance_valid', sql`(${table.provenanceSource} = 'HUB_MANUAL' AND ${table.provenanceConnectionId} IS NULL AND ${table.provenanceErpDestinationId} IS NULL) OR (${table.provenanceSource} = 'CONNECTION' AND ${table.provenanceConnectionId} IS NOT NULL AND ${table.provenanceErpDestinationId} IS NULL) OR (${table.provenanceSource} = 'ERP' AND ${table.provenanceErpDestinationId} IS NOT NULL AND ${table.provenanceConnectionId} IS NULL)`),
]);

export const spokeMappings = pgTable('spoke_mappings', {
  id: primaryId(),
  workspaceId: workspaceId(), connectionId: uuid('connection_id').notNull(),
  productId: uuid('product_id').notNull(),
  marketplace: varchar('marketplace', { length: 30 }).$type<Exclude<MarketplaceSource, 'MANUAL'>>().notNull(),
  externalItemId: varchar('external_item_id', { length: 150 }).notNull(),
  externalVariantId: varchar('external_variant_id', { length: 100 }).notNull().default(''),
  externalSku: varchar('external_sku', { length: 150 }),
  syncEnabled: varchar('sync_enabled', { length: 1 }).$type<'Y' | 'N'>().default('Y').notNull(),
  provenanceSource: varchar('provenance_source', { length: 30 }).$type<CatalogProvenanceSource>().notNull().default('HUB_MANUAL'),
  lastSyncedAt: utc('last_synced_at'),
  lastSyncError: varchar('last_sync_error', { length: 100 }),
  lastSyncQuantity: integer('last_sync_quantity'),
  createdAt: utc('created_at').defaultNow().notNull(),
  updatedAt: utc('updated_at').defaultNow().notNull(),
}, (table) => [
  uniqueIndex('spoke_mappings_scope_id').on(table.workspaceId, table.id),
  uniqueIndex('marketplace_item_idx').on(table.workspaceId, table.connectionId, table.externalItemId, table.externalVariantId),
  foreignKey({ columns: [table.workspaceId, table.productId], foreignColumns: [products.workspaceId, products.id], name: 'mapping_product_scope' }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.connectionId, table.marketplace], foreignColumns: [connections.workspaceId, connections.id, connections.platform], name: 'mapping_connection_scope' }),
  index('spoke_mappings_product_idx').on(table.productId),
  check('spoke_mappings_marketplace_valid', sql`${table.marketplace} IN ('MERCADO_LIVRE', 'SHOPEE', 'AMAZON')`),
  check('spoke_mappings_sync_enabled_valid', sql`${table.syncEnabled} IN ('Y', 'N')`),
  check('spoke_mappings_provenance_valid', sql`${table.provenanceSource} IN ('HUB_MANUAL', 'CONNECTION', 'ERP')`),
]);

export const canonicalOrders = pgTable('canonical_orders', {
  id: primaryId(),
  workspaceId: workspaceId(), connectionId: uuid('connection_id'),
  source: varchar('source', { length: 30 }).$type<MarketplaceSource>().notNull(),
  externalOrderId: varchar('external_order_id', { length: 100 }).notNull(),
  status: varchar('status', { length: 30 }).$type<CanonicalOrderStatus>().notNull(),
  totalAmountCents: integer('total_amount_cents').notNull(),
  customerPayload: jsonb('customer_payload').$type<CanonicalOrder['customer']>().notNull(),
  shippingPayload: jsonb('shipping_payload').$type<CanonicalOrder['shippingAddress']>().notNull(),
  itemsPayload: jsonb('items_payload').$type<CanonicalOrder['items']>().notNull(),
  rawPayload: jsonb('raw_payload').$type<JsonValue>().notNull(),
  createdAt: utc('created_at').defaultNow().notNull(),
}, (table) => [
  uniqueIndex('orders_scope_id').on(table.workspaceId, table.id),
  uniqueIndex('orders_scope_connection_id').on(table.workspaceId, table.connectionId, table.id),
  uniqueIndex('source_order_idx').on(table.workspaceId, table.connectionId, table.externalOrderId).where(sql`${table.connectionId} IS NOT NULL`),
  uniqueIndex('manual_order_idx').on(table.workspaceId, table.externalOrderId).where(sql`${table.source} = 'MANUAL' AND ${table.connectionId} IS NULL`),
  check('order_connection_origin', sql`(${table.source} = 'MANUAL' AND ${table.connectionId} IS NULL) OR (${table.source} <> 'MANUAL' AND ${table.connectionId} IS NOT NULL)`),
  foreignKey({ columns: [table.workspaceId, table.connectionId, table.source], foreignColumns: [connections.workspaceId, connections.id, connections.platform], name: 'order_connection_scope' }),
  check('canonical_orders_total_nonnegative', sql`${table.totalAmountCents} >= 0`),
  check('canonical_orders_source_valid', sql`${table.source} IN ('MERCADO_LIVRE', 'SHOPEE', 'AMAZON', 'MANUAL')`),
  check('canonical_orders_status_valid', sql`${table.status} IN ('PENDING', 'PAID', 'INVOICED', 'SHIPPED', 'DELIVERED', 'CANCELLED')`),
  check('canonical_orders_items_nonempty', sql`jsonb_typeof(${table.itemsPayload}) = 'array' AND jsonb_array_length(${table.itemsPayload}) > 0`),
]);

export const inventoryLedger = pgTable('inventory_ledger', {
  id: primaryId(),
  workspaceId: workspaceId(), erpDestinationId: uuid('erp_destination_id'),
  productId: uuid('product_id').notNull(),
  orderId: uuid('order_id'),
  actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
  delta: integer('delta').notNull(),
  reason: varchar('reason', { length: 50 }).$type<StockMovementReason>().notNull(),
  availableAfter: integer('available_after').notNull(),
  note: varchar('note', { length: 200 }),
  timestamp: utc('timestamp').defaultNow().notNull(),
}, (table) => [
  foreignKey({ columns: [table.workspaceId, table.productId], foreignColumns: [products.workspaceId, products.id], name: 'ledger_product_scope' }),
  foreignKey({ columns: [table.workspaceId, table.orderId], foreignColumns: [canonicalOrders.workspaceId, canonicalOrders.id], name: 'ledger_order_scope' }),
  foreignKey({ columns: [table.workspaceId, table.erpDestinationId], foreignColumns: [erpDestinations.workspaceId, erpDestinations.id], name: 'ledger_erp_scope' }),
  index('inventory_ledger_product_timestamp_idx').on(table.productId, table.timestamp),
  index('inventory_ledger_order_idx').on(table.orderId),
  check('inventory_ledger_available_nonnegative', sql`${table.availableAfter} >= 0`),
  check('inventory_ledger_reason_valid', sql`${table.reason} IN ('INITIAL_BASELINE', 'SALE', 'CANCELLATION', 'ERP_SYNC', 'MANUAL_ADJUST', 'FULFILLMENT')`),
]);

/** Fila durável e snapshot por notificação. JSON integral é privado; consultas usam projeções. */
export const pipelineJobs = pgTable('pipeline_jobs', {
  workspaceId: workspaceId(), connectionId: uuid('connection_id').notNull(), erpDestinationId: uuid('erp_destination_id').notNull(),
  id: primaryId(), source: varchar('source', { length: 30 }).$type<Exclude<MarketplaceSource, 'MANUAL'>>().notNull(),
  transportMode: varchar('transport_mode', { length: 30 }).$type<'OFFICIAL_TEST_USER' | 'LOCAL_FIXTURE'>().notNull().default('OFFICIAL_TEST_USER'),
  externalOrderId: varchar('external_order_id', { length: 100 }).notNull(),
  fingerprint: varchar('fingerprint', { length: 64 }).notNull(),
  receiptCount: integer('receipt_count').notNull().default(1),
  orderId: uuid('order_id'),
  state: varchar('state', { length: 20 }).$type<'QUEUED' | 'PROCESSING' | 'SUCCEEDED' | 'FAILED'>().notNull().default('QUEUED'),
  outcome: varchar('outcome', { length: 30 }).$type<'CREATED' | 'DUPLICATE' | 'CANCELLED' | 'REJECTED' | 'FAILED'>(),
  errorCode: varchar('error_code', { length: 100 }), leaseUntil: utc('lease_until'), leaseToken: uuid('lease_token'),
  rawSnapshot: jsonb('raw_snapshot').$type<JsonValue>(), canonicalSnapshot: jsonb('canonical_snapshot').$type<JsonValue>(),
  erpSnapshot: jsonb('erp_snapshot').$type<JsonValue>(),
  timings: jsonb('timings').$type<Record<string, number>>(),
  createdAt: utc('created_at').defaultNow().notNull(), finishedAt: utc('finished_at'),
}, table => [
  index('pipeline_jobs_state_idx').on(table.workspaceId, table.connectionId, table.source, table.transportMode, table.state, table.createdAt),
  uniqueIndex('jobs_fingerprint_scope').on(table.workspaceId, table.connectionId, table.transportMode, table.fingerprint),
  foreignKey({ columns: [table.workspaceId, table.connectionId, table.source], foreignColumns: [connections.workspaceId, connections.id, connections.platform], name: 'job_connection_scope' }),
  foreignKey({ columns: [table.workspaceId, table.connectionId, table.orderId], foreignColumns: [canonicalOrders.workspaceId, canonicalOrders.connectionId, canonicalOrders.id], name: 'job_order_scope' }),
  foreignKey({ columns: [table.workspaceId, table.erpDestinationId], foreignColumns: [erpDestinations.workspaceId, erpDestinations.id], name: 'job_erp_scope' }),
]);

export const erpDispatches = pgTable('erp_dispatches', {
  workspaceId: workspaceId(), erpDestinationId: uuid('erp_destination_id').notNull(),
  externalIdempotencyKey: varchar('external_idempotency_key', { length: 300 }).notNull(),
  orderId: uuid('order_id').primaryKey(),
  state: varchar('state', { length: 20 }).$type<'PENDING' | 'PROCESSING' | 'CONFIRMED' | 'EXHAUSTED' | 'FAILED'>().notNull().default('PENDING'),
  payload: jsonb('payload').$type<JsonValue>().notNull(),
  attempts: integer('attempts').notNull().default(0), protocol: varchar('protocol', { length: 250 }),
  leaseUntil: utc('lease_until'), errorCode: varchar('error_code', { length: 100 }),
  createdAt: utc('created_at').defaultNow().notNull(), confirmedAt: utc('confirmed_at'),
}, table => [
  uniqueIndex('dispatch_scope_id').on(table.workspaceId, table.erpDestinationId, table.orderId),
  uniqueIndex('dispatch_external_key').on(table.erpDestinationId, table.externalIdempotencyKey),
  foreignKey({ columns: [table.workspaceId, table.orderId], foreignColumns: [canonicalOrders.workspaceId, canonicalOrders.id], name: 'dispatch_order_scope' }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.erpDestinationId], foreignColumns: [erpDestinations.workspaceId, erpDestinations.id], name: 'dispatch_erp_scope' }),
  check('erp_dispatch_attempts_budget', sql`${table.attempts} >= 0 AND ${table.attempts} <= 3`),
  check('dispatch_payload_key', sql`${table.payload} ? 'codigo_pedido' AND jsonb_typeof(${table.payload}->'codigo_pedido') = 'string' AND ${table.payload}->>'codigo_pedido' = ${table.externalIdempotencyKey}`),
]);

export const erpAttempts = pgTable('erp_attempts', {
  workspaceId: workspaceId(), erpDestinationId: uuid('erp_destination_id').notNull(),
  id: primaryId(), orderId: uuid('order_id').notNull(),
  ordinal: integer('ordinal').notNull(), httpStatus: integer('http_status'),
  outcome: varchar('outcome', { length: 30 }).notNull().default('STARTED'), durationMs: integer('duration_ms'),
  startedAt: utc('started_at').defaultNow().notNull(), finishedAt: utc('finished_at'),
}, table => [
  foreignKey({ columns: [table.workspaceId, table.erpDestinationId, table.orderId], foreignColumns: [erpDispatches.workspaceId, erpDispatches.erpDestinationId, erpDispatches.orderId], name: 'attempt_dispatch_scope' }).onDelete('cascade'),
  uniqueIndex('erp_attempt_ordinal_idx').on(table.orderId, table.ordinal), check('erp_attempt_ordinal_range', sql`${table.ordinal} BETWEEN 1 AND 3`),
]);

/** Explicit operator attestation; no automatic assignment during registration. */
export const legacyClaims = pgTable('legacy_claims', {
  id: primaryId(), workspaceId: workspaceId().unique(),
  ownerId: uuid('owner_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  replacedEmptyWorkspaceId: uuid('replaced_empty_workspace_id').notNull(),
  verificationReference: varchar('verification_reference', { length: 200 }).notNull(),
  claimedAt: utc('claimed_at').defaultNow().notNull(),
}, table => [check('legacy_claim_verification_nonempty', sql`length(btrim(${table.verificationReference})) >= 8`)]);

/** Preferência de referência principal e política de autoridade de estoque físico por negócio. */
export const workspaceCatalogSettings = pgTable('workspace_catalog_settings', {
  workspaceId: uuid('workspace_id').primaryKey().references(() => workspaces.id, { onDelete: 'cascade' }),
  primarySourceKind: varchar('primary_source_kind', { length: 20 }).$type<PrimaryReferenceKind>(),
  primaryConnectionId: uuid('primary_connection_id'),
  primaryErpDestinationId: uuid('primary_erp_destination_id'),
  primarySelectionPending: varchar('primary_selection_pending', { length: 1 }).$type<'Y' | 'N'>().notNull().default('N'),
  primaryPendingReason: varchar('primary_pending_reason', { length: 60 }),
  stockAuthority: varchar('stock_authority', { length: 20 }).$type<StockAuthorityPolicy>().notNull().default('HUB'),
  revision: integer('revision').notNull().default(1),
  updatedAt: utc('updated_at').defaultNow().notNull(),
  updatedByUserId: uuid('updated_by_user_id').references(() => users.id, { onDelete: 'set null' }),
}, table => [
  foreignKey({ columns: [table.workspaceId, table.primaryConnectionId], foreignColumns: [connections.workspaceId, connections.id], name: 'workspace_settings_primary_connection_scope' }),
  foreignKey({ columns: [table.workspaceId, table.primaryErpDestinationId], foreignColumns: [erpDestinations.workspaceId, erpDestinations.id], name: 'workspace_settings_primary_erp_scope' }),
  check('workspace_settings_primary_pair', sql`(${table.primarySourceKind} IS NULL AND ${table.primaryConnectionId} IS NULL AND ${table.primaryErpDestinationId} IS NULL) OR (${table.primarySourceKind} = 'CONNECTION' AND ${table.primaryConnectionId} IS NOT NULL AND ${table.primaryErpDestinationId} IS NULL) OR (${table.primarySourceKind} = 'ERP' AND ${table.primaryErpDestinationId} IS NOT NULL AND ${table.primaryConnectionId} IS NULL)`),
  check('workspace_settings_pending_valid', sql`${table.primarySelectionPending} IN ('Y', 'N')`),
  check('workspace_settings_stock_authority_valid', sql`${table.stockAuthority} IN ('HUB', 'ERP')`),
  check('workspace_settings_revision_positive', sql`${table.revision} >= 1`),
]);

export type WorkspacePreferenceEventType = 'PRIMARY_SET' | 'PRIMARY_CLEARED' | 'PRIMARY_INVALIDATED' | 'STOCK_AUTHORITY_CHANGED';

/** Trilha auditável imutável das alterações de referência principal e autoridade de estoque. */
export const workspacePreferenceEvents = pgTable('workspace_preference_events', {
  id: primaryId(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  eventType: varchar('event_type', { length: 40 }).$type<WorkspacePreferenceEventType>().notNull(),
  actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
  previousPrimaryKind: varchar('previous_primary_kind', { length: 20 }).$type<PrimaryReferenceKind>(),
  previousPrimaryId: uuid('previous_primary_id'),
  nextPrimaryKind: varchar('next_primary_kind', { length: 20 }).$type<PrimaryReferenceKind>(),
  nextPrimaryId: uuid('next_primary_id'),
  previousStockAuthority: varchar('previous_stock_authority', { length: 20 }).$type<StockAuthorityPolicy>(),
  nextStockAuthority: varchar('next_stock_authority', { length: 20 }).$type<StockAuthorityPolicy>(),
  reason: varchar('reason', { length: 200 }),
  createdAt: utc('created_at').defaultNow().notNull(),
}, table => [
  index('workspace_pref_events_workspace_time_idx').on(table.workspaceId, table.createdAt),
  check('workspace_pref_events_type_valid', sql`${table.eventType} IN ('PRIMARY_SET', 'PRIMARY_CLEARED', 'PRIMARY_INVALIDATED', 'STOCK_AUTHORITY_CHANGED')`),
]);

/** Operações rastreáveis e retomáveis de importação de catálogo (separadas da fila de pedidos pipeline_jobs). */
export const catalogImportJobs = pgTable('catalog_import_jobs', {
  id: primaryId(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  idempotencyKey: varchar('idempotency_key', { length: 120 }).notNull(),
  sourceKind: varchar('source_kind', { length: 20 }).$type<ExternalCatalogSourceKind>().notNull(),
  connectionId: uuid('connection_id'),
  erpDestinationId: uuid('erp_destination_id'),
  mode: varchar('mode', { length: 20 }).$type<CatalogImportJobMode>().notNull(),
  status: varchar('status', { length: 30 }).$type<CatalogImportJobStatus>().notNull().default('RUNNING'),
  actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
  applyInitialStock: varchar('apply_initial_stock', { length: 1 }).$type<'Y' | 'N'>().notNull().default('N'),
  nextCursor: text('next_cursor'),
  maxItems: integer('max_items').notNull().default(200),
  totalDiscovered: integer('total_discovered').notNull().default(0),
  eligibleCount: integer('eligible_count').notNull().default(0),
  createdCount: integer('created_count').notNull().default(0),
  linkedCount: integer('linked_count').notNull().default(0),
  updatedCount: integer('updated_count').notNull().default(0),
  skippedCount: integer('skipped_count').notNull().default(0),
  conflictCount: integer('conflict_count').notNull().default(0),
  failedCount: integer('failed_count').notNull().default(0),
  errorCode: varchar('error_code', { length: 100 }),
  createdAt: utc('created_at').defaultNow().notNull(),
  updatedAt: utc('updated_at').defaultNow().notNull(),
  finishedAt: utc('finished_at'),
}, table => [
  uniqueIndex('catalog_import_jobs_workspace_idempotency').on(table.workspaceId, table.idempotencyKey),
  index('catalog_import_jobs_workspace_created_idx').on(table.workspaceId, table.createdAt),
  foreignKey({ columns: [table.workspaceId, table.connectionId], foreignColumns: [connections.workspaceId, connections.id], name: 'catalog_import_connection_scope' }),
  foreignKey({ columns: [table.workspaceId, table.erpDestinationId], foreignColumns: [erpDestinations.workspaceId, erpDestinations.id], name: 'catalog_import_erp_scope' }),
  check('catalog_import_source_pair', sql`(${table.sourceKind} = 'CONNECTION' AND ${table.connectionId} IS NOT NULL AND ${table.erpDestinationId} IS NULL) OR (${table.sourceKind} = 'ERP' AND ${table.erpDestinationId} IS NOT NULL AND ${table.connectionId} IS NULL)`),
  check('catalog_import_mode_valid', sql`${table.mode} IN ('SELECTED', 'ALL')`),
  check('catalog_import_status_valid', sql`${table.status} IN ('RUNNING', 'COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED')`),
  check('catalog_import_apply_stock_valid', sql`${table.applyInitialStock} IN ('Y', 'N')`),
  check('catalog_import_counts_nonnegative', sql`${table.maxItems} BETWEEN 1 AND 1000 AND ${table.totalDiscovered} >= 0 AND ${table.eligibleCount} >= 0 AND ${table.createdCount} >= 0 AND ${table.linkedCount} >= 0 AND ${table.updatedCount} >= 0 AND ${table.skippedCount} >= 0 AND ${table.conflictCount} >= 0 AND ${table.failedCount} >= 0`),
]);

/** Resultado persistido e idempotente por item/variação em cada job de importação de catálogo. */
export const catalogImportJobItems = pgTable('catalog_import_job_items', {
  id: primaryId(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  jobId: uuid('job_id').notNull().references(() => catalogImportJobs.id, { onDelete: 'cascade' }),
  externalItemId: varchar('external_item_id', { length: 150 }).notNull(),
  externalVariantId: varchar('external_variant_id', { length: 100 }).notNull().default(''),
  externalSku: varchar('external_sku', { length: 150 }),
  resolvedSku: varchar('resolved_sku', { length: 100 }),
  title: text('title').notNull(),
  remoteRevision: varchar('remote_revision', { length: 64 }).notNull(),
  plannedAction: varchar('planned_action', { length: 30 }).$type<CatalogImportPlanAction>().notNull(),
  outcome: varchar('outcome', { length: 20 }).$type<CatalogImportItemOutcome>().notNull().default('PENDING'),
  productId: uuid('product_id'),
  mappingId: uuid('mapping_id'),
  conflictCode: varchar('conflict_code', { length: 80 }),
  message: varchar('message', { length: 240 }),
  createdAt: utc('created_at').defaultNow().notNull(),
  updatedAt: utc('updated_at').defaultNow().notNull(),
}, table => [
  uniqueIndex('catalog_import_item_unique').on(table.jobId, table.externalItemId, table.externalVariantId),
  index('catalog_import_items_workspace_job_idx').on(table.workspaceId, table.jobId),
  foreignKey({ columns: [table.workspaceId, table.productId], foreignColumns: [products.workspaceId, products.id], name: 'catalog_import_item_product_scope' }),
  check('catalog_import_item_action_valid', sql`${table.plannedAction} IN ('CREATE', 'LINK_EXISTING', 'UPDATE_ALLOWED', 'SKIP_IDENTICAL', 'CONFLICT')`),
  check('catalog_import_item_outcome_valid', sql`${table.outcome} IN ('PENDING', 'CREATED', 'LINKED', 'UPDATED', 'SKIPPED', 'CONFLICT', 'FAILED')`),
]);

/** Configuração, consentimento, overrides por canal e estado de sincronização por produto e destino. */
export const catalogDestinationConfigs = pgTable('catalog_destination_configs', {
  id: primaryId(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  productId: uuid('product_id').notNull(),
  destinationKind: varchar('destination_kind', { length: 20 }).$type<CatalogDestinationKind>().notNull(),
  connectionId: uuid('connection_id'),
  erpDestinationId: uuid('erp_destination_id'),
  mappingId: uuid('mapping_id'),
  externalItemId: varchar('external_item_id', { length: 150 }),
  externalVariantId: varchar('external_variant_id', { length: 100 }).notNull().default(''),
  externalStatus: varchar('external_status', { length: 30 }).$type<ExternalCatalogItemStatus>(),
  autoSyncCatalog: varchar('auto_sync_catalog', { length: 1 }).$type<'Y' | 'N'>().notNull().default('N'),
  autoSyncStock: varchar('auto_sync_stock', { length: 1 }).$type<'Y' | 'N'>().notNull().default('N'),
  consentRecordedAt: utc('consent_recorded_at'),
  consentActorUserId: uuid('consent_actor_user_id').references(() => users.id, { onDelete: 'set null' }),
  channelOverrides: jsonb('channel_overrides').$type<CatalogChannelOverrides>(),
  channelMetadata: jsonb('channel_metadata').$type<CatalogChannelMetadata>(),
  lastPublishedProductRevision: integer('last_published_product_revision'),
  pendingCatalogRevision: integer('pending_catalog_revision'),
  pendingStockRevision: integer('pending_stock_revision'),
  lastKnownRemoteRevision: varchar('last_known_remote_revision', { length: 64 }),
  lastEchoCorrelationId: varchar('last_echo_correlation_id', { length: 120 }),
  lastEchoAt: utc('last_echo_at'),
  lastEchoStock: integer('last_echo_stock'),
  lastOperationId: uuid('last_operation_id'),
  lastOperationStatus: varchar('last_operation_status', { length: 30 }).$type<CatalogSyncStatus>(),
  lastSafeAction: varchar('last_safe_action', { length: 30 }).$type<CatalogSyncSafeAction>(),
  lastSyncedAt: utc('last_synced_at'),
  lastErrorCode: varchar('last_error_code', { length: 100 }),
  lastErrorMessage: varchar('last_error_message', { length: 240 }),
  createdAt: utc('created_at').defaultNow().notNull(),
  updatedAt: utc('updated_at').defaultNow().notNull(),
}, table => [
  uniqueIndex('catalog_dest_cfg_connection_unique').on(table.workspaceId, table.productId, table.connectionId).where(sql`${table.connectionId} IS NOT NULL`),
  uniqueIndex('catalog_dest_cfg_erp_unique').on(table.workspaceId, table.productId, table.erpDestinationId).where(sql`${table.erpDestinationId} IS NOT NULL`),
  index('catalog_dest_cfg_product_idx').on(table.workspaceId, table.productId),
  foreignKey({ columns: [table.workspaceId, table.productId], foreignColumns: [products.workspaceId, products.id], name: 'catalog_dest_cfg_product_scope' }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.connectionId], foreignColumns: [connections.workspaceId, connections.id], name: 'catalog_dest_cfg_connection_scope' }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.erpDestinationId], foreignColumns: [erpDestinations.workspaceId, erpDestinations.id], name: 'catalog_dest_cfg_erp_scope' }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.mappingId], foreignColumns: [spokeMappings.workspaceId, spokeMappings.id], name: 'catalog_dest_cfg_mapping_scope' }).onDelete('cascade'),
  check('catalog_dest_cfg_pair', sql`(${table.destinationKind} = 'CONNECTION' AND ${table.connectionId} IS NOT NULL AND ${table.erpDestinationId} IS NULL) OR (${table.destinationKind} = 'ERP' AND ${table.erpDestinationId} IS NOT NULL AND ${table.connectionId} IS NULL)`),
  check('catalog_dest_cfg_flags', sql`${table.autoSyncCatalog} IN ('Y', 'N') AND ${table.autoSyncStock} IN ('Y', 'N')`),
  check('catalog_dest_cfg_rev', sql`${table.lastPublishedProductRevision} IS NULL OR ${table.lastPublishedProductRevision} >= 1`),
  check('catalog_dest_cfg_pending_revs', sql`(${table.pendingCatalogRevision} IS NULL OR ${table.pendingCatalogRevision} >= 1) AND (${table.pendingStockRevision} IS NULL OR ${table.pendingStockRevision} >= 1)`),
  check('catalog_dest_cfg_echo_stock', sql`${table.lastEchoStock} IS NULL OR ${table.lastEchoStock} >= 0`),
]);

/** Outbox durável e trilha auditável de publicação/sincronização de catálogo e saldo por destino (separada de pipeline_jobs). */
export const catalogSyncOperations = pgTable('catalog_sync_operations', {
  id: primaryId(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  idempotencyKey: varchar('idempotency_key', { length: 150 }).notNull(),
  productId: uuid('product_id').notNull(),
  destinationKind: varchar('destination_kind', { length: 20 }).$type<CatalogDestinationKind>().notNull(),
  connectionId: uuid('connection_id'),
  erpDestinationId: uuid('erp_destination_id'),
  connectionGeneration: integer('connection_generation'),
  operationType: varchar('operation_type', { length: 30 }).$type<CatalogSyncOperationType>().notNull(),
  productRevision: integer('product_revision').notNull(),
  status: varchar('status', { length: 30 }).$type<CatalogSyncStatus>().notNull().default('QUEUED'),
  safeAction: varchar('safe_action', { length: 30 }).$type<CatalogSyncSafeAction>().notNull().default('NONE'),
  payload: jsonb('payload').$type<JsonValue>().notNull(),
  resultSnapshot: jsonb('result_snapshot').$type<JsonValue>(),
  externalItemId: varchar('external_item_id', { length: 150 }),
  externalVariantId: varchar('external_variant_id', { length: 100 }).notNull().default(''),
  correlationId: varchar('correlation_id', { length: 120 }).notNull(),
  actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
  attempts: integer('attempts').notNull().default(0),
  leaseToken: uuid('lease_token'),
  leaseUntil: utc('lease_until'),
  errorCode: varchar('error_code', { length: 100 }),
  errorMessage: varchar('error_message', { length: 240 }),
  createdAt: utc('created_at').defaultNow().notNull(),
  updatedAt: utc('updated_at').defaultNow().notNull(),
  finishedAt: utc('finished_at'),
}, table => [
  uniqueIndex('catalog_sync_ops_workspace_idempotency').on(table.workspaceId, table.idempotencyKey),
  uniqueIndex('catalog_sync_ops_conn_processing_unique').on(table.workspaceId, table.productId, table.connectionId).where(sql`${table.status} = 'PROCESSING' AND ${table.connectionId} IS NOT NULL`),
  uniqueIndex('catalog_sync_ops_erp_processing_unique').on(table.workspaceId, table.productId, table.erpDestinationId).where(sql`${table.status} = 'PROCESSING' AND ${table.erpDestinationId} IS NOT NULL`),
  index('catalog_sync_ops_worker_idx').on(table.status, table.leaseUntil, table.createdAt),
  index('catalog_sync_ops_product_idx').on(table.workspaceId, table.productId, table.createdAt),
  foreignKey({ columns: [table.workspaceId, table.productId], foreignColumns: [products.workspaceId, products.id], name: 'catalog_sync_ops_product_scope' }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.connectionId], foreignColumns: [connections.workspaceId, connections.id], name: 'catalog_sync_ops_connection_scope' }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.erpDestinationId], foreignColumns: [erpDestinations.workspaceId, erpDestinations.id], name: 'catalog_sync_ops_erp_scope' }).onDelete('cascade'),
  check('catalog_sync_ops_dest_pair', sql`(${table.destinationKind} = 'CONNECTION' AND ${table.connectionId} IS NOT NULL AND ${table.erpDestinationId} IS NULL) OR (${table.destinationKind} = 'ERP' AND ${table.erpDestinationId} IS NOT NULL AND ${table.connectionId} IS NULL)`),
  check('catalog_sync_ops_type_valid', sql`${table.operationType} IN ('LINK_EXISTING', 'PUBLISH_NEW', 'UPDATE_CATALOG', 'SYNC_STOCK', 'RECONCILE_UNCERTAIN')`),
  check('catalog_sync_ops_status_valid', sql`${table.status} IN ('QUEUED', 'PROCESSING', 'APPLIED', 'REQUIRES_DATA', 'UNSUPPORTED', 'FAILED', 'UNCERTAIN', 'CONFLICT', 'SUPERSEDED')`),
  check('catalog_sync_ops_safe_action_valid', sql`${table.safeAction} IN ('NONE', 'RETRY', 'RECONCILE', 'FIX_DATA', 'REAUTH', 'RESOLVE_CONFLICT')`),
  check('catalog_sync_ops_rev_attempts', sql`${table.productRevision} >= 1 AND ${table.attempts} >= 0`),
  check('catalog_sync_ops_lease_pair', sql`(${table.leaseToken} IS NULL) = (${table.leaseUntil} IS NULL)`),
]);
