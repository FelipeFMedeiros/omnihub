import type { ExternalCatalogItem } from '@omnihub/canonical-ir';
import fixture from '../../tests/fixtures/meli-order-legacy.json';
import type { SpokeGateway } from '../gateway';
import { AdapterError } from '../errors';
import { computeCatalogItemRevision, type MeliCatalogItemsBatchResult, type MeliCatalogPageOptions, type MeliCatalogPageResult } from './catalog';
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

const LOCAL_FIXTURE_CATALOG = buildFixtureCatalog();

export function listLocalFixtureCatalogPage(connectionId: string, options: MeliCatalogPageOptions = {}): MeliCatalogPageResult {
  const limit = options.limit ?? 20;
  const offset = options.cursor ? Number(options.cursor) : (options.offset ?? 0);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50 || !Number.isSafeInteger(offset) || offset < 0) {
    throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Paginação local inválida.');
  }
  const filtered = options.status
    ? LOCAL_FIXTURE_CATALOG.filter(item => item.externalStatus.toLowerCase() === options.status!.toLowerCase())
    : LOCAL_FIXTURE_CATALOG;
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
  const items = LOCAL_FIXTURE_CATALOG.filter(item => requested.has(item.externalItemId));
  const foundIds = new Set(items.map(i => i.externalItemId));
  const itemErrors = [...requested]
    .filter(id => !foundIds.has(id))
    .map(id => ({ externalItemId: id, httpStatus: 404, code: 'LOCAL_ITEM_NOT_FOUND' }));
  return { sellerId: `local:${connectionId}`, items, itemErrors };
}

/** Explicit local transport: no network, no official credential, same parser. */
export function localMeliGateway(connectionId: string): SpokeGateway {
  const published = new Map<string, number>();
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
      if (!Number.isSafeInteger(quantity) || quantity < 0) throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Saldo local inválido.');
      published.set(`${mapping.externalItemId}:${mapping.externalVariantId}`, quantity);
    },
  };
}
