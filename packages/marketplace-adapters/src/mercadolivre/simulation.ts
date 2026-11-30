import type { ExternalCatalogItem } from '@omnihub/canonical-ir';
import fixture from '../../tests/fixtures/meli-order-legacy.json';
import type { SpokeGateway } from '../gateway';
import { AdapterError } from '../errors';
import { computeCatalogItemRevision, type MeliCatalogItemsBatchResult, type MeliCatalogPageOptions, type MeliCatalogPageResult } from './catalog';
import type { MeliCategoryInspection, MeliCategoryPrediction, MeliListingUpdateInput, MeliListingUpdateResult, MeliTestItemAttributeInput } from './client';
import { parseMeliOrderToCanonical } from './parser';

function buildFixtureCatalog(): ExternalCatalogItem[] {
  const entries: Omit<ExternalCatalogItem, 'remoteRevision'>[] = [
    {
      externalItemId: 'MLB1234567890',
      externalVariantId: '',
      externalSku: 'SKU-FONTE-600W',
      title: 'Fonte ATX 600W 80 Plus Bronze (Simulação Local)',
      description: 'Anúncio sintético local compatível com o fluxo de simulação.',
      imageUrl: null,
      variantGroup: null,
      variantLabel: null,
      priceCents: 34990,
      currency: 'BRL',
      externalStatus: 'ACTIVE',
      declaredStock: 12,
      stockSemantics: 'DECLARED_AVAILABLE',
      missingFields: ['IMAGE_URL'],
      warnings: ['STOCK_IS_REFERENCE_ONLY'],
    },
    {
      externalItemId: 'MLB2000000001',
      externalVariantId: '90001',
      externalSku: 'SKU-CAMISA-AZUL-P',
      title: 'Camiseta Tech — Cor: Azul · Tamanho: P',
      description: 'Variação P da camiseta de demonstração local.',
      imageUrl: null,
      variantGroup: 'Camiseta Tech',
      variantLabel: 'Cor: Azul · Tamanho: P',
      priceCents: 8990,
      currency: 'BRL',
      externalStatus: 'ACTIVE',
      declaredStock: 6,
      stockSemantics: 'DECLARED_AVAILABLE',
      missingFields: ['IMAGE_URL'],
      warnings: ['STOCK_IS_REFERENCE_ONLY', 'ITEM_HAS_VARIATIONS'],
    },
    {
      externalItemId: 'MLB2000000001',
      externalVariantId: '90002',
      externalSku: 'SKU-CAMISA-AZUL-M',
      title: 'Camiseta Tech — Cor: Azul · Tamanho: M',
      description: 'Variação M da camiseta de demonstração local.',
      imageUrl: null,
      variantGroup: 'Camiseta Tech',
      variantLabel: 'Cor: Azul · Tamanho: M',
      priceCents: 8990,
      currency: 'BRL',
      externalStatus: 'ACTIVE',
      declaredStock: 9,
      stockSemantics: 'DECLARED_AVAILABLE',
      missingFields: ['IMAGE_URL'],
      warnings: ['STOCK_IS_REFERENCE_ONLY', 'ITEM_HAS_VARIATIONS'],
    },
    {
      externalItemId: 'MLB2000000002',
      externalVariantId: '',
      externalSku: 'SKU-PAUSADO-LOCAL',
      title: 'Cabo HDMI 2.1 Blindado (Pausado na origem)',
      description: 'Item pausado para demonstrar visibilidade de anúncios indisponíveis.',
      imageUrl: null,
      variantGroup: null,
      variantLabel: null,
      priceCents: 4990,
      currency: 'BRL',
      externalStatus: 'PAUSED',
      declaredStock: 0,
      stockSemantics: 'DECLARED_AVAILABLE',
      missingFields: ['IMAGE_URL'],
      warnings: ['STOCK_IS_REFERENCE_ONLY', 'EXTERNAL_STATUS_PAUSED'],
    },
    {
      externalItemId: 'MLB2000000003',
      externalVariantId: '',
      externalSku: null,
      title: 'Suporte Articulado Monitor (Sem SKU na origem)',
      description: 'Item sem SKU externo para exercitar resolução explícita na prévia.',
      imageUrl: null,
      variantGroup: null,
      variantLabel: null,
      priceCents: 17990,
      currency: 'BRL',
      externalStatus: 'ACTIVE',
      declaredStock: 4,
      stockSemantics: 'DECLARED_AVAILABLE',
      missingFields: ['SKU', 'IMAGE_URL'],
      warnings: ['STOCK_IS_REFERENCE_ONLY'],
    },
  ];
  return entries.map(entry => ({
    ...entry,
    remoteRevision: computeCatalogItemRevision({
      externalItemId: entry.externalItemId,
      externalVariantId: entry.externalVariantId,
      externalSku: entry.externalSku,
      title: entry.title,
      description: entry.description,
      imageUrl: entry.imageUrl,
      variantGroup: entry.variantGroup,
      variantLabel: entry.variantLabel,
      priceCents: entry.priceCents,
      currency: entry.currency,
      externalStatus: entry.externalStatus,
      declaredStock: entry.declaredStock,
      stockSemantics: entry.stockSemantics,
    }),
  }));
}

function recomputeItem(item: Omit<ExternalCatalogItem, 'remoteRevision'>): ExternalCatalogItem {
  return {
    ...item,
    remoteRevision: computeCatalogItemRevision({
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
    }),
  };
}

export type LocalFixtureFaultMode =
  | 'NONE'
  | 'TIMEOUT_AFTER_CREATE'
  | 'TIMEOUT_BEFORE_CREATE'
  | 'HTTP_503_ONCE';

interface LocalFixtureStoreState {
  items: ExternalCatalogItem[];
  nextIdCounter: number;
  publishCalls: number;
  updateCalls: number;
  stockCalls: number;
  faultMode: LocalFixtureFaultMode;
}

const LOCAL_FIXTURE_STORES = new Map<string, LocalFixtureStoreState>();

const LOCAL_FIXTURE_CATEGORIES: readonly MeliCategoryInspection[] = [
  {
    categoryId: 'MLB9198',
    name: 'Acessórios e Periféricos de Informática (Simulação Local)',
    listingAllowed: true,
    buyingModes: ['buy_it_now'],
    shippingModes: ['me2', 'custom', 'not_specified'],
    minimumPrice: 10,
    maximumPrice: 100_000,
    requiredAttributes: [
      { id: 'BRAND', name: 'Marca', valueType: 'string', allowedValues: ['Genérica', 'Omnihub', 'TechPro'] },
      { id: 'MODEL', name: 'Modelo', valueType: 'string', allowedValues: [] },
    ],
    conditionalRequiredAttributes: [
      { id: 'GTIN', name: 'Código universal de produto (GTIN/EAN)', valueType: 'string', allowedValues: [] },
    ],
    maxPicturesPerItem: 12,
    maxTitleLength: 60,
    itemConditions: ['new', 'used'],
    catalogDomain: 'MLB-COMPUTER_ACCESSORIES',
  },
  {
    categoryId: 'MLB31447',
    name: 'Vestuário e Camisetas (Simulação Local)',
    listingAllowed: true,
    buyingModes: ['buy_it_now'],
    shippingModes: ['me2', 'custom'],
    minimumPrice: 15,
    maximumPrice: 50_000,
    requiredAttributes: [
      { id: 'BRAND', name: 'Marca', valueType: 'string', allowedValues: ['Genérica', 'Studio'] },
      { id: 'MODEL', name: 'Modelo', valueType: 'string', allowedValues: [] },
      { id: 'GARMENT_TYPE', name: 'Tipo de peça', valueType: 'string', allowedValues: ['Camiseta', 'Moletom', 'Jaqueta'] },
    ],
    conditionalRequiredAttributes: [],
    maxPicturesPerItem: 12,
    maxTitleLength: 60,
    itemConditions: ['new', 'used'],
    catalogDomain: 'MLB-TSHIRTS',
  },
];

function getStore(connectionId: string): LocalFixtureStoreState {
  let state = LOCAL_FIXTURE_STORES.get(connectionId);
  if (!state) {
    state = {
      items: buildFixtureCatalog(),
      nextIdCounter: 9_000_001,
      publishCalls: 0,
      updateCalls: 0,
      stockCalls: 0,
      faultMode: 'NONE',
    };
    LOCAL_FIXTURE_STORES.set(connectionId, state);
  }
  return state;
}

export function resetLocalFixtureStoreForTesting(connectionId?: string): void {
  if (connectionId) {
    LOCAL_FIXTURE_STORES.delete(connectionId);
  } else {
    LOCAL_FIXTURE_STORES.clear();
  }
}

export function configureLocalFixtureFaultsForTesting(connectionId: string, faultMode: LocalFixtureFaultMode): void {
  const store = getStore(connectionId);
  store.faultMode = faultMode;
}

export function inspectLocalFixtureCountersForTesting(connectionId: string): {
  readonly publishCalls: number;
  readonly updateCalls: number;
  readonly stockCalls: number;
  readonly itemCount: number;
} {
  const store = getStore(connectionId);
  return {
    publishCalls: store.publishCalls,
    updateCalls: store.updateCalls,
    stockCalls: store.stockCalls,
    itemCount: store.items.length,
  };
}

export function mutateLocalFixtureItemForTesting(
  connectionId: string,
  externalItemId: string,
  externalVariantId: string,
  patch: { readonly title?: string; readonly priceCents?: number; readonly externalStatus?: ExternalCatalogItem['externalStatus']; readonly declaredStock?: number },
): ExternalCatalogItem {
  const store = getStore(connectionId);
  const idx = store.items.findIndex(i => i.externalItemId === externalItemId && i.externalVariantId === externalVariantId);
  if (idx < 0) {
    throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Item de fixture local não encontrado.', 404);
  }
  const current = store.items[idx]!;
  const updated = recomputeItem({
    ...current,
    title: patch.title ?? current.title,
    priceCents: patch.priceCents ?? current.priceCents,
    externalStatus: patch.externalStatus ?? current.externalStatus,
    declaredStock: patch.declaredStock ?? current.declaredStock,
  });
  store.items[idx] = updated;
  return updated;
}

export function predictLocalFixtureCategories(query: string): MeliCategoryPrediction[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed || trimmed.length > 120) {
    throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Informe termo de predição de categoria válido.');
  }
  const ordered = [...LOCAL_FIXTURE_CATEGORIES].sort((a, b) => {
    const scoreA = (trimmed.includes('camis') || trimmed.includes('roupa')) && a.categoryId === 'MLB31447' ? 1 : 0;
    const scoreB = (trimmed.includes('camis') || trimmed.includes('roupa')) && b.categoryId === 'MLB31447' ? 1 : 0;
    return scoreB - scoreA;
  });
  return ordered.map(c => ({
    categoryId: c.categoryId,
    categoryName: c.name,
    domainId: c.catalogDomain,
    domainName: c.name,
  }));
}

export function inspectLocalFixtureCategory(categoryId: string): MeliCategoryInspection {
  if (!/^MLB[0-9]+$/.test(categoryId)) {
    throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Categoria MLB inválida.');
  }
  return LOCAL_FIXTURE_CATEGORIES.find(c => c.categoryId === categoryId) ?? {
    ...LOCAL_FIXTURE_CATEGORIES[0]!,
    categoryId,
    name: `Categoria Local ${categoryId}`,
  };
}

export function listLocalFixtureCatalogPage(connectionId: string, options: MeliCatalogPageOptions = {}): MeliCatalogPageResult {
  const limit = options.limit ?? 20;
  const offset = options.cursor ? Number(options.cursor) : (options.offset ?? 0);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50 || !Number.isSafeInteger(offset) || offset < 0) {
    throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Paginação local inválida.');
  }
  const store = getStore(connectionId);
  const filtered = options.status
    ? store.items.filter(item => item.externalStatus.toLowerCase() === options.status!.toLowerCase())
    : store.items;
  const page = filtered.slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  const hasMore = nextOffset < filtered.length;
  return {
    sellerId: `local:${connectionId}`,
    items: page,
    itemErrors: [],
    paging: {
      total: filtered.length,
      limit,
      offset,
      nextCursor: hasMore ? String(nextOffset) : null,
      hasMore,
    },
    warnings: ['LOCAL_FIXTURE_CATALOG'],
  };
}

export function getLocalFixtureCatalogItemsByIds(connectionId: string, itemIds: readonly string[]): MeliCatalogItemsBatchResult {
  const requested = new Set(itemIds);
  const store = getStore(connectionId);
  const items = store.items.filter(item => requested.has(item.externalItemId));
  const foundIds = new Set(items.map(i => i.externalItemId));
  const itemErrors = [...requested]
    .filter(id => !foundIds.has(id))
    .map(id => ({ externalItemId: id, httpStatus: 404, code: 'LOCAL_ITEM_NOT_FOUND' }));
  return { sellerId: `local:${connectionId}`, items, itemErrors };
}

export function findLocalFixtureCatalogItemsBySku(connectionId: string, sku: string): readonly ExternalCatalogItem[] {
  const trimmed = sku.trim();
  if (!trimmed) return [];
  const store = getStore(connectionId);
  return store.items.filter(item => item.externalStatus !== 'CLOSED' && item.externalSku === trimmed);
}

export function getLocalFixtureCatalogItem(
  connectionId: string,
  externalItemId: string,
  externalVariantId = '',
): ExternalCatalogItem | null {
  const store = getStore(connectionId);
  return store.items.find(i => i.externalItemId === externalItemId && i.externalVariantId === externalVariantId) ?? null;
}

export interface LocalFixturePublishInput {
  readonly sku: string;
  readonly title: string;
  readonly description?: string | null;
  readonly imageUrl?: string | null;
  readonly priceCents: number;
  readonly availableQuantity: number;
  readonly categoryId: string;
  readonly attributes?: readonly MeliTestItemAttributeInput[];
}

export function publishLocalFixtureCatalogItem(
  connectionId: string,
  input: LocalFixturePublishInput,
): { readonly item: ExternalCatalogItem; readonly categoryId: string } {
  const store = getStore(connectionId);
  const fault = store.faultMode;
  if (fault !== 'NONE') store.faultMode = 'NONE';

  if (fault === 'HTTP_503_ONCE') {
    throw new AdapterError('MELI_HTTP_ERROR', 'Falha simulada temporária (503) na publicação local.', 503);
  }
  if (fault === 'TIMEOUT_BEFORE_CREATE') {
    throw new AdapterError('MELI_NETWORK_ERROR', 'Timeout simulado antes da criação remota.', 503);
  }

  const externalItemId = `MLB${store.nextIdCounter++}`;
  store.publishCalls += 1;
  const created = recomputeItem({
    externalItemId,
    externalVariantId: '',
    externalSku: input.sku,
    title: input.title.trim(),
    description: input.description?.trim() ? input.description.trim() : null,
    imageUrl: input.imageUrl?.trim() ? input.imageUrl.trim() : null,
    variantGroup: null,
    variantLabel: null,
    priceCents: input.priceCents,
    currency: 'BRL',
    externalStatus: 'ACTIVE',
    declaredStock: Math.max(0, input.availableQuantity),
    stockSemantics: 'DECLARED_AVAILABLE',
    missingFields: input.imageUrl ? [] : ['IMAGE_URL'],
    warnings: ['LOCAL_FIXTURE_CATALOG', 'STOCK_IS_REFERENCE_ONLY'],
  });
  store.items.push(created);

  if (fault === 'TIMEOUT_AFTER_CREATE') {
    // Anúncio FOI criado no destino, mas a resposta expirou antes de retornar ao Hub!
    throw new AdapterError('MELI_NETWORK_ERROR', 'Timeout simulado após criação remota ambígua.', 503);
  }

  return { item: created, categoryId: input.categoryId };
}

export function updateLocalFixtureCatalogItem(
  connectionId: string,
  externalItemId: string,
  input: MeliListingUpdateInput,
): MeliListingUpdateResult {
  const store = getStore(connectionId);
  const fault = store.faultMode;
  if (fault !== 'NONE') store.faultMode = 'NONE';
  if (fault === 'HTTP_503_ONCE') {
    throw new AdapterError('MELI_HTTP_ERROR', 'Falha simulada temporária (503) ao atualizar anúncio local.', 503);
  }

  const variantId = input.externalVariantId?.trim() ?? '';
  const idx = store.items.findIndex(i => i.externalItemId === externalItemId && i.externalVariantId === variantId);
  if (idx < 0) {
    throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Anúncio local não encontrado.', 404);
  }
  const current = store.items[idx]!;
  if (
    input.expectedRemoteRevision &&
    !input.forceOverwrite &&
    current.remoteRevision !== input.expectedRemoteRevision
  ) {
    return {
      outcome: 'CONFLICT',
      itemId: externalItemId,
      externalVariantId: variantId,
      currentRemoteRevision: current.remoteRevision,
      currentItem: current,
    };
  }

  const appliedFields: string[] = [];
  const nextTitle = input.title?.trim() ? input.title.trim() : current.title;
  if (nextTitle !== current.title) appliedFields.push('title');
  const nextPriceCents = input.priceCents !== undefined ? input.priceCents : current.priceCents;
  if (nextPriceCents !== current.priceCents) appliedFields.push('basePriceCents');
  const nextDescription = input.description !== undefined ? (input.description?.trim() || null) : current.description;
  if (nextDescription !== current.description) appliedFields.push('description');
  const nextImageUrl = input.imageUrl !== undefined ? (input.imageUrl?.trim() || null) : current.imageUrl;
  if (nextImageUrl !== current.imageUrl) appliedFields.push('imageUrl');
  const nextStatus: ExternalCatalogItem['externalStatus'] =
    input.targetStatus === 'active'
      ? 'ACTIVE'
      : input.targetStatus === 'paused'
        ? 'PAUSED'
        : current.externalStatus;
  if (nextStatus !== current.externalStatus) appliedFields.push('status');

  const updated = recomputeItem({
    ...current,
    title: nextTitle,
    priceCents: nextPriceCents,
    description: nextDescription,
    imageUrl: nextImageUrl,
    externalStatus: nextStatus,
  });
  store.items[idx] = updated;
  store.updateCalls += 1;

  return {
    outcome: 'APPLIED',
    itemId: externalItemId,
    externalVariantId: variantId,
    externalStatus: updated.externalStatus,
    remoteRevision: updated.remoteRevision,
    appliedFields,
    warnings: ['LOCAL_FIXTURE_CATALOG'],
  };
}

export function updateLocalFixtureStock(
  connectionId: string,
  externalItemId: string,
  externalVariantId: string,
  quantity: number,
): ExternalCatalogItem | null {
  if (!Number.isSafeInteger(quantity) || quantity < 0) {
    throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Saldo local inválido.');
  }
  const store = getStore(connectionId);
  const fault = store.faultMode;
  if (fault !== 'NONE') store.faultMode = 'NONE';
  if (fault === 'HTTP_503_ONCE') {
    throw new AdapterError('MELI_HTTP_ERROR', 'Falha simulada temporária (503) ao sincronizar estoque local.', 503);
  }
  store.stockCalls += 1;
  const idx = store.items.findIndex(i => i.externalItemId === externalItemId && i.externalVariantId === externalVariantId);
  if (idx < 0) return null;
  const updated = recomputeItem({
    ...store.items[idx]!,
    declaredStock: quantity,
  });
  store.items[idx] = updated;
  return updated;
}

/** Explicit local transport: no network, no official credential, same parser. */
export function localMeliGateway(connectionId: string): SpokeGateway {
  return {
    source: 'MERCADO_LIVRE', externalAccountId: `local:${connectionId}`,
    identifyNotification(raw) {
      if (!raw || typeof raw !== 'object' || !('origin' in raw) || raw.origin !== 'LOCAL_FIXTURE_TASK014_V1' || !('connectionId' in raw) || raw.connectionId !== connectionId || !('orderId' in raw) || typeof raw.orderId !== 'string' || !/^[1-9][0-9]{1,99}[12]$/.test(raw.orderId)) throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Referência local inválida.');
      return { source: 'MERCADO_LIVRE', externalOrderId: raw.orderId };
    },
    async loadOrder(orderId) {
      if (!/^[1-9][0-9]{1,99}[12]$/.test(orderId)) throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Referência local inválida.');
      const order = { ...structuredClone(fixture), id: orderId, ...(orderId.endsWith('2') ? { total_amount: 1 } : {}) };
      const raw = { order, simulation: { origin: 'LOCAL_FIXTURE_TASK014_V1', scenario: orderId.endsWith('2') ? 'INVALID_TOTAL' : 'PAID' } };
      return { raw, parse: context => parseMeliOrderToCanonical(raw, { canonicalOrderId: context.canonicalOrderId, expectedSellerId: String(fixture.seller.id), skuMappings: context.mappings.map(m => ({ itemId: m.externalItemId, ...(m.externalVariantId ? { variationId: m.externalVariantId } : {}), sku: m.sku })) }) };
    },
    async checkConnection() { return { testUser: true }; },
    async updateStock(mapping, quantity) {
      updateLocalFixtureStock(connectionId, mapping.externalItemId, mapping.externalVariantId, quantity);
    },
  };
}
