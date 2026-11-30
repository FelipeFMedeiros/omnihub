import { assertWorkspaceNotReconciling, requireDestination, requireWorkspace, type WorkspaceContext } from './context';
import type { CanonicalProduct, CanonicalStockMovement, ProductStatus } from '@omnihub/canonical-ir';
import {
  canonicalOrders,
  catalogDestinationConfigs,
  catalogSyncOperations,
  inventoryLedger,
  products,
  spokeMappings,
  workspaceCatalogSettings,
  type Database,
} from '@omnihub/database';
import { and, asc, desc, eq, inArray, or, sql, type SQL } from 'drizzle-orm';
import { HubError } from '../errors';
import { enqueueCatalogSyncIntentsInTx } from './catalog-sync.service';
import { inTransaction, sqlState, type Transaction } from './transaction';

const MAX_INTEGER = 2_147_483_647;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export interface StockRequest { readonly productId: string; readonly quantity: number }
export interface StockReservation extends StockRequest {
  readonly availableAfter: number;
  readonly remainingAvailable: number;
}
export type InventoryProduct = CanonicalProduct & {
  readonly availableStock: number;
  readonly mappingsCount: number;
  readonly activeSyncMappingsCount: number;
};
export type InventoryStatusFilter = 'ALL' | 'OPEN' | 'ACTIVE' | 'DRAFT' | 'ARCHIVED';

export interface CreateProductInput {
  readonly sku: string;
  readonly title: string;
  readonly basePriceCents: number;
  readonly initialStock?: number;
  readonly safetyStock?: number;
  readonly status?: 'DRAFT' | 'ACTIVE';
  readonly description?: string | null;
  readonly imageUrl?: string | null;
  readonly variantGroup?: string | null;
  readonly variantLabel?: string | null;
}

export interface UpdateProductInput {
  readonly expectedRevision: number;
  readonly sku?: string;
  readonly title?: string;
  readonly basePriceCents?: number;
  readonly safetyStock?: number;
  readonly status?: 'DRAFT' | 'ACTIVE';
  readonly description?: string | null;
  readonly imageUrl?: string | null;
  readonly variantGroup?: string | null;
  readonly variantLabel?: string | null;
}

export interface PhysicalStockAdjustmentInput {
  readonly movementId: string;
  readonly delta: number;
  readonly expectedRevision: number;
  readonly note?: string | null;
}

export interface ArchiveProductInput {
  readonly expectedRevision: number;
  readonly disableActiveSyncs?: boolean;
}

export interface RestoreProductInput {
  readonly expectedRevision: number;
  readonly status?: 'DRAFT' | 'ACTIVE';
}

function canonicalMovement(row: typeof inventoryLedger.$inferSelect, sku: string): CanonicalStockMovement {
  return {
    id: row.id,
    productId: row.productId,
    sku,
    orderId: row.orderId ?? undefined,
    delta: row.delta,
    reason: row.reason,
    availableAfter: row.availableAfter,
    note: row.note,
    timestamp: row.timestamp,
  };
}

function mapProduct(
  row: typeof products.$inferSelect,
  counts: { readonly mappingsCount: number; readonly activeSyncMappingsCount: number } = { mappingsCount: 0, activeSyncMappingsCount: 0 },
): InventoryProduct {
  return {
    id: row.id,
    sku: row.sku,
    title: row.title,
    status: row.status,
    description: row.description,
    imageUrl: row.imageUrl,
    variantGroup: row.variantGroup,
    variantLabel: row.variantLabel,
    basePriceCents: row.basePriceCents,
    currentStock: row.currentStock,
    reservedStock: row.reservedStock,
    safetyStock: row.safetyStock,
    revision: row.revision,
    archivedAt: row.archivedAt,
    provenance: {
      source: row.provenanceSource,
      sourceId: row.provenanceConnectionId ?? row.provenanceErpDestinationId ?? null,
      externalRef: row.provenanceExternalRef,
      recordedAt: row.provenanceRecordedAt,
    },
    updatedAt: row.updatedAt,
    availableStock: Math.max(0, row.currentStock - row.reservedStock - row.safetyStock),
    mappingsCount: counts.mappingsCount,
    activeSyncMappingsCount: counts.activeSyncMappingsCount,
  };
}

function pagination(limit: number, offset: number) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(offset) || offset < 0 || offset > MAX_INTEGER) {
    throw new HubError(422, 'INVALID_PAGINATION', 'Use limit entre 1 e 100 e offset inteiro não negativo.');
  }
}

function normalizeSku(raw: string): string {
  const value = raw.trim();
  if (!value || value.length > 100 || CONTROL_CHARS.test(value) || /\s/.test(value)) {
    throw new HubError(422, 'INVALID_PRODUCT_SKU', 'Informe um SKU entre 1 e 100 caracteres, sem espaços.');
  }
  return value;
}

function normalizeTitle(raw: string): string {
  const value = raw.trim();
  if (!value || value.length > 500 || CONTROL_CHARS.test(value)) {
    throw new HubError(422, 'INVALID_PRODUCT_TITLE', 'Informe um título entre 1 e 500 caracteres.');
  }
  return value;
}

function normalizeOptionalText(raw: string | null | undefined, max: number, code: string, label: string): string | null {
  if (raw == null) return null;
  const value = raw.trim();
  if (!value) return null;
  if (value.length > max) {
    throw new HubError(422, code, `${label} deve ter no máximo ${max} caracteres.`);
  }
  return value;
}

function normalizeOptionalImageUrl(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const value = raw.trim();
  if (!value) return null;
  if (value.length > 1000 || CONTROL_CHARS.test(value)) {
    throw new HubError(422, 'INVALID_IMAGE_URL', 'URL da imagem inválida ou longa demais.');
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new HubError(422, 'INVALID_IMAGE_URL', 'Informe uma URL http(s) válida para a imagem.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new HubError(422, 'INVALID_IMAGE_URL', 'A URL da imagem deve usar http(s) sem credenciais.');
  }
  return parsed.href;
}

function assertNonNegativeInteger(value: number, code: string, message: string) {
  if (!Number.isInteger(value) || value < 0 || value > MAX_INTEGER) {
    throw new HubError(422, code, message);
  }
}

function assertRevision(value: number) {
  if (!Number.isInteger(value) || value < 1 || value > MAX_INTEGER) {
    throw new HubError(422, 'INVALID_REVISION', 'Informe uma revisão inteira positiva.');
  }
}

function escapeLike(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

async function loadMappingCounts(
  dbOrTx: Database | Transaction,
  workspaceId: string,
  productIds: readonly string[],
): Promise<Map<string, { readonly mappingsCount: number; readonly activeSyncMappingsCount: number }>> {
  const result = new Map<string, { readonly mappingsCount: number; readonly activeSyncMappingsCount: number }>();
  if (productIds.length === 0) return result;
  const rows = await dbOrTx.select({
    productId: spokeMappings.productId,
    mappingsCount: sql<number>`count(*)::int`,
    activeSyncMappingsCount: sql<number>`count(*) filter (where ${spokeMappings.syncEnabled} = 'Y')::int`,
  }).from(spokeMappings)
    .where(and(eq(spokeMappings.workspaceId, workspaceId), inArray(spokeMappings.productId, [...productIds])))
    .groupBy(spokeMappings.productId);
  for (const row of rows) {
    result.set(row.productId, {
      mappingsCount: row.mappingsCount,
      activeSyncMappingsCount: row.activeSyncMappingsCount,
    });
  }
  return result;
}

export class InventoryService {
  constructor(private readonly db: Database, readonly context: WorkspaceContext & { readonly erpDestinationId?: string }) {}

  async reserveStock(productId: string, quantity: number, orderId: string, enforceSafetyStock = true): Promise<StockReservation> {
    const result = await inTransaction(this.db, (tx) =>
      this.reserveItems(tx, [{ productId, quantity }], orderId, enforceSafetyStock));
    const reservation = result[0];
    if (!reservation) throw new Error('Reserva não retornada.');
    return reservation;
  }

  /** Usa a transação do pedido: pedido, reservas e ledger compartilham o mesmo commit. */
  async reserveItems(
    tx: Transaction, requests: readonly StockRequest[], orderId: string, enforceSafetyStock = true,
  ): Promise<StockReservation[]> {
    await requireWorkspace(tx, this.context);
    await assertWorkspaceNotReconciling(tx, this.context);
    const grouped = new Map<string, number>();
    if (requests.length === 0) throw new HubError(422, 'INVALID_STOCK_QUANTITY', 'Informe ao menos um produto.');
    for (const request of requests) {
      const quantity = (grouped.get(request.productId) ?? 0) + request.quantity;
      if (!Number.isInteger(request.quantity) || request.quantity < 1 || quantity > MAX_INTEGER) {
        throw new HubError(422, 'INVALID_STOCK_QUANTITY', 'A quantidade deve ser um inteiro positivo suportado pelo banco.');
      }
      grouped.set(request.productId, quantity);
    }
    // Serializa reentradas do mesmo pedido, inclusive chamadas diretas a reserveStock.
    const [order] = await tx.select({ id: canonicalOrders.id, status: canonicalOrders.status }).from(canonicalOrders)
      .where(and(eq(canonicalOrders.workspaceId, this.context.workspaceId), eq(canonicalOrders.id, orderId))).for('update');
    if (!order) throw new HubError(404, 'CANONICAL_ORDER_NOT_FOUND', 'Pedido canônico não encontrado.');
    if (!['PENDING', 'PAID'].includes(order.status)) throw new HubError(409, 'ORDER_STATUS_NOT_RESERVABLE', 'O estado do pedido não permite reservas.');

    const existing = await tx.select({
      productId: inventoryLedger.productId, delta: inventoryLedger.delta,
      availableAfter: inventoryLedger.availableAfter, safetyStock: products.safetyStock,
    }).from(inventoryLedger).innerJoin(products, eq(products.id, inventoryLedger.productId))
      .where(and(eq(inventoryLedger.workspaceId, this.context.workspaceId), eq(inventoryLedger.orderId, orderId), eq(inventoryLedger.reason, 'SALE')));
    const reservations: StockReservation[] = [];
    // Comparação lexical explícita evita dependência de locale e deadlocks entre SKUs.
    for (const productId of [...grouped.keys()].sort()) {
      const quantity = grouped.get(productId)!;
      const previous = existing.find((entry) => entry.productId === productId);
      if (previous) {
        if (previous.delta !== -quantity) throw new HubError(409, 'RESERVATION_CONFLICT', 'O pedido já possui uma reserva com outra quantidade.');
        reservations.push({
          productId, quantity, availableAfter: previous.availableAfter,
          remainingAvailable: Math.max(0, previous.availableAfter - (enforceSafetyStock ? previous.safetyStock : 0)),
        });
        continue;
      }
      const safety = enforceSafetyStock ? sql`${products.safetyStock}` : sql`0`;
      const [updated] = await tx.update(products).set({
        reservedStock: sql`${products.reservedStock} + ${quantity}`,
        updatedAt: sql`now()`,
      }).where(and(eq(products.workspaceId, this.context.workspaceId), eq(products.id, productId),
        sql`(${products.currentStock} - ${products.reservedStock} - ${safety}) >= ${quantity}`,
      )).returning();
      if (!updated) throw new HubError(409, 'INSUFFICIENT_CANONICAL_STOCK', 'Estoque canônico insuficiente para concluir o pedido.');
      const availableAfter = updated.currentStock - updated.reservedStock;
      await tx.insert(inventoryLedger).values({ workspaceId: this.context.workspaceId, productId, orderId, delta: -quantity, reason: 'SALE', availableAfter });
      reservations.push({
        productId, quantity, availableAfter,
        remainingAvailable: Math.max(0, availableAfter - (enforceSafetyStock ? updated.safetyStock : 0)),
      });
    }
    return reservations;
  }

  /** Entrada física de ERP, deduplicada pelo UUID canônico da movimentação. */
  async restock(productId: string, quantity: number, movementId: string): Promise<CanonicalStockMovement> {
    if (!this.context.erpDestinationId) throw new HubError(422, 'ERP_DESTINATION_REQUIRED', 'Reposição exige destino ERP explícito.');
    await requireDestination(this.db, this.context, this.context.erpDestinationId);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_INTEGER) {
      throw new HubError(422, 'INVALID_STOCK_QUANTITY', 'A reposição deve ser um inteiro positivo suportado pelo banco.');
    }
    try {
      return await inTransaction(this.db, async (tx) => {
        await requireDestination(tx, this.context, this.context.erpDestinationId!);
        const [product] = await tx.select().from(products).where(and(eq(products.workspaceId, this.context.workspaceId), eq(products.id, productId))).for('update');
        if (!product) throw new HubError(404, 'CANONICAL_PRODUCT_NOT_FOUND', 'Produto canônico não encontrado.');
        const [previous] = await tx.select().from(inventoryLedger).where(and(eq(inventoryLedger.workspaceId, this.context.workspaceId), eq(inventoryLedger.id, movementId)));
        if (previous) {
          if (previous.productId !== productId || previous.delta !== quantity || previous.reason !== 'ERP_SYNC') {
            throw new HubError(409, 'STOCK_MOVEMENT_ID_CONFLICT', 'A movimentação já está associada a outra operação.');
          }
          if (previous.erpDestinationId !== this.context.erpDestinationId) throw new HubError(409, 'STOCK_MOVEMENT_ID_CONFLICT', 'Movimentação pertence a outro destino.');
          return canonicalMovement(previous, product.sku);
        }
        if (product.currentStock + quantity > MAX_INTEGER) throw new HubError(422, 'STOCK_LIMIT_EXCEEDED', 'A reposição excede o limite do banco.');
        const [updated] = await tx.update(products).set({
          currentStock: sql`${products.currentStock} + ${quantity}`, updatedAt: sql`now()`,
        }).where(and(eq(products.workspaceId, this.context.workspaceId), eq(products.id, productId))).returning();
        if (!updated) throw new Error('Produto não retornado após reposição.');
        const [movement] = await tx.insert(inventoryLedger).values({
          workspaceId: this.context.workspaceId, erpDestinationId: this.context.erpDestinationId, id: movementId, productId, delta: quantity, reason: 'ERP_SYNC',
          availableAfter: updated.currentStock - updated.reservedStock,
        }).returning();
        if (!movement) throw new Error('Movimentação não retornada após reposição.');
        return canonicalMovement(movement, product.sku);
      });
    } catch (error) {
      if (error instanceof HubError) throw error;
      // O mesmo UUID em produtos diferentes é resolvido pela PK; a operação perdedora faz rollback.
      if (sqlState(error) === '23505') throw new HubError(409, 'STOCK_MOVEMENT_ID_CONFLICT', 'Identificador de movimentação já utilizado.');
      throw error;
    }
  }

  async listInventory(
    limit = 50,
    offset = 0,
    filters?: { readonly q?: string; readonly status?: InventoryStatusFilter },
  ): Promise<{ data: InventoryProduct[]; limit: number; offset: number }> {
    await requireWorkspace(this.db, this.context);
    pagination(limit, offset);

    const conditions: SQL[] = [eq(products.workspaceId, this.context.workspaceId)];
    const status = filters?.status ?? 'ALL';
    if (status === 'OPEN') {
      conditions.push(inArray(products.status, ['DRAFT', 'ACTIVE']));
    } else if (status === 'ACTIVE' || status === 'DRAFT' || status === 'ARCHIVED') {
      conditions.push(eq(products.status, status));
    }

    const search = filters?.q?.trim();
    if (search) {
      const pattern = `%${escapeLike(search)}%`;
      conditions.push(or(
        sql`${products.sku} ILIKE ${pattern} ESCAPE '\\'`,
        sql`${products.title} ILIKE ${pattern} ESCAPE '\\'`,
        sql`COALESCE(${products.variantGroup}, '') ILIKE ${pattern} ESCAPE '\\'`,
      )!);
    }

    const rows = await this.db.select().from(products)
      .where(and(...conditions))
      .orderBy(asc(products.sku), asc(products.id))
      .limit(limit)
      .offset(offset);

    const counts = await loadMappingCounts(this.db, this.context.workspaceId, rows.map(r => r.id));
    return {
      data: rows.map(row => mapProduct(row, counts.get(row.id))),
      limit,
      offset,
    };
  }

  async getProductById(productId: string): Promise<InventoryProduct> {
    await requireWorkspace(this.db, this.context);
    if (!UUID_PATTERN.test(productId)) throw new HubError(422, 'INVALID_PRODUCT_ID', 'Identificador de produto inválido.');
    const [row] = await this.db.select().from(products)
      .where(and(eq(products.workspaceId, this.context.workspaceId), eq(products.id, productId)));
    if (!row) throw new HubError(404, 'CANONICAL_PRODUCT_NOT_FOUND', 'Produto canônico não encontrado.');
    const counts = await loadMappingCounts(this.db, this.context.workspaceId, [row.id]);
    return mapProduct(row, counts.get(row.id));
  }

  async getProductBySku(sku: string): Promise<InventoryProduct> {
    await requireWorkspace(this.db, this.context);
    const [row] = await this.db.select().from(products)
      .where(and(eq(products.workspaceId, this.context.workspaceId), eq(products.sku, sku)));
    if (!row) throw new HubError(404, 'CANONICAL_PRODUCT_NOT_FOUND', 'SKU canônico não encontrado.');
    const counts = await loadMappingCounts(this.db, this.context.workspaceId, [row.id]);
    return mapProduct(row, counts.get(row.id));
  }

  /** Cadastra produto canônico com linha de base auditada no ledger, sem publicação remota. */
  async createProduct(input: CreateProductInput, actorUserId: string | null = null): Promise<InventoryProduct> {
    const sku = normalizeSku(input.sku);
    const title = normalizeTitle(input.title);
    assertNonNegativeInteger(input.basePriceCents, 'INVALID_PRODUCT_PRICE', 'O preço base deve ser um inteiro não negativo em centavos.');
    const initialStock = input.initialStock ?? 0;
    const safetyStock = input.safetyStock ?? 0;
    assertNonNegativeInteger(initialStock, 'INVALID_STOCK_QUANTITY', 'O estoque físico inicial deve ser um inteiro não negativo.');
    assertNonNegativeInteger(safetyStock, 'INVALID_SAFETY_STOCK', 'A margem de segurança deve ser um inteiro não negativo.');
    const status: 'DRAFT' | 'ACTIVE' = input.status ?? 'ACTIVE';
    if (status !== 'DRAFT' && status !== 'ACTIVE') {
      throw new HubError(422, 'INVALID_PRODUCT_STATUS', 'Use DRAFT ou ACTIVE no cadastro.');
    }
    const description = normalizeOptionalText(input.description, 4000, 'INVALID_PRODUCT_DESCRIPTION', 'A descrição');
    const imageUrl = normalizeOptionalImageUrl(input.imageUrl);
    const variantGroup = normalizeOptionalText(input.variantGroup, 120, 'INVALID_VARIANT_GROUP', 'O grupo de variação');
    const variantLabel = normalizeOptionalText(input.variantLabel, 120, 'INVALID_VARIANT_LABEL', 'O rótulo de variação');

    try {
      const inserted = await inTransaction(this.db, async tx => {
        await requireWorkspace(tx, this.context);
        await assertWorkspaceNotReconciling(tx, this.context);
        const [product] = await tx.insert(products).values({
          workspaceId: this.context.workspaceId,
          sku,
          title,
          status,
          description,
          imageUrl,
          variantGroup,
          variantLabel,
          basePriceCents: input.basePriceCents,
          currentStock: initialStock,
          reservedStock: 0,
          safetyStock,
          revision: 1,
          archivedAt: null,
          provenanceSource: 'HUB_MANUAL',
          provenanceConnectionId: null,
          provenanceErpDestinationId: null,
          provenanceExternalRef: null,
        }).returning();
        if (!product) throw new Error('Falha ao inserir produto canônico.');

        await tx.insert(inventoryLedger).values({
          workspaceId: this.context.workspaceId,
          productId: product.id,
          orderId: null,
          erpDestinationId: null,
          actorUserId,
          delta: initialStock,
          reason: 'INITIAL_BASELINE',
          availableAfter: initialStock,
          note: 'Linha de base inicial no cadastro do produto',
        });

        return product;
      });
      return mapProduct(inserted, { mappingsCount: 0, activeSyncMappingsCount: 0 });
    } catch (error) {
      if (error instanceof HubError) throw error;
      if (sqlState(error) === '23505') {
        throw new HubError(409, 'DUPLICATE_CANONICAL_SKU', 'Já existe um produto cadastrado com este SKU neste negócio.');
      }
      throw error;
    }
  }

  /** Atualiza metadados com controle otimista de revisão; nunca altera físico ou reservado. */
  async updateProduct(productId: string, input: UpdateProductInput, actorUserId: string | null = null): Promise<InventoryProduct> {
    if (!UUID_PATTERN.test(productId)) throw new HubError(422, 'INVALID_PRODUCT_ID', 'Identificador de produto inválido.');
    assertRevision(input.expectedRevision);

    const nextSku = input.sku !== undefined ? normalizeSku(input.sku) : undefined;
    const nextTitle = input.title !== undefined ? normalizeTitle(input.title) : undefined;
    if (input.basePriceCents !== undefined) {
      assertNonNegativeInteger(input.basePriceCents, 'INVALID_PRODUCT_PRICE', 'O preço base deve ser um inteiro não negativo em centavos.');
    }
    if (input.safetyStock !== undefined) {
      assertNonNegativeInteger(input.safetyStock, 'INVALID_SAFETY_STOCK', 'A margem de segurança deve ser um inteiro não negativo.');
    }
    if (input.status !== undefined && input.status !== 'DRAFT' && input.status !== 'ACTIVE') {
      throw new HubError(422, 'INVALID_PRODUCT_STATUS', 'Use DRAFT ou ACTIVE na edição. Para arquivar, use a ação de arquivamento.');
    }
    const nextDescription = input.description !== undefined
      ? normalizeOptionalText(input.description, 4000, 'INVALID_PRODUCT_DESCRIPTION', 'A descrição')
      : undefined;
    const nextImageUrl = input.imageUrl !== undefined ? normalizeOptionalImageUrl(input.imageUrl) : undefined;
    const nextVariantGroup = input.variantGroup !== undefined
      ? normalizeOptionalText(input.variantGroup, 120, 'INVALID_VARIANT_GROUP', 'O grupo de variação')
      : undefined;
    const nextVariantLabel = input.variantLabel !== undefined
      ? normalizeOptionalText(input.variantLabel, 120, 'INVALID_VARIANT_LABEL', 'O rótulo de variação')
      : undefined;

    try {
      const result = await inTransaction(this.db, async tx => {
        await requireWorkspace(tx, this.context);
        await assertWorkspaceNotReconciling(tx, this.context);
        const [current] = await tx.select().from(products)
          .where(and(eq(products.workspaceId, this.context.workspaceId), eq(products.id, productId)))
          .for('update');
        if (!current) throw new HubError(404, 'CANONICAL_PRODUCT_NOT_FOUND', 'Produto canônico não encontrado.');
        if (current.status === 'ARCHIVED') {
          throw new HubError(409, 'PRODUCT_ARCHIVED', 'Produto arquivado não pode ser editado. Restaure-o antes de alterar.');
        }
        if (current.revision !== input.expectedRevision) {
          throw new HubError(409, 'CATALOG_REVISION_CONFLICT', 'Este produto foi alterado por outra operação. Atualize os dados antes de salvar novamente.');
        }

        if (nextSku !== undefined && nextSku !== current.sku) {
          const [mapping] = await tx.select({ id: spokeMappings.id }).from(spokeMappings)
            .where(and(eq(spokeMappings.workspaceId, this.context.workspaceId), eq(spokeMappings.productId, current.id)))
            .limit(1);
          const [orderRef] = await tx.select({ id: canonicalOrders.id }).from(canonicalOrders)
            .where(and(
              eq(canonicalOrders.workspaceId, this.context.workspaceId),
              sql`${canonicalOrders.itemsPayload} @> ${JSON.stringify([{ sku: current.sku }])}::jsonb`,
            ))
            .limit(1);
          if (current.status !== 'DRAFT' || mapping || orderRef) {
            throw new HubError(409, 'SKU_IMMUTABLE_IN_USE', 'O SKU só pode ser alterado enquanto o produto estiver em rascunho sem vínculos nem pedidos.');
          }
        }

        if (input.status === 'DRAFT' && current.status === 'ACTIVE') {
          if (current.reservedStock > 0) {
            throw new HubError(409, 'PRODUCT_HAS_ACTIVE_RESERVATIONS', 'Não é possível voltar para rascunho enquanto houver reservas ativas.');
          }
          const [activeSync] = await tx.select({ id: spokeMappings.id }).from(spokeMappings)
            .where(and(
              eq(spokeMappings.workspaceId, this.context.workspaceId),
              eq(spokeMappings.productId, current.id),
              eq(spokeMappings.syncEnabled, 'Y'),
            ))
            .limit(1);
          if (activeSync) {
            throw new HubError(409, 'PRODUCT_HAS_ACTIVE_CHANNEL_SYNCS', 'Desative a sincronização dos vínculos antes de mover o produto para rascunho.');
          }
        }

        const [updated] = await tx.update(products).set({
          sku: nextSku ?? current.sku,
          title: nextTitle ?? current.title,
          basePriceCents: input.basePriceCents ?? current.basePriceCents,
          safetyStock: input.safetyStock ?? current.safetyStock,
          status: input.status ?? current.status,
          description: nextDescription !== undefined ? nextDescription : current.description,
          imageUrl: nextImageUrl !== undefined ? nextImageUrl : current.imageUrl,
          variantGroup: nextVariantGroup !== undefined ? nextVariantGroup : current.variantGroup,
          variantLabel: nextVariantLabel !== undefined ? nextVariantLabel : current.variantLabel,
          revision: current.revision + 1,
          updatedAt: sql`now()`,
        }).where(and(
          eq(products.workspaceId, this.context.workspaceId),
          eq(products.id, productId),
          eq(products.revision, current.revision),
        )).returning();
        if (!updated) {
          throw new HubError(409, 'CATALOG_REVISION_CONFLICT', 'Conflito concorrente ao atualizar o produto.');
        }

        const catalogFieldsChanged =
          updated.title !== current.title ||
          updated.basePriceCents !== current.basePriceCents ||
          updated.description !== current.description ||
          updated.imageUrl !== current.imageUrl ||
          updated.status !== current.status;
        const availableStockChanged =
          updated.safetyStock !== current.safetyStock ||
          (current.status === 'DRAFT' && updated.status === 'ACTIVE');

        await enqueueCatalogSyncIntentsInTx(tx, {
          workspaceId: this.context.workspaceId,
          product: updated,
          actorUserId,
          catalogFieldsChanged,
          availableStockChanged,
        });

        const counts = await loadMappingCounts(tx, this.context.workspaceId, [updated.id]);
        return mapProduct(updated, counts.get(updated.id));
      });
      return result;
    } catch (error) {
      if (error instanceof HubError) throw error;
      if (sqlState(error) === '23505') {
        throw new HubError(409, 'DUPLICATE_CANONICAL_SKU', 'Já existe um produto cadastrado com este SKU neste negócio.');
      }
      throw error;
    }
  }

  /** Movimentação manual identificada e auditada de estoque físico; nunca altera saldo reservado. */
  async adjustPhysicalStock(
    productId: string,
    input: PhysicalStockAdjustmentInput,
    actorUserId: string | null = null,
  ): Promise<{ readonly product: InventoryProduct; readonly movement: CanonicalStockMovement; readonly idempotent: boolean }> {
    if (!UUID_PATTERN.test(productId)) throw new HubError(422, 'INVALID_PRODUCT_ID', 'Identificador de produto inválido.');
    if (!UUID_PATTERN.test(input.movementId)) throw new HubError(422, 'INVALID_MOVEMENT_ID', 'Informe um movementId UUID válido.');
    if (!Number.isInteger(input.delta) || input.delta === 0 || Math.abs(input.delta) > MAX_INTEGER) {
      throw new HubError(422, 'INVALID_STOCK_QUANTITY', 'Informe uma variação inteira diferente de zero.');
    }
    assertRevision(input.expectedRevision);
    const note = normalizeOptionalText(input.note, 200, 'INVALID_MOVEMENT_NOTE', 'A observação');

    try {
      return await inTransaction(this.db, async tx => {
        await requireWorkspace(tx, this.context);
        await assertWorkspaceNotReconciling(tx, this.context);

        const [settings] = await tx.select({ stockAuthority: workspaceCatalogSettings.stockAuthority })
          .from(workspaceCatalogSettings)
          .where(eq(workspaceCatalogSettings.workspaceId, this.context.workspaceId))
          .for('share');
        if (settings?.stockAuthority === 'ERP') {
          throw new HubError(
            409,
            'STOCK_AUTHORITY_ERP_MANAGED',
            'A origem do estoque físico está configurada no ERP. Envie ajustes pelo ERP ou altere a política para o Hub quando não houver pendências.',
          );
        }

        const [current] = await tx.select().from(products)
          .where(and(eq(products.workspaceId, this.context.workspaceId), eq(products.id, productId)))
          .for('update');
        if (!current) throw new HubError(404, 'CANONICAL_PRODUCT_NOT_FOUND', 'Produto canônico não encontrado.');

        const [previous] = await tx.select().from(inventoryLedger)
          .where(and(eq(inventoryLedger.workspaceId, this.context.workspaceId), eq(inventoryLedger.id, input.movementId)));
        if (previous) {
          if (previous.productId !== productId || previous.delta !== input.delta || previous.reason !== 'MANUAL_ADJUST') {
            throw new HubError(409, 'STOCK_MOVEMENT_ID_CONFLICT', 'O identificador desta movimentação já foi usado em outra operação.');
          }
          const counts = await loadMappingCounts(tx, this.context.workspaceId, [current.id]);
          return {
            product: mapProduct(current, counts.get(current.id)),
            movement: canonicalMovement(previous, current.sku),
            idempotent: true,
          };
        }

        if (current.status === 'ARCHIVED') {
          throw new HubError(409, 'PRODUCT_ARCHIVED', 'Produto arquivado não aceita ajuste manual de estoque físico.');
        }
        if (current.revision !== input.expectedRevision) {
          throw new HubError(409, 'CATALOG_REVISION_CONFLICT', 'Este produto foi alterado por outra operação. Atualize o saldo antes de ajustar novamente.');
        }

        const nextPhysical = current.currentStock + input.delta;
        if (nextPhysical < 0 || nextPhysical < current.reservedStock) {
          throw new HubError(409, 'PHYSICAL_STOCK_BELOW_RESERVED', 'O estoque físico não pode ficar abaixo do saldo reservado.');
        }
        if (nextPhysical > MAX_INTEGER) {
          throw new HubError(422, 'STOCK_LIMIT_EXCEEDED', 'O ajuste excede o limite suportado pelo banco.');
        }

        const [updated] = await tx.update(products).set({
          currentStock: nextPhysical,
          revision: current.revision + 1,
          updatedAt: sql`now()`,
        }).where(and(
          eq(products.workspaceId, this.context.workspaceId),
          eq(products.id, productId),
          eq(products.revision, current.revision),
        )).returning();
        if (!updated) throw new HubError(409, 'CATALOG_REVISION_CONFLICT', 'Conflito concorrente ao ajustar o saldo físico.');

        const [movement] = await tx.insert(inventoryLedger).values({
          id: input.movementId,
          workspaceId: this.context.workspaceId,
          productId: updated.id,
          orderId: null,
          erpDestinationId: null,
          actorUserId,
          delta: input.delta,
          reason: 'MANUAL_ADJUST',
          availableAfter: updated.currentStock - updated.reservedStock,
          note,
        }).returning();
        if (!movement) throw new Error('Movimentação manual não retornada.');

        await enqueueCatalogSyncIntentsInTx(tx, {
          workspaceId: this.context.workspaceId,
          product: updated,
          actorUserId,
          catalogFieldsChanged: false,
          availableStockChanged: true,
        });

        const counts = await loadMappingCounts(tx, this.context.workspaceId, [updated.id]);
        return {
          product: mapProduct(updated, counts.get(updated.id)),
          movement: canonicalMovement(movement, updated.sku),
          idempotent: false,
        };
      });
    } catch (error) {
      if (error instanceof HubError) throw error;
      if (sqlState(error) === '23505') {
        throw new HubError(409, 'STOCK_MOVEMENT_ID_CONFLICT', 'Identificador de movimentação já utilizado.');
      }
      throw error;
    }
  }

  /** Arquiva o produto preservando pedidos, histórico, ledger e vínculos, sem apagar anúncios externos. */
  async archiveProduct(
    productId: string,
    input: ArchiveProductInput,
  ): Promise<{ readonly product: InventoryProduct; readonly channelMappingsCount: number; readonly disabledSyncCount: number }> {
    if (!UUID_PATTERN.test(productId)) throw new HubError(422, 'INVALID_PRODUCT_ID', 'Identificador de produto inválido.');
    assertRevision(input.expectedRevision);

    return inTransaction(this.db, async tx => {
      await requireWorkspace(tx, this.context);
      await assertWorkspaceNotReconciling(tx, this.context);
      const [current] = await tx.select().from(products)
        .where(and(eq(products.workspaceId, this.context.workspaceId), eq(products.id, productId)))
        .for('update');
      if (!current) throw new HubError(404, 'CANONICAL_PRODUCT_NOT_FOUND', 'Produto canônico não encontrado.');
      if (current.revision !== input.expectedRevision) {
        throw new HubError(409, 'CATALOG_REVISION_CONFLICT', 'Este produto foi alterado por outra operação. Atualize antes de arquivar.');
      }

      const mappings = await tx.select().from(spokeMappings)
        .where(and(eq(spokeMappings.workspaceId, this.context.workspaceId), eq(spokeMappings.productId, productId)))
        .for('update');

      if (current.status === 'ARCHIVED') {
        return {
          product: mapProduct(current, {
            mappingsCount: mappings.length,
            activeSyncMappingsCount: mappings.filter(m => m.syncEnabled === 'Y').length,
          }),
          channelMappingsCount: mappings.length,
          disabledSyncCount: 0,
        };
      }

      if (current.reservedStock > 0) {
        throw new HubError(409, 'PRODUCT_HAS_ACTIVE_RESERVATIONS', 'Não é possível arquivar produto com reservas ativas.');
      }
      const [openOrder] = await tx.select({ id: canonicalOrders.id }).from(canonicalOrders)
        .where(and(
          eq(canonicalOrders.workspaceId, this.context.workspaceId),
          inArray(canonicalOrders.status, ['PENDING', 'PAID']),
          sql`${canonicalOrders.itemsPayload} @> ${JSON.stringify([{ sku: current.sku }])}::jsonb`,
        ))
        .limit(1);
      if (openOrder) {
        throw new HubError(409, 'PRODUCT_HAS_ACTIVE_RESERVATIONS', 'Não é possível arquivar produto com pedidos em aberto.');
      }

      const activeSyncIds = mappings.filter(m => m.syncEnabled === 'Y').map(m => m.id);
      if (activeSyncIds.length > 0 && !input.disableActiveSyncs) {
        throw new HubError(
          409,
          'PRODUCT_HAS_ACTIVE_CHANNEL_SYNCS',
          'Este produto possui vínculos com sincronização ativa. Desative a sincronização antes de arquivar ou confirme a desativação automática dos vínculos (os anúncios externos permanecem intactos).',
        );
      }

      if (activeSyncIds.length > 0) {
        await tx.update(spokeMappings).set({
          syncEnabled: 'N',
          updatedAt: sql`now()`,
        }).where(and(eq(spokeMappings.workspaceId, this.context.workspaceId), inArray(spokeMappings.id, activeSyncIds)));
      }

      await tx.update(catalogDestinationConfigs).set({
        autoSyncCatalog: 'N',
        autoSyncStock: 'N',
        updatedAt: sql`now()`,
      }).where(and(
        eq(catalogDestinationConfigs.workspaceId, this.context.workspaceId),
        eq(catalogDestinationConfigs.productId, productId),
      ));

      await tx.update(catalogSyncOperations).set({
        status: 'SUPERSEDED',
        safeAction: 'NONE',
        errorCode: 'PRODUCT_ARCHIVED',
        errorMessage: 'Saída pendente cancelada porque o produto foi arquivado.',
        finishedAt: sql`now()`,
        updatedAt: sql`now()`,
      }).where(and(
        eq(catalogSyncOperations.workspaceId, this.context.workspaceId),
        eq(catalogSyncOperations.productId, productId),
        eq(catalogSyncOperations.status, 'QUEUED'),
      ));

      const [archived] = await tx.update(products).set({
        status: 'ARCHIVED' as ProductStatus,
        archivedAt: sql`now()`,
        revision: current.revision + 1,
        updatedAt: sql`now()`,
      }).where(and(
        eq(products.workspaceId, this.context.workspaceId),
        eq(products.id, productId),
        eq(products.revision, current.revision),
      )).returning();
      if (!archived) throw new HubError(409, 'CATALOG_REVISION_CONFLICT', 'Conflito concorrente ao arquivar o produto.');

      return {
        product: mapProduct(archived, { mappingsCount: mappings.length, activeSyncMappingsCount: 0 }),
        channelMappingsCount: mappings.length,
        disabledSyncCount: activeSyncIds.length,
      };
    });
  }

  /** Restaura um produto arquivado sem reativar automaticamente sincronizações de canais. */
  async restoreProduct(productId: string, input: RestoreProductInput): Promise<InventoryProduct> {
    if (!UUID_PATTERN.test(productId)) throw new HubError(422, 'INVALID_PRODUCT_ID', 'Identificador de produto inválido.');
    assertRevision(input.expectedRevision);
    const nextStatus: 'DRAFT' | 'ACTIVE' = input.status ?? 'DRAFT';
    if (nextStatus !== 'DRAFT' && nextStatus !== 'ACTIVE') {
      throw new HubError(422, 'INVALID_PRODUCT_STATUS', 'Use DRAFT ou ACTIVE ao restaurar.');
    }

    return inTransaction(this.db, async tx => {
      await requireWorkspace(tx, this.context);
      await assertWorkspaceNotReconciling(tx, this.context);
      const [current] = await tx.select().from(products)
        .where(and(eq(products.workspaceId, this.context.workspaceId), eq(products.id, productId)))
        .for('update');
      if (!current) throw new HubError(404, 'CANONICAL_PRODUCT_NOT_FOUND', 'Produto canônico não encontrado.');
      if (current.status !== 'ARCHIVED') {
        throw new HubError(409, 'PRODUCT_NOT_ARCHIVED', 'Somente produtos arquivados podem ser restaurados.');
      }
      if (current.revision !== input.expectedRevision) {
        throw new HubError(409, 'CATALOG_REVISION_CONFLICT', 'Este produto foi alterado por outra operação. Atualize antes de restaurar.');
      }

      const [restored] = await tx.update(products).set({
        status: nextStatus,
        archivedAt: null,
        revision: current.revision + 1,
        updatedAt: sql`now()`,
      }).where(and(
        eq(products.workspaceId, this.context.workspaceId),
        eq(products.id, productId),
        eq(products.revision, current.revision),
      )).returning();
      if (!restored) throw new HubError(409, 'CATALOG_REVISION_CONFLICT', 'Conflito concorrente ao restaurar o produto.');

      const counts = await loadMappingCounts(tx, this.context.workspaceId, [restored.id]);
      return mapProduct(restored, counts.get(restored.id));
    });
  }

  async getLedger(sku: string, limit = 50, offset = 0): Promise<{ data: CanonicalStockMovement[]; limit: number; offset: number }> {
    await requireWorkspace(this.db, this.context);
    pagination(limit, offset);
    const [product] = await this.db.select({ id: products.id }).from(products).where(and(eq(products.workspaceId, this.context.workspaceId), eq(products.sku, sku)));
    if (!product) throw new HubError(404, 'CANONICAL_PRODUCT_NOT_FOUND', 'SKU canônico não encontrado.');
    const rows = await this.db.select().from(inventoryLedger).where(and(eq(inventoryLedger.workspaceId, this.context.workspaceId), eq(inventoryLedger.productId, product.id)))
      .orderBy(desc(inventoryLedger.timestamp), desc(inventoryLedger.id)).limit(limit).offset(offset);
    return { data: rows.map((row) => canonicalMovement(row, sku)), limit, offset };
  }

  async resolveProducts(tx: Transaction, skus: readonly string[]) {
    const rows = await tx.select({ id: products.id, sku: products.sku }).from(products).where(and(eq(products.workspaceId, this.context.workspaceId), inArray(products.sku, [...new Set(skus)])));
    const productBySku = new Map(rows.map((row) => [row.sku, row.id]));
    if (skus.some((sku) => !productBySku.has(sku))) {
      throw new HubError(422, 'CANONICAL_PRODUCT_NOT_FOUND', 'Um ou mais SKUs não pertencem ao catálogo canônico.');
    }
    return productBySku;
  }
}
