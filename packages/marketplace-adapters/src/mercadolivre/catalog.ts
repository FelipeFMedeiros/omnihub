import { createHash } from 'node:crypto';
import type {
  ExternalCatalogItem,
  ExternalCatalogItemStatus,
  ExternalCatalogStockSemantics,
} from '@omnihub/canonical-ir';
import { AdapterError } from '../errors';
import { externalId } from './schemas';

export interface MeliCatalogPageOptions {
  readonly limit?: number;
  readonly offset?: number;
  readonly cursor?: string | null;
  readonly status?: 'active' | 'paused' | 'under_review' | 'payment_required' | 'inactive' | 'closed';
  readonly scanMode?: boolean;
}

export interface MeliCatalogItemReadError {
  readonly externalItemId: string;
  readonly httpStatus: number;
  readonly code: string;
}

export interface MeliCatalogPageResult {
  readonly sellerId: string;
  readonly items: readonly ExternalCatalogItem[];
  readonly itemErrors: readonly MeliCatalogItemReadError[];
  readonly paging: {
    readonly total: number | null;
    readonly limit: number;
    readonly offset: number;
    readonly nextCursor: string | null;
    readonly hasMore: boolean;
  };
  readonly warnings: readonly string[];
}

export interface MeliCatalogItemsBatchResult {
  readonly sellerId: string;
  readonly items: readonly ExternalCatalogItem[];
  readonly itemErrors: readonly MeliCatalogItemReadError[];
}

export function computeCatalogItemRevision(fields: {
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
}): string {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

function safeOptionalHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1000) return null;
  try {
    const parsed = new URL(trimmed);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function extractMeliSku(obj: Record<string, unknown>): string | null {
  if (typeof obj.seller_custom_field === 'string') {
    const cleaned = obj.seller_custom_field.trim();
    if (cleaned && cleaned.length <= 150) return cleaned;
  }
  if (Array.isArray(obj.attributes)) {
    for (const entry of obj.attributes) {
      if (!entry || typeof entry !== 'object') continue;
      const attr = entry as Record<string, unknown>;
      if (attr.id === 'SELLER_SKU' && typeof attr.value_name === 'string') {
        const cleaned = attr.value_name.trim();
        if (cleaned && cleaned.length <= 150) return cleaned;
      }
    }
  }
  return null;
}

function mapMeliStatus(rawStatus: unknown): ExternalCatalogItemStatus {
  if (typeof rawStatus !== 'string') return 'UNKNOWN';
  switch (rawStatus.toLowerCase()) {
    case 'active': return 'ACTIVE';
    case 'paused': return 'PAUSED';
    case 'closed': return 'CLOSED';
    case 'under_review': return 'UNDER_REVIEW';
    case 'inactive':
    case 'payment_required': return 'INACTIVE';
    default: return 'UNKNOWN';
  }
}

function toCents(raw: unknown): number {
  const numeric = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  if (!Number.isFinite(numeric) || numeric < 0) return 0;
  const cents = Math.round(numeric * 100);
  return Number.isSafeInteger(cents) && cents <= 2_147_483_647 ? cents : 0;
}

function toStock(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) return 0;
  return Math.min(raw, 2_147_483_647);
}

function resolvePictureMap(item: Record<string, unknown>): { firstUrl: string | null; byId: Map<string, string> } {
  const byId = new Map<string, string>();
  let firstUrl: string | null = null;
  if (Array.isArray(item.pictures)) {
    for (const entry of item.pictures) {
      if (!entry || typeof entry !== 'object') continue;
      const pic = entry as Record<string, unknown>;
      const url = safeOptionalHttpUrl(pic.secure_url) ?? safeOptionalHttpUrl(pic.url);
      if (!url) continue;
      if (!firstUrl) firstUrl = url;
      if (typeof pic.id === 'string' && pic.id.trim()) byId.set(pic.id.trim(), url);
    }
  }
  if (!firstUrl) {
    firstUrl = safeOptionalHttpUrl(item.secure_thumbnail) ?? safeOptionalHttpUrl(item.thumbnail);
  }
  return { firstUrl, byId };
}

function extractVariantLabel(variation: Record<string, unknown>, variationId: string): string {
  if (Array.isArray(variation.attribute_combinations) && variation.attribute_combinations.length > 0) {
    const parts: string[] = [];
    for (const combo of variation.attribute_combinations) {
      if (!combo || typeof combo !== 'object') continue;
      const c = combo as Record<string, unknown>;
      const name = typeof c.name === 'string' && c.name.trim() ? c.name.trim() : typeof c.id === 'string' ? c.id.trim() : '';
      const val = typeof c.value_name === 'string' && c.value_name.trim() ? c.value_name.trim() : '';
      if (name && val) parts.push(`${name}: ${val}`);
      else if (val) parts.push(val);
    }
    if (parts.length > 0) return parts.join(' · ').slice(0, 120);
  }
  return `Variação ${variationId}`.slice(0, 120);
}

function buildStatusWarnings(status: ExternalCatalogItemStatus, hasVariations: boolean): string[] {
  const warnings: string[] = ['STOCK_IS_REFERENCE_ONLY'];
  if (status === 'PAUSED') warnings.push('EXTERNAL_STATUS_PAUSED');
  else if (status === 'CLOSED') warnings.push('EXTERNAL_STATUS_CLOSED');
  else if (status === 'UNDER_REVIEW') warnings.push('EXTERNAL_STATUS_UNDER_REVIEW');
  else if (status === 'INACTIVE' || status === 'UNKNOWN') warnings.push('EXTERNAL_STATUS_UNAVAILABLE');
  if (hasVariations) warnings.push('ITEM_HAS_VARIATIONS');
  return warnings;
}

/**
 * Converte um anúncio bruto do Mercado Livre em 1 ou N itens canônicos de catálogo
 * (1 por variação vendável, preservando identidade e saldo de cada variação).
 * Rejeita itens cujo seller_id diverge do vendedor esperado.
 */
export function normalizeMeliRawItemToCatalogItems(
  raw: unknown,
  expectedSellerId: string,
): ExternalCatalogItem[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AdapterError('MELI_INVALID_RESPONSE', 'Payload de anúncio Mercado Livre inválido.', 502);
  }
  const item = raw as Record<string, unknown>;
  if (typeof item.id !== 'string' || !/^MLB[0-9]+$/.test(item.id)) {
    throw new AdapterError('MELI_INVALID_RESPONSE', 'Identificador de anúncio MLB inválido.', 502);
  }
  if (!('seller_id' in item) || externalId(item.seller_id) !== expectedSellerId) {
    throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Anúncio não pertence ao vendedor esperado.', 403);
  }

  const externalItemId = item.id;
  const rawTitle = typeof item.title === 'string' && item.title.trim()
    ? item.title.trim()
    : typeof item.family_name === 'string' && item.family_name.trim()
      ? item.family_name.trim()
      : externalItemId;
  const familyGroup = typeof item.family_name === 'string' && item.family_name.trim()
    ? item.family_name.trim().slice(0, 120)
    : null;
  const externalStatus = mapMeliStatus(item.status);
  const currency = typeof item.currency_id === 'string' && /^[A-Z]{3}$/.test(item.currency_id) ? item.currency_id : 'BRL';
  const itemPriceCents = toCents(item.price);
  const itemStock = toStock(item.available_quantity);
  const itemSku = extractMeliSku(item);
  const pictures = resolvePictureMap(item);
  const rawVariations = Array.isArray(item.variations) ? item.variations.filter((v): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && 'id' in v)) : [];

  if (rawVariations.length > 0) {
    const groupName = (familyGroup ?? rawTitle).slice(0, 120);
    return rawVariations.map(variation => {
      const variationId = externalId(variation.id);
      const variantLabel = extractVariantLabel(variation, variationId);
      // Nunca compartilha SKU do item pai entre múltiplas variações; só herda se houver exatamente 1 variação.
      const varSku = extractMeliSku(variation) ?? (rawVariations.length === 1 ? itemSku : null);
      const priceCents = variation.price !== undefined && variation.price !== null ? toCents(variation.price) : itemPriceCents;
      const declaredStock = toStock(variation.available_quantity);
      let imageUrl = pictures.firstUrl;
      if (Array.isArray(variation.picture_ids)) {
        for (const picId of variation.picture_ids) {
          if (typeof picId === 'string' && pictures.byId.has(picId)) {
            imageUrl = pictures.byId.get(picId)!;
            break;
          }
        }
      }
      const title = `${rawTitle} — ${variantLabel}`.slice(0, 500);
      const missingFields: string[] = [];
      if (!varSku) missingFields.push('SKU');
      if (!imageUrl) missingFields.push('IMAGE_URL');
      if (priceCents <= 0) missingFields.push('PRICE');
      const warnings = buildStatusWarnings(externalStatus, true);
      const base = {
        externalItemId,
        externalVariantId: variationId,
        externalSku: varSku,
        title,
        description: null,
        imageUrl,
        variantGroup: groupName,
        variantLabel,
        priceCents,
        currency,
        externalStatus,
        declaredStock,
        stockSemantics: 'DECLARED_AVAILABLE' as const,
      };
      return {
        ...base,
        remoteRevision: computeCatalogItemRevision(base),
        missingFields,
        warnings,
      };
    });
  }

  const missingFields: string[] = [];
  if (!itemSku) missingFields.push('SKU');
  if (!pictures.firstUrl) missingFields.push('IMAGE_URL');
  if (itemPriceCents <= 0) missingFields.push('PRICE');
  const warnings = buildStatusWarnings(externalStatus, false);
  const singleVariantGroup = familyGroup && familyGroup.toLowerCase() !== rawTitle.toLowerCase() ? familyGroup : null;
  const base = {
    externalItemId,
    externalVariantId: '',
    externalSku: itemSku,
    title: rawTitle.slice(0, 500),
    description: null,
    imageUrl: pictures.firstUrl,
    variantGroup: singleVariantGroup,
    variantLabel: null,
    priceCents: itemPriceCents,
    currency,
    externalStatus,
    declaredStock: itemStock,
    stockSemantics: 'DECLARED_AVAILABLE' as const,
  };
  return [{
    ...base,
    remoteRevision: computeCatalogItemRevision(base),
    missingFields,
    warnings,
  }];
}
