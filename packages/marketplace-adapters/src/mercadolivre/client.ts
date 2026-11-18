import { Type } from '@sinclair/typebox';
import { AdapterError, type AdapterErrorCauseItem, type AdapterErrorDiagnostics } from '../errors';
import { validateMeliCallback, type MeliAuthorizationAttempt } from './oauth';
import { decoder, decodeMeliBillingInfo, decodeMeliIdentity, decodeMeliOrder, decodeMeliShipment, externalId } from './schemas';
import { parseMeliOrderNotification, type MeliOrderInput } from './parser';

const decodeTokenResponse = decoder(Type.Object({
  access_token: Type.String({ minLength: 1 }), refresh_token: Type.String({ minLength: 1 }),
  token_type: Type.String({ pattern: '^[Bb][Ee][Aa][Rr][Ee][Rr]$' }), expires_in: Type.Integer({ minimum: 1, maximum: 31_536_000 }),
  user_id: Type.Union([Type.String({ pattern: '^[1-9][0-9]*$' }), Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })]),
}, { additionalProperties: true }));
const decodeStoredTokens = decoder(Type.Object({
  accessToken: Type.String({ minLength: 1 }), refreshToken: Type.String({ minLength: 1 }),
  userId: Type.String({ pattern: '^[1-9][0-9]*$', maxLength: 100 }), expiresAt: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
}, { additionalProperties: false }));

export interface MeliTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly userId: string;
  readonly expiresAt: number;
}
export interface MeliSellerCapabilities {
  readonly id: string;
  readonly siteId: string;
  readonly isTestUser: boolean;
  readonly userProductSeller: boolean;
  readonly scalableStock: boolean;
  readonly capabilityTags: readonly string[];
}
export interface MeliCategoryPrediction {
  readonly categoryId: string;
  readonly categoryName: string;
  readonly domainId: string | null;
  readonly domainName: string | null;
}
export interface MeliRequiredAttribute {
  readonly id: string;
  readonly name: string;
  readonly valueType: string;
  readonly allowedValues: readonly string[];
}
export interface MeliCategoryInspection {
  readonly categoryId: string;
  readonly name: string;
  readonly listingAllowed: boolean;
  readonly buyingModes: readonly string[];
  readonly shippingModes: readonly string[];
  readonly minimumPrice: number | null;
  readonly maximumPrice: number | null;
  readonly requiredAttributes: readonly MeliRequiredAttribute[];
  readonly conditionalRequiredAttributes: readonly MeliRequiredAttribute[];
  readonly maxPicturesPerItem: number;
  readonly maxTitleLength: number;
  readonly itemConditions: readonly string[];
  readonly catalogDomain: string | null;
}
export interface MeliItemVariationSummary {
  readonly id: string;
  readonly availableQuantity: number;
  readonly price: number | null;
  readonly userProductId: string | null;
  readonly sellerSku?: string | null;
}
export interface MeliItemInspection {
  readonly id: string;
  readonly sellerId: string;
  readonly title: string | null;
  readonly familyName: string | null;
  readonly categoryId: string;
  readonly status: string;
  readonly price: number;
  readonly currencyId: string;
  readonly availableQuantity: number;
  readonly userProductId: string | null;
  readonly sellerSku: string | null;
  readonly picturesCount: number;
  readonly isTestListing: boolean;
  readonly dateCreated: string | null;
  readonly permalink: string | null;
  readonly freeShipping: boolean;
  readonly shippingMode: string | null;
  readonly localPickUp: boolean;
  readonly variations: readonly MeliItemVariationSummary[];
  readonly stockModel: 'classic_item' | 'user_product_selling_address' | 'unsupported_multi_origin';
  readonly xVersionPresent: boolean;
  readonly stockLocations: readonly { type: string; quantity: number }[];
}
export interface MeliListSellerItemsOptions {
  readonly status?: 'active' | 'paused' | 'under_review' | 'payment_required' | 'inactive' | 'closed';
  readonly sellerSku?: string;
  readonly titleContains?: string;
  readonly limit?: number;
  readonly offset?: number;
}
export interface MeliSellerItemsSearchResult {
  readonly sellerId: string;
  readonly paging: {
    readonly total: number;
    readonly limit: number;
    readonly offset: number;
  };
  readonly items: readonly MeliItemInspection[];
  readonly matchingItems: readonly MeliItemInspection[];
  readonly selectedItem: MeliItemInspection | null;
}
export interface MeliTestItemAttributeInput {
  readonly id: string;
  readonly value_name?: string | null;
  readonly value_id?: string | null;
}
export interface MeliTestItemPublishInput {
  readonly title: string;
  readonly categoryId: string;
  readonly price: number;
  readonly availableQuantity: number;
  readonly listingTypeId?: 'gold_special' | 'free' | 'gold_pro';
  readonly condition?: 'new' | 'used';
  readonly pictureUrls?: readonly string[];
  readonly attributes?: readonly MeliTestItemAttributeInput[];
  readonly saleTerms?: readonly MeliTestItemAttributeInput[];
  readonly titleMode?: 'auto' | 'classic' | 'family_name';
  readonly shippingMode?: 'me2' | 'custom' | 'not_specified';
  readonly localPickUp?: boolean;
  readonly freeShipping?: boolean;
  readonly checkExistingBeforePublish?: boolean;
  readonly expectedSku?: string;
  readonly validateBeforePost?: boolean;
}
export interface MeliLocalPublishReadiness {
  readonly validationScope: 'LOCAL_CONTRACT_AND_CATEGORY_METADATA';
  readonly provesOfficialAcceptance: false;
  readonly disclaimer: string;
  readonly fieldSelected: 'family_name' | 'title';
  readonly listingAllowed: boolean;
  readonly buyingModeSupported: boolean;
  readonly conditionSupported: boolean;
  readonly priceMeetsMinimum: boolean;
  readonly titleSafeAndWithinLimit: boolean;
  readonly missingRequiredAttributes: readonly MeliRequiredAttribute[];
  readonly missingConditionalGtinOrReason: boolean;
  readonly picturesProvidedCount: number;
  readonly picturesRequiredByCategory: boolean;
  readonly missingPictures: boolean;
  readonly shippingModesAvailable: readonly string[];
  readonly readyForOfficialValidate: boolean;
  readonly warnings: readonly string[];
}
export interface MeliTestItemValidationResult {
  readonly validationScope: 'OFFICIAL_MELI_ITEMS_VALIDATE';
  readonly valid: boolean;
  readonly httpStatus: number;
  readonly sellerId: string;
  readonly modelUsed: 'classic_title' | 'user_products_family_name';
  readonly payloadSent: Record<string, unknown>;
  readonly diagnostics: AdapterErrorDiagnostics | null;
}
export interface MeliPictureAssetVerification {
  readonly url: string;
  readonly format: 'png' | 'jpeg';
  readonly contentType: string;
  readonly byteLength: number;
  readonly width: number;
  readonly height: number;
  readonly colorType: number | null;
  readonly meetsMinimum500x500: boolean;
  readonly meetsRecommended1200x1200: boolean;
}
export interface MeliPublishedTestItem {
  readonly id: string;
  readonly sellerId: string;
  readonly status: string;
  readonly categoryId: string;
  readonly price: number;
  readonly currencyId: string;
  readonly availableQuantity: number;
  readonly userProductId: string | null;
  readonly permalink: string | null;
  readonly variations: readonly MeliItemVariationSummary[];
  readonly modelUsed: 'classic_title' | 'user_products_family_name';
}

const KNOWN_CAPABILITY_TAGS = new Set(['test_user', 'user_product_seller', 'scalable_stock', 'normal', 'mshops']);
const VALID_SEARCH_STATUSES = new Set(['active', 'paused', 'under_review', 'payment_required', 'inactive', 'closed']);

export function isSafeMeliTestListingTitle(title: string): boolean {
  const normalized = title.trim();
  return normalized.length >= 12 && normalized.length <= 60 && /item\s+de\s+teste/i.test(normalized) && /n[aã]o\s+(?:ofertar|comprar)/i.test(normalized);
}

export function sanitizeMeliDiagnosticText(raw: string): string {
  const cleaned = raw
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/https?:\/\/[^\s"')\]]+/gi, '[REDACTED_URL]')
    .replace(/\b(?:APP_USR|TG)-[A-Za-z0-9_.-]+/gi, '[REDACTED_TOKEN]')
    .replace(/\bBearer\s+[A-Za-z0-9_~+/=.-]+/gi, 'Bearer [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
    .replace(/\b(access_token|refresh_token|client_secret|code_verifier|authorization|cookie|set-cookie|password|secret|code|state)\s*([:=])\s*[^\s,;)"'\]]+/gi, '$1$2[REDACTED]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]')
    .replace(/\b\d{11,14}\b/g, '[REDACTED_DOC]')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > 240 ? `${cleaned.slice(0, 237)}...` : cleaned;
}

function safeIdentifier(value: unknown, maxLength = 80): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return undefined;
  if (!/^[A-Za-z0-9_.:-]+$/.test(trimmed)) return undefined;
  if (/^(?:APP_USR|TG-|Bearer|eyJ)/i.test(trimmed)) return undefined;
  if (trimmed.length >= 32 && !/[_.:-]/.test(trimmed)) return undefined;
  return trimmed;
}

export function extractMeliErrorDiagnostics(
  status: number,
  body: unknown,
  options?: { readonly isAuthEndpoint?: boolean },
): AdapterErrorDiagnostics {
  if (options?.isAuthEndpoint) {
    return { httpStatus: status, causes: [] };
  }
  const isAuthStatus = status === 401 || status === 403;
  const authFallbackMessage = status === 401
    ? 'Autenticação recusada pelo Mercado Livre (401).'
    : status === 403
      ? 'Acesso negado pela política do Mercado Livre (403).'
      : undefined;

  if (!body || typeof body !== 'object') {
    return {
      httpStatus: status,
      ...(authFallbackMessage ? { externalMessage: authFallbackMessage } : {}),
      causes: [],
    };
  }

  const raw = body as Record<string, unknown>;
  const externalError = safeIdentifier(raw.error, 80);
  const externalCode = safeIdentifier(raw.code, 80) ?? safeIdentifier(raw.blocked_by, 80);
  const externalMessage = isAuthStatus
    ? authFallbackMessage
    : typeof raw.message === 'string' && raw.message.trim().length > 0
      ? sanitizeMeliDiagnosticText(raw.message)
      : undefined;

  const rawCauses = Array.isArray(raw.cause) ? raw.cause.slice(0, 25) : [];
  const causes: AdapterErrorCauseItem[] = [];
  for (const entry of rawCauses) {
    if (typeof entry === 'string') {
      const code = safeIdentifier(entry, 100);
      if (code) causes.push({ type: 'error', code, references: [] });
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const c = entry as Record<string, unknown>;
    const department = safeIdentifier(c.department, 50);
    const causeId = typeof c.cause_id === 'number' && Number.isSafeInteger(c.cause_id) && c.cause_id >= 0 ? c.cause_id : undefined;
    const type: 'error' | 'warning' = c.type === 'warning' ? 'warning' : 'error';
    const code = safeIdentifier(c.code, 100) ?? 'unspecified_cause';
    const references = Array.isArray(c.references)
      ? c.references.filter((r): r is string => typeof r === 'string' && /^[A-Za-z0-9_.\[\]:/-]{1,80}$/.test(r) && !/^(?:APP_USR|TG-|Bearer|eyJ)/i.test(r)).slice(0, 10)
      : [];
    const message = !isAuthStatus && typeof c.message === 'string' && c.message.trim().length > 0
      ? sanitizeMeliDiagnosticText(c.message)
      : undefined;
    causes.push({
      ...(department ? { department } : {}),
      ...(causeId !== undefined ? { causeId } : {}),
      type,
      code,
      references,
      ...(message ? { message } : {}),
    });
  }

  return {
    httpStatus: status,
    ...(externalError ? { externalError } : {}),
    ...(externalCode ? { externalCode } : {}),
    ...(externalMessage ? { externalMessage } : {}),
    causes,
  };
}

export function parseImageDimensions(bytes: Uint8Array): { format: 'png' | 'jpeg'; width: number; height: number; colorType: number | null } | null {
  if (
    bytes.byteLength >= 26 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a &&
    bytes[12] === 0x49 && bytes[13] === 0x48 && bytes[14] === 0x44 && bytes[15] === 0x52
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    const colorType = bytes[25] ?? null;
    if (width > 0 && height > 0 && width <= 20_000 && height <= 20_000) {
      return { format: 'png', width, height, colorType };
    }
    return null;
  }
  if (bytes.byteLength >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    while (offset + 8 < bytes.byteLength) {
      if (bytes[offset] !== 0xff) { offset++; continue; }
      const marker = bytes[offset + 1]!;
      if (marker === 0xff) { offset++; continue; }
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        offset += 2;
        continue;
      }
      if (offset + 4 > bytes.byteLength) break;
      const segLength = view.getUint16(offset + 2, false);
      if (segLength < 2 || offset + 2 + segLength > bytes.byteLength) break;
      if ((marker === 0xc0 || marker === 0xc1 || marker === 0xc2) && segLength >= 7) {
        const height = view.getUint16(offset + 5, false);
        const width = view.getUint16(offset + 7, false);
        if (width > 0 && height > 0 && width <= 20_000 && height <= 20_000) {
          return { format: 'jpeg', width, height, colorType: null };
        }
      }
      offset += 2 + segLength;
    }
  }
  return null;
}

export async function verifyTestPictureAsset(
  url: string,
  transport: (request: Request) => Promise<Response> = request => fetch(request),
): Promise<MeliPictureAssetVerification> {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'URL da imagem de teste inválida.');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) {
    throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Imagem de teste exige URL HTTPS pública sem credenciais ou fragmentos.');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await transport(new Request(parsed.toString(), {
      method: 'GET',
      redirect: 'error',
      signal: controller.signal,
      headers: { Accept: 'image/png,image/jpeg' },
    }));
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new AdapterError('ADAPTER_INVALID_PAYLOAD', `Imagem de teste inacessível via HTTPS (status ${response.status}).`, 422);
    }
    const maxBytes = 5 * 1024 * 1024;
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > maxBytes) {
          await reader.cancel();
          throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Imagem de teste excede o limite seguro de 5 MB.', 422);
        }
        chunks.push(next.value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const dims = parseImageDimensions(bytes);
    if (!dims) {
      throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Imagem de teste deve ser PNG ou JPEG válido.', 422);
    }
    if (dims.width < 500 || dims.height < 500) {
      throw new AdapterError('ADAPTER_INVALID_PAYLOAD', `Imagem de teste (${dims.width}x${dims.height}) inferior ao mínimo exigido pelo Mercado Livre (500x500 px).`, 422);
    }
    const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? (dims.format === 'png' ? 'image/png' : 'image/jpeg');
    return {
      url: parsed.toString(),
      format: dims.format,
      contentType,
      byteLength: bytes.byteLength,
      width: dims.width,
      height: dims.height,
      colorType: dims.colorType,
      meetsMinimum500x500: dims.width >= 500 && dims.height >= 500,
      meetsRecommended1200x1200: dims.width >= 1200 && dims.height >= 1200,
    };
  } catch (error) {
    if (error instanceof AdapterError) throw error;
    throw new AdapterError('MELI_NETWORK_ERROR', 'Falha ao verificar disponibilidade HTTPS da imagem de teste.', 503);
  } finally {
    clearTimeout(timer);
  }
}

export function evaluateMeliPublishReadiness(
  input: MeliTestItemPublishInput,
  capabilities: MeliSellerCapabilities,
  category: MeliCategoryInspection,
): MeliLocalPublishReadiness {
  const useFamilyName = input.titleMode === 'family_name' || (input.titleMode !== 'classic' && capabilities.userProductSeller);
  const fieldSelected = useFamilyName ? 'family_name' : 'title';
  const condition = input.condition ?? 'new';
  const buyingModeSupported = category.buyingModes.length === 0 || category.buyingModes.includes('buy_it_now');
  const conditionSupported = category.itemConditions.length === 0 || category.itemConditions.includes(condition);
  const minPrice = category.minimumPrice !== null ? Math.max(category.minimumPrice, 0.01) : 0.01;
  const priceMeetsMinimum = Number.isFinite(input.price) && input.price >= minPrice && (category.maximumPrice === null || input.price <= category.maximumPrice);
  const titleSafeAndWithinLimit = isSafeMeliTestListingTitle(input.title) && input.title.trim().length <= category.maxTitleLength;

  const providedAttributes = input.attributes ?? [];
  const populatedAttrIds = new Set(
    providedAttributes
      .filter(a => Boolean(a && typeof a.id === 'string' && ((typeof a.value_name === 'string' && a.value_name.trim().length > 0) || (typeof a.value_id === 'string' && a.value_id.trim().length > 0))))
      .map(a => a.id),
  );
  const missingRequiredAttributes = category.requiredAttributes.filter(req => !populatedAttrIds.has(req.id));

  const categoryHasConditionalGtin = category.conditionalRequiredAttributes.some(a => a.id === 'GTIN' || a.id === 'EMPTY_GTIN_REASON');
  const missingConditionalGtinOrReason = condition === 'new' && categoryHasConditionalGtin && !populatedAttrIds.has('GTIN') && !populatedAttrIds.has('EMPTY_GTIN_REASON');

  const picturesProvidedCount = input.pictureUrls?.length ?? 0;
  const picturesRequiredByCategory = category.maxPicturesPerItem > 0;
  const missingPictures = picturesRequiredByCategory && picturesProvidedCount === 0;

  const warnings: string[] = [];
  if (missingPictures) {
    warnings.push('Nenhuma imagem informada (pictureUrls vazio): POST /items exige ao menos 1 imagem HTTPS >= 500x500 px (código esperado sem foto: item.pictures.without_main).');
  }
  if (missingConditionalGtinOrReason) {
    warnings.push('Item novo sem GTIN nem EMPTY_GTIN_REASON: informe EMPTY_GTIN_REASON=17055160 para item de teste sem código de barras.');
  }
  if (category.shippingModes.length > 0 && !category.shippingModes.includes('carrier') && !category.shippingModes.includes('me2')) {
    warnings.push('Categoria suporta apenas envio custom/a combinar: confira se o pedido fornecerá receiver_address exigido pela IR canônica.');
  }

  const readyForOfficialValidate =
    category.listingAllowed &&
    buyingModeSupported &&
    conditionSupported &&
    priceMeetsMinimum &&
    titleSafeAndWithinLimit &&
    missingRequiredAttributes.length === 0 &&
    !missingConditionalGtinOrReason &&
    !missingPictures;

  return {
    validationScope: 'LOCAL_CONTRACT_AND_CATEGORY_METADATA',
    provesOfficialAcceptance: false,
    disclaimer: 'Dry-run local valida apenas metadados de categoria e regras estáticas; missingRequiredAttributes=[] não prova aceite do POST /items. Execute validate-publish (POST /items/validate) antes de publicar.',
    fieldSelected,
    listingAllowed: category.listingAllowed,
    buyingModeSupported,
    conditionSupported,
    priceMeetsMinimum,
    titleSafeAndWithinLimit,
    missingRequiredAttributes,
    missingConditionalGtinOrReason,
    picturesProvidedCount,
    picturesRequiredByCategory,
    missingPictures,
    shippingModesAvailable: category.shippingModes,
    readyForOfficialValidate,
    warnings,
  };
}
export interface MeliClientOptions {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly expectedSellerId?: string;
  readonly refreshToken?: string;
  readonly initialTokens?: MeliTokens;
  /** Deve persistir a rotação antes que o token novo seja usado. */
  readonly onTokens?: (tokens: MeliTokens) => Promise<void>;
  /** Persist a rotation fence BEFORE consuming a single-use refresh token. */
  readonly beforeRefresh?: () => Promise<void>;
  readonly transport?: (request: Request) => Promise<Response>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly random?: () => number;
  readonly timeoutMs?: number;
}

const HTTP_ERROR = 'Não foi possível concluir a chamada Mercado Livre; confira status e permissões.';
function invalidResponse(): never { throw new AdapterError('MELI_INVALID_RESPONSE', 'Resposta externa incompatível com o contrato de leitura.', 502); }

async function readJson(response: Response, allowEmpty = false): Promise<unknown> {
  if (response.status === 204) return allowEmpty ? null : invalidResponse();
  if (!response.body) return allowEmpty ? null : invalidResponse();
  const maxBytes = 2 * 1024 * 1024;
  const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const next = await reader.read(); if (next.done) break;
      size += next.value.byteLength;
      if (size > maxBytes) { await reader.cancel(); return invalidResponse(); }
      chunks.push(next.value);
    }
    if (size === 0 && allowEmpty) return null;
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown; }
    catch { return invalidResponse(); }
  } finally { reader.releaseLock(); }
}

async function readErrorJson(response: Response): Promise<unknown> {
  if (!response.body) return undefined;
  const maxBytes = 64 * 1024;
  const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const next = await reader.read(); if (next.done) break;
      size += next.value.byteLength;
      if (size > maxBytes) { await reader.cancel(); return undefined; }
      chunks.push(next.value);
    }
    if (size === 0) return undefined;
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder('utf-8', { fatal: false }).decode(bytes)) as unknown;
  } catch {
    return undefined;
  } finally {
    reader.releaseLock();
  }
}

function extractSkuFromObject(obj: Record<string, unknown>): string | null {
  if (typeof obj.seller_custom_field === 'string' && obj.seller_custom_field.trim().length > 0) {
    return obj.seller_custom_field.trim();
  }
  if (Array.isArray(obj.attributes)) {
    for (const entry of obj.attributes) {
      if (!entry || typeof entry !== 'object') continue;
      const a = entry as Record<string, unknown>;
      if (a.id === 'SELLER_SKU' && typeof a.value_name === 'string' && a.value_name.trim().length > 0) {
        return a.value_name.trim();
      }
    }
  }
  return null;
}

export class MeliClient {
  #options: MeliClientOptions;
  #tokens?: MeliTokens;
  #refreshing?: Promise<MeliTokens>;
  #reauthRequired = false;
  #now: () => number;
  #transport: (request: Request) => Promise<Response>;
  #sleep: (ms: number) => Promise<void>;
  #timeoutMs: number;

  constructor(options: MeliClientOptions) {
    externalId(options.clientId);
    if (!options.clientSecret.trim() || /SUBSTITUIR/i.test(options.clientSecret)) throw new AdapterError('MELI_INVALID_CONFIGURATION', 'Configure as credenciais privadas da aplicação.', 400);
    if (options.expectedSellerId !== undefined) externalId(options.expectedSellerId);
    this.#options = { ...options };
    this.#now = options.now ?? Date.now;
    this.#transport = options.transport ?? (request => fetch(request));
    this.#sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    if (!Number.isSafeInteger(this.#timeoutMs) || this.#timeoutMs < 1 || this.#timeoutMs > 60_000) throw new AdapterError('MELI_INVALID_CONFIGURATION', 'Timeout deve estar entre 1 e 60000 ms.', 400);
    if (options.initialTokens) {
      this.#tokens = { ...decodeStoredTokens(options.initialTokens) };
      this.#checkOwner(this.#tokens.userId);
    }
  }

  #checkOwner(userId: string) {
    if (this.#options.expectedSellerId && userId !== this.#options.expectedSellerId) throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Autorização não corresponde ao vendedor configurado.', 403);
  }

  #httpError(result: { status: number; body: unknown }, isAuthEndpoint = false): AdapterError {
    return new AdapterError(
      'MELI_HTTP_ERROR',
      HTTP_ERROR,
      result.status,
      extractMeliErrorDiagnostics(result.status, result.body, { isAuthEndpoint }),
    );
  }

  async #request(
    path: string,
    accessToken?: string,
    form?: URLSearchParams,
    jsonBody?: Record<string, unknown>,
    jsonMethod: 'PUT' | 'POST' = 'PUT',
    extraHeaders?: Record<string, string>,
  ): Promise<{ status: number; body: unknown; headers: Headers }> {
    const retryable = form === undefined && !(jsonBody && jsonMethod === 'POST');
    const allowEmptyOk = jsonMethod === 'POST' && path === '/items/validate';
    for (let attempt = 0; ; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
      let waitMs = 0;
      try {
        const response = await this.#transport(new Request(`https://api.mercadolibre.com${path}`, {
          method: form ? 'POST' : jsonBody ? jsonMethod : 'GET', redirect: 'error', signal: controller.signal,
          headers: {
            Accept: 'application/json', ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
            ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
            ...(jsonBody ? { 'Content-Type': 'application/json' } : {}),
            ...(path.startsWith('/shipments/') ? { 'x-format-new': 'true' } : {}),
            ...(extraHeaders ?? {}),
          }, ...(form ? { body: form.toString() } : jsonBody ? { body: JSON.stringify(jsonBody) } : {}),
        }));
        if (response.ok) return { status: response.status, body: await readJson(response, allowEmptyOk), headers: response.headers };
        if (!retryable || attempt >= 2 || (response.status !== 429 && response.status < 500)) {
          if (form) {
            await response.body?.cancel();
            return { status: response.status, body: undefined, headers: response.headers };
          }
          const errorBody = await readErrorJson(response);
          return { status: response.status, body: errorBody, headers: response.headers };
        }
        const retryAfter = response.headers.get('Retry-After');
        if (retryAfter) {
          const seconds = Number(retryAfter);
          waitMs = Number.isFinite(seconds) ? Math.max(0, seconds * 1000) : Math.max(0, Date.parse(retryAfter) - this.#now());
          // Não retentar cedo quando o servidor pede uma espera fora do orçamento local.
          if (!Number.isFinite(waitMs) || waitMs > 5000) {
            const errorBody = await readErrorJson(response);
            return { status: response.status, body: errorBody, headers: response.headers };
          }
        } else waitMs = 200 * 2 ** attempt + Math.floor((this.#options.random ?? Math.random)() * 100);
        await response.body?.cancel();
      } catch (error) {
        if (error instanceof AdapterError) throw error;
        if (!retryable || attempt >= 2) throw new AdapterError('MELI_NETWORK_ERROR', 'Falha ou timeout na comunicação externa.', 503);
        waitMs = 200 * 2 ** attempt + Math.floor((this.#options.random ?? Math.random)() * 100);
      } finally { clearTimeout(timer); }
      await this.#sleep(waitMs);
    }
  }

  async #grant(form: URLSearchParams): Promise<MeliTokens> {
    const result = await this.#request('/oauth/token', undefined, form);
    if (result.status < 200 || result.status >= 300) throw this.#httpError(result, true);
    let raw: ReturnType<typeof decodeTokenResponse>;
    try { raw = decodeTokenResponse(result.body); } catch { return invalidResponse(); }
    const tokens: MeliTokens = {
      accessToken: raw.access_token, refreshToken: raw.refresh_token,
      userId: externalId(raw.user_id), expiresAt: this.#now() + raw.expires_in * 1000,
    };
    this.#checkOwner(tokens.userId);
    try { await this.#options.onTokens?.({ ...tokens }); }
    catch { throw new AdapterError('MELI_TOKEN_PERSISTENCE_FAILED', 'Não foi possível persistir a rotação de credenciais; refaça a autorização se necessário.', 503); }
    this.#tokens = tokens;
    return { ...tokens };
  }

  #credentialForm(grant: string): URLSearchParams {
    return new URLSearchParams({ grant_type: grant, client_id: this.#options.clientId, client_secret: this.#options.clientSecret });
  }

  async exchangeAuthorizationCode(callbackUrl: string, attempt: MeliAuthorizationAttempt): Promise<MeliTokens> {
    if (attempt.clientId !== this.#options.clientId) throw new AdapterError('MELI_OAUTH_CALLBACK_REJECTED', 'Autorização pertence a outra aplicação.', 400);
    const code = validateMeliCallback(callbackUrl, attempt, this.#now());
    const form = this.#credentialForm('authorization_code');
    form.set('code', code); form.set('redirect_uri', attempt.redirectUri);
    if (attempt.codeVerifier) form.set('code_verifier', attempt.codeVerifier);
    return this.#grant(form);
  }

  async #refresh(): Promise<MeliTokens> {
    if (this.#reauthRequired) throw new AdapterError('REAUTH_REQUIRED', 'Refaça a autorização da conexão.', 409);
    if (this.#refreshing) return this.#refreshing;
    const refreshToken = this.#tokens?.refreshToken ?? this.#options.refreshToken;
    if (!refreshToken?.trim() || /SUBSTITUIR/i.test(refreshToken)) throw new AdapterError('MELI_INVALID_CONFIGURATION', 'Autorize a aplicação antes de executar a consulta externa.', 400);
    const form = this.#credentialForm('refresh_token'); form.set('refresh_token', refreshToken);
    const pending = (async () => { await this.#options.beforeRefresh?.(); return this.#grant(form); })(); this.#refreshing = pending;
    try { return await pending; }
    catch (error) { this.#reauthRequired = true; this.#tokens = undefined; throw error; }
    finally { this.#refreshing = undefined; }
  }

  async #getWithHeaders(path: string): Promise<{ body: unknown; headers: Headers }> {
    let tokens = this.#tokens;
    if (!tokens || tokens.expiresAt <= this.#now() + 30_000) tokens = await this.#refresh();
    let result = await this.#request(path, tokens.accessToken);
    if (result.status === 401) {
      const latest = this.#tokens;
      const replacement = latest && latest.accessToken !== tokens.accessToken ? latest : await this.#refresh();
      result = await this.#request(path, replacement.accessToken);
    }
    if (result.status < 200 || result.status >= 300) throw this.#httpError(result);
    return { body: result.body, headers: result.headers };
  }

  async #get(path: string): Promise<unknown> {
    return (await this.#getWithHeaders(path)).body;
  }

  async getCurrentUser(): Promise<{ id: string; siteId: string; isTestUser: boolean }> {
    const raw = await this.#get('/users/me');
    try {
      const user = decodeMeliIdentity(raw);
      this.#checkOwner(externalId(user.id));
      return { id: externalId(user.id), siteId: user.site_id, isTestUser: user.tags.includes('test_user') };
    } catch (error) { if (error instanceof AdapterError && error.code === 'ADAPTER_RESOURCE_MISMATCH') throw error; return invalidResponse(); }
  }

  async inspectSellerCapabilities(): Promise<MeliSellerCapabilities> {
    const raw = await this.#get('/users/me');
    let user: ReturnType<typeof decodeMeliIdentity>;
    try { user = decodeMeliIdentity(raw); } catch { return invalidResponse(); }
    const id = externalId(user.id);
    this.#checkOwner(id);
    return {
      id, siteId: user.site_id, isTestUser: user.tags.includes('test_user'),
      userProductSeller: user.tags.includes('user_product_seller'),
      scalableStock: user.tags.includes('scalable_stock'),
      capabilityTags: user.tags.filter(tag => KNOWN_CAPABILITY_TAGS.has(tag)),
    };
  }

  #resolveUserProductId(item: Record<string, unknown>, variantId: string): string | null {
    if (variantId) {
      const normalized = externalId(variantId);
      if (Array.isArray(item.variations)) {
        const match = item.variations.find((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === 'object' && 'id' in entry && externalId(entry.id) === normalized));
        if (!match) throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Variação não pertence ao anúncio informado.', 404);
        return typeof match.user_product_id === 'string' && /^MLBU[0-9]+$/.test(match.user_product_id) ? match.user_product_id : null;
      }
      return null;
    }
    return typeof item.user_product_id === 'string' && /^MLBU[0-9]+$/.test(item.user_product_id) ? item.user_product_id : null;
  }

  async updateStock(itemId: string, variantId: string, availableQuantity: number): Promise<void> {
    if (!/^MLB[0-9]+$/.test(itemId) || !Number.isSafeInteger(availableQuantity) || availableQuantity < 0 || availableQuantity > 2147483647) {
      throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Identificação ou saldo de anúncio inválido.');
    }
    const identity = await this.getCurrentUser();
    if (!this.#options.expectedSellerId || identity.id !== this.#options.expectedSellerId || !identity.isTestUser || identity.siteId !== 'MLB') {
      throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Atualização habilitada somente para vendedor de teste esperado.', 403);
    }
    const item = await this.#get(`/items/${itemId}`);
    if (!item || typeof item !== 'object' || !('seller_id' in item) || externalId(item.seller_id) !== identity.id) {
      throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Anúncio não pertence ao vendedor esperado.', 403);
    }
    const userProductId = this.#resolveUserProductId(item as Record<string, unknown>, variantId);
    let token = this.#tokens;
    if (!token || token.expiresAt <= this.#now() + 30000) token = await this.#refresh();
    const path = `/items/${itemId}${variantId ? `/variations/${externalId(variantId)}` : ''}`;
    const result = await this.#request(path, token.accessToken, undefined, { available_quantity: availableQuantity });
    if (result.status >= 200 && result.status < 300) return;
    // Em contas migradas para User Products com estoque distribuído (selling_address),
    // PUT /items retorna 400/403/422 e exige PUT /user-products/:id/stock/type/selling_address com x-version.
    if ([400, 403, 422].includes(result.status) && userProductId) {
      const stockRes = await this.#getWithHeaders(`/user-products/${userProductId}/stock`);
      const stock = stockRes.body;
      const version = stockRes.headers.get('x-version')?.trim() ?? '';
      if (!stock || typeof stock !== 'object' || !('id' in stock) || stock.id !== userProductId || !('user_id' in stock)) return invalidResponse();
      if (externalId(stock.user_id) !== identity.id) throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Estoque User Product não pertence ao vendedor esperado.', 403);
      const locations = 'locations' in stock && Array.isArray(stock.locations) ? stock.locations : [];
      const hasSellingAddress = locations.some((loc): loc is Record<string, unknown> => Boolean(loc && typeof loc === 'object' && loc.type === 'selling_address'));
      const hasMultiNode = locations.some((loc): loc is Record<string, unknown> => Boolean(loc && typeof loc === 'object' && (loc.type === 'seller_warehouse' || loc.type === 'meli_facility')));
      if (!/^[0-9]+$/.test(version) || !hasSellingAddress || hasMultiNode) {
        throw new AdapterError('ADAPTER_UNSUPPORTED_ORDER', 'Modelo de estoque distribuído do anúncio exige configuração específica ou sincronização desabilitada.', 422);
      }
      let fresh = this.#tokens;
      if (!fresh || fresh.expiresAt <= this.#now() + 30000) fresh = await this.#refresh();
      const upResult = await this.#request(`/user-products/${userProductId}/stock/type/selling_address`, fresh.accessToken, undefined, { quantity: availableQuantity }, 'PUT', { 'x-version': version });
      if (upResult.status >= 200 && upResult.status < 300) return;
      throw this.#httpError(upResult);
    }
    throw this.#httpError(result);
  }

  async predictCategories(query: string): Promise<MeliCategoryPrediction[]> {
    const trimmed = query.trim();
    if (!trimmed || trimmed.length > 120) throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Informe termo de predição de categoria válido.');
    const raw = await this.#get(`/sites/MLB/domain_discovery/search?q=${encodeURIComponent(trimmed)}`);
    if (!Array.isArray(raw)) return invalidResponse();
    return raw.flatMap((entry): MeliCategoryPrediction[] => {
      if (!entry || typeof entry !== 'object') return [];
      const item = entry as Record<string, unknown>;
      if (typeof item.category_id !== 'string' || !/^MLB[0-9]+$/.test(item.category_id) || typeof item.category_name !== 'string') return [];
      return [{
        categoryId: item.category_id, categoryName: item.category_name,
        domainId: typeof item.domain_id === 'string' ? item.domain_id : null,
        domainName: typeof item.domain_name === 'string' ? item.domain_name : null,
      }];
    });
  }

  async inspectCategory(categoryId: string): Promise<MeliCategoryInspection> {
    if (!/^MLB[0-9]+$/.test(categoryId)) throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Categoria MLB inválida.');
    const [catRaw, attrRaw] = await Promise.all([this.#get(`/categories/${categoryId}`), this.#get(`/categories/${categoryId}/attributes`)]);
    if (!catRaw || typeof catRaw !== 'object' || !Array.isArray(attrRaw)) return invalidResponse();
    const cat = catRaw as Record<string, unknown>;
    const settings = cat.settings && typeof cat.settings === 'object' ? cat.settings as Record<string, unknown> : {};
    const buyingModes = Array.isArray(settings.buying_modes) ? settings.buying_modes.filter((m): m is string => typeof m === 'string') : [];
    const rawShipping = Array.isArray(settings.shipping_modes) ? settings.shipping_modes : settings.shipping_options;
    const shippingModes = Array.isArray(rawShipping) ? rawShipping.filter((m): m is string => typeof m === 'string') : [];
    const itemConditions = Array.isArray(settings.item_conditions) ? settings.item_conditions.filter((c): c is string => typeof c === 'string') : [];
    const maxPicturesPerItem = typeof settings.max_pictures_per_item === 'number' && Number.isInteger(settings.max_pictures_per_item) && settings.max_pictures_per_item >= 0 ? settings.max_pictures_per_item : 12;
    const maxTitleLength = typeof settings.max_title_length === 'number' && Number.isInteger(settings.max_title_length) && settings.max_title_length > 0 ? settings.max_title_length : 60;
    const catalogDomain = typeof settings.catalog_domain === 'string' ? settings.catalog_domain : null;
    const requiredAttributes: MeliRequiredAttribute[] = [];
    const conditionalRequiredAttributes: MeliRequiredAttribute[] = [];
    for (const entry of attrRaw) {
      if (!entry || typeof entry !== 'object') continue;
      const attr = entry as Record<string, unknown>;
      const tags = attr.tags && typeof attr.tags === 'object' ? attr.tags as Record<string, unknown> : {};
      if (typeof attr.id !== 'string' || typeof attr.name !== 'string') continue;
      const values = Array.isArray(attr.values) ? attr.values.flatMap((v): string[] => (v && typeof v === 'object' && typeof (v as Record<string, unknown>).name === 'string' ? [(v as Record<string, unknown>).name as string] : [])).slice(0, 10) : [];
      const parsed: MeliRequiredAttribute = { id: attr.id, name: attr.name, valueType: typeof attr.value_type === 'string' ? attr.value_type : 'string', allowedValues: values };
      if (tags.required === true || tags.catalog_required === true) {
        requiredAttributes.push(parsed);
      } else if (tags.conditional_required === true) {
        conditionalRequiredAttributes.push(parsed);
      }
    }
    return {
      categoryId, name: typeof cat.name === 'string' ? cat.name : categoryId,
      listingAllowed: settings.listing_allowed !== false,
      buyingModes, shippingModes,
      minimumPrice: typeof settings.minimum_price === 'number' ? settings.minimum_price : null,
      maximumPrice: typeof settings.maximum_price === 'number' ? settings.maximum_price : null,
      requiredAttributes,
      conditionalRequiredAttributes,
      maxPicturesPerItem,
      maxTitleLength,
      itemConditions,
      catalogDomain,
    };
  }

  async #inspectItemForIdentity(itemId: string, identity: { id: string; siteId: string; isTestUser: boolean }): Promise<MeliItemInspection> {
    if (!/^MLB[0-9]+$/.test(itemId)) throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Identificador de anúncio MLB inválido.');
    const raw = await this.#get(`/items/${itemId}`);
    if (!raw || typeof raw !== 'object' || !('seller_id' in raw) || externalId(raw.seller_id) !== identity.id) {
      throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Anúncio não pertence ao vendedor esperado.', 403);
    }
    const item = raw as Record<string, unknown>;
    const variations: MeliItemVariationSummary[] = Array.isArray(item.variations) ? item.variations.flatMap((entry): MeliItemVariationSummary[] => {
      if (!entry || typeof entry !== 'object' || !('id' in entry)) return [];
      const v = entry as Record<string, unknown>;
      const varSku = extractSkuFromObject(v);
      return [{
        id: externalId(v.id),
        availableQuantity: typeof v.available_quantity === 'number' && Number.isInteger(v.available_quantity) ? v.available_quantity : 0,
        price: typeof v.price === 'number' ? v.price : null,
        userProductId: typeof v.user_product_id === 'string' && /^MLBU[0-9]+$/.test(v.user_product_id) ? v.user_product_id : null,
        ...(varSku ? { sellerSku: varSku } : {}),
      }];
    }) : [];
    const sellerSku = extractSkuFromObject(item) ?? variations.find(v => typeof v.sellerSku === 'string' && v.sellerSku.length > 0)?.sellerSku ?? null;
    const userProductId = typeof item.user_product_id === 'string' && /^MLBU[0-9]+$/.test(item.user_product_id) ? item.user_product_id : variations[0]?.userProductId ?? null;
    let stockModel: MeliItemInspection['stockModel'] = 'classic_item';
    let xVersionPresent = false;
    let stockLocations: { type: string; quantity: number }[] = [];
    if (userProductId) {
      try {
        const stockRes = await this.#getWithHeaders(`/user-products/${userProductId}/stock`);
        const stock = stockRes.body;
        const version = stockRes.headers.get('x-version')?.trim() ?? '';
        xVersionPresent = /^[0-9]+$/.test(version);
        if (stock && typeof stock === 'object' && 'locations' in stock && Array.isArray(stock.locations)) {
          stockLocations = stock.locations.flatMap((loc): { type: string; quantity: number }[] => {
            if (!loc || typeof loc !== 'object') return [];
            const l = loc as Record<string, unknown>;
            if (typeof l.type !== 'string' || typeof l.quantity !== 'number') return [];
            return [{ type: l.type, quantity: l.quantity }];
          });
          const hasSelling = stockLocations.some(l => l.type === 'selling_address');
          const hasMulti = stockLocations.some(l => l.type === 'seller_warehouse' || l.type === 'meli_facility');
          if (hasMulti) stockModel = 'unsupported_multi_origin';
          else if (hasSelling && xVersionPresent) stockModel = 'user_product_selling_address';
        }
      } catch (error) {
        if (!(error instanceof AdapterError && error.code === 'MELI_HTTP_ERROR' && error.status === 404)) throw error;
      }
    }
    const shipping = item.shipping && typeof item.shipping === 'object' ? item.shipping as Record<string, unknown> : {};
    const title = typeof item.title === 'string' ? item.title : null;
    const familyName = typeof item.family_name === 'string' ? item.family_name : null;
    const picturesCount = Array.isArray(item.pictures) ? item.pictures.length : 0;
    const isTestListing = Boolean((title && isSafeMeliTestListingTitle(title)) || (familyName && isSafeMeliTestListingTitle(familyName)));
    return {
      id: typeof item.id === 'string' ? item.id : itemId,
      sellerId: identity.id,
      title,
      familyName,
      categoryId: typeof item.category_id === 'string' ? item.category_id : '',
      status: typeof item.status === 'string' ? item.status : 'unknown',
      price: typeof item.price === 'number' ? item.price : Number(item.price ?? 0),
      currencyId: typeof item.currency_id === 'string' ? item.currency_id : 'BRL',
      availableQuantity: typeof item.available_quantity === 'number' && Number.isInteger(item.available_quantity) ? item.available_quantity : 0,
      userProductId,
      sellerSku,
      picturesCount,
      isTestListing,
      dateCreated: typeof item.date_created === 'string' ? item.date_created : null,
      permalink: typeof item.permalink === 'string' ? item.permalink : null,
      freeShipping: shipping.free_shipping === true,
      shippingMode: typeof shipping.mode === 'string' ? shipping.mode : null,
      localPickUp: shipping.local_pick_up === true,
      variations, stockModel, xVersionPresent, stockLocations,
    };
  }

  async inspectItem(itemId: string): Promise<MeliItemInspection> {
    if (!/^MLB[0-9]+$/.test(itemId)) throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Identificador de anúncio MLB inválido.');
    const identity = await this.getCurrentUser();
    if (!this.#options.expectedSellerId || identity.id !== this.#options.expectedSellerId || !identity.isTestUser || identity.siteId !== 'MLB') {
      throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Inspeção habilitada somente para vendedor de teste esperado.', 403);
    }
    return this.#inspectItemForIdentity(itemId, identity);
  }

  /** Consulta custodiada de anúncios do vendedor de teste esperado com paginação limitada e validação estrita de ownership. */
  async listSellerItems(options: MeliListSellerItemsOptions = {}): Promise<MeliSellerItemsSearchResult> {
    const limit = options.limit ?? 10;
    const offset = options.offset ?? 0;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) {
      throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Limite de listagem de anúncios deve estar entre 1 e 20.');
    }
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100) {
      throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Offset de listagem de anúncios deve estar entre 0 e 100.');
    }
    if (options.status !== undefined && !VALID_SEARCH_STATUSES.has(options.status)) {
      throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Status de busca de anúncios inválido.');
    }
    const targetSku = options.sellerSku?.trim() ?? '';
    const titleNeedle = options.titleContains?.trim().toLowerCase() ?? '';
    if (targetSku.length > 120 || titleNeedle.length > 120) {
      throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Filtro de SKU ou título excede o tamanho permitido.');
    }

    const identity = await this.getCurrentUser();
    if (!this.#options.expectedSellerId || identity.id !== this.#options.expectedSellerId || !identity.isTestUser || identity.siteId !== 'MLB') {
      throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Listagem de anúncios habilitada somente para vendedor de teste MLB esperado.', 403);
    }

    const searchParams = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    if (options.status) searchParams.set('status', options.status);
    const searchRaw = await this.#get(`/users/${identity.id}/items/search?${searchParams.toString()}`);
    if (!searchRaw || typeof searchRaw !== 'object') return invalidResponse();
    const envelope = searchRaw as Record<string, unknown>;
    if ('seller_id' in envelope && envelope.seller_id !== undefined && envelope.seller_id !== null) {
      if (externalId(envelope.seller_id) !== identity.id) {
        throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Resultado de busca de anúncios não pertence ao vendedor esperado.', 403);
      }
    }
    if (!Array.isArray(envelope.results)) return invalidResponse();
    const rawIds = envelope.results.slice(0, limit);
    const itemIds: string[] = [];
    for (const id of rawIds) {
      if (typeof id !== 'string' || !/^MLB[0-9]+$/.test(id)) return invalidResponse();
      itemIds.push(id);
    }

    const pagingRaw = envelope.paging && typeof envelope.paging === 'object' ? envelope.paging as Record<string, unknown> : {};
    const total = typeof pagingRaw.total === 'number' && Number.isInteger(pagingRaw.total) && pagingRaw.total >= 0 ? pagingRaw.total : itemIds.length;

    const items: MeliItemInspection[] = [];
    for (const itemId of itemIds) {
      items.push(await this.#inspectItemForIdentity(itemId, identity));
    }

    const matchingItems = items.filter(item => {
      if (item.status === 'closed') return false;
      const skuMatch = targetSku.length > 0 && (item.sellerSku === targetSku || item.variations.some(v => v.sellerSku === targetSku));
      const titleMatch = titleNeedle.length > 0 && (
        (item.title?.toLowerCase().includes(titleNeedle) ?? false) ||
        (item.familyName?.toLowerCase().includes(titleNeedle) ?? false)
      );
      if (targetSku.length > 0 && titleNeedle.length > 0) return skuMatch || titleMatch || item.isTestListing;
      if (targetSku.length > 0) return skuMatch || item.isTestListing;
      if (titleNeedle.length > 0) return titleMatch;
      return item.isTestListing;
    });

    const selectedItem =
      matchingItems.find(i => i.status === 'active' && targetSku.length > 0 && (i.sellerSku === targetSku || i.variations.some(v => v.sellerSku === targetSku)) && i.isTestListing) ??
      matchingItems.find(i => targetSku.length > 0 && (i.sellerSku === targetSku || i.variations.some(v => v.sellerSku === targetSku))) ??
      matchingItems.find(i => i.status === 'active' && i.isTestListing) ??
      matchingItems[0] ??
      null;

    return {
      sellerId: identity.id,
      paging: { total, limit, offset },
      items,
      matchingItems,
      selectedItem,
    };
  }

  async #prepareTestItemPayload(input: MeliTestItemPublishInput): Promise<{
    capabilities: MeliSellerCapabilities;
    useFamilyName: boolean;
    modelUsed: 'classic_title' | 'user_products_family_name';
    body: Record<string, unknown>;
  }> {
    if (!isSafeMeliTestListingTitle(input.title)) {
      throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Título do anúncio deve identificar explicitamente Item de Teste - Não Ofertar.');
    }
    if (!/^MLB[0-9]+$/.test(input.categoryId) || !Number.isFinite(input.price) || input.price <= 0 || Math.round(input.price * 100) !== Number((input.price * 100).toFixed(4)) || !Number.isInteger(input.availableQuantity) || input.availableQuantity < 1 || input.availableQuantity > 1000) {
      throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Categoria, preço ou quantidade do anúncio de teste inválidos.');
    }
    if (input.pictureUrls) {
      if (input.pictureUrls.length > 12) {
        throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Quantidade de imagens excede o limite de 12 fotos por anúncio.');
      }
      for (const pic of input.pictureUrls) {
        let parsed: URL;
        try { parsed = new URL(pic.trim()); } catch { throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'URL de imagem de anúncio inválida.'); }
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) {
          throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'URL de imagem do anúncio deve usar HTTPS público sem credenciais.');
        }
      }
    }
    const capabilities = await this.inspectSellerCapabilities();
    if (!this.#options.expectedSellerId || capabilities.id !== this.#options.expectedSellerId || !capabilities.isTestUser || capabilities.siteId !== 'MLB') {
      throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Publicação de teste permitida exclusivamente para vendedor test_user MLB esperado.', 403);
    }
    const useFamilyName = input.titleMode === 'family_name' || (input.titleMode !== 'classic' && capabilities.userProductSeller);
    const hasShippingOverrides = input.shippingMode !== undefined || input.localPickUp !== undefined || input.freeShipping !== undefined;
    const body: Record<string, unknown> = {
      ...(useFamilyName ? { family_name: input.title.trim() } : { title: input.title.trim() }),
      category_id: input.categoryId,
      price: input.price,
      currency_id: 'BRL',
      available_quantity: input.availableQuantity,
      buying_mode: 'buy_it_now',
      condition: input.condition ?? 'new',
      listing_type_id: input.listingTypeId ?? 'gold_special',
      ...(input.pictureUrls?.length ? { pictures: input.pictureUrls.map(source => ({ source: source.trim() })) } : {}),
      ...(input.attributes?.length ? { attributes: input.attributes } : {}),
      ...(input.saleTerms?.length ? { sale_terms: input.saleTerms } : {}),
      ...(hasShippingOverrides ? {
        shipping: {
          ...(input.shippingMode !== undefined ? { mode: input.shippingMode } : {}),
          ...(input.localPickUp !== undefined ? { local_pick_up: input.localPickUp } : {}),
          ...(input.freeShipping !== undefined ? { free_shipping: input.freeShipping } : {}),
        },
      } : {}),
    };
    return {
      capabilities,
      useFamilyName,
      modelUsed: useFamilyName ? 'user_products_family_name' : 'classic_title',
      body,
    };
  }

  /** Valida oficialmente o payload de publicação via POST /items/validate no Mercado Livre sem criar anúncio e sem retry de POST. */
  async validateTestItem(input: MeliTestItemPublishInput): Promise<MeliTestItemValidationResult> {
    const { capabilities, modelUsed, body } = await this.#prepareTestItemPayload(input);
    let token = this.#tokens;
    if (!token || token.expiresAt <= this.#now() + 30000) token = await this.#refresh();
    const result = await this.#request('/items/validate', token.accessToken, undefined, body, 'POST');
    if (result.status >= 200 && result.status < 300) {
      return {
        validationScope: 'OFFICIAL_MELI_ITEMS_VALIDATE',
        valid: true,
        httpStatus: result.status,
        sellerId: capabilities.id,
        modelUsed,
        payloadSent: body,
        diagnostics: null,
      };
    }
    if (result.status === 400 || result.status === 422) {
      return {
        validationScope: 'OFFICIAL_MELI_ITEMS_VALIDATE',
        valid: false,
        httpStatus: result.status,
        sellerId: capabilities.id,
        modelUsed,
        payloadSent: body,
        diagnostics: extractMeliErrorDiagnostics(result.status, result.body),
      };
    }
    throw this.#httpError(result);
  }

  /** Utilitário explícito para publicar exatamente um item identificado como teste em conta test_user MLB. Sem retry de POST. */
  async publishTestItem(input: MeliTestItemPublishInput): Promise<MeliPublishedTestItem> {
    const { capabilities, modelUsed, body } = await this.#prepareTestItemPayload(input);
    if (input.checkExistingBeforePublish) {
      const existing = await this.listSellerItems({
        ...(input.expectedSku ? { sellerSku: input.expectedSku } : {}),
        titleContains: 'item de teste',
        limit: 20,
      });
      if (existing.matchingItems.length > 0) {
        const match = existing.selectedItem ?? existing.matchingItems[0]!;
        throw new AdapterError(
          'ADAPTER_INVALID_CONTEXT',
          `Já existe anúncio de teste compatível (${match.id}, status=${match.status}) na conta do vendedor; revise antes de publicar outro.`,
          409,
        );
      }
    }
    if (input.validateBeforePost) {
      const validation = await this.validateTestItem(input);
      if (!validation.valid) {
        throw new AdapterError(
          'MELI_HTTP_ERROR',
          HTTP_ERROR,
          validation.httpStatus,
          validation.diagnostics ?? { httpStatus: validation.httpStatus, causes: [] },
        );
      }
    }
    let token = this.#tokens;
    if (!token || token.expiresAt <= this.#now() + 30000) token = await this.#refresh();
    const result = await this.#request('/items', token.accessToken, undefined, body, 'POST');
    if (result.status < 200 || result.status >= 300) throw this.#httpError(result);
    const created = result.body;
    if (!created || typeof created !== 'object' || !('id' in created) || typeof created.id !== 'string' || !/^MLB[0-9]+$/.test(created.id) || !('seller_id' in created) || externalId(created.seller_id) !== capabilities.id) {
      return invalidResponse();
    }
    const item = created as Record<string, unknown>;
    const variations: MeliItemVariationSummary[] = Array.isArray(item.variations) ? item.variations.flatMap((entry): MeliItemVariationSummary[] => {
      if (!entry || typeof entry !== 'object' || !('id' in entry)) return [];
      const v = entry as Record<string, unknown>;
      const varSku = extractSkuFromObject(v);
      return [{
        id: externalId(v.id),
        availableQuantity: typeof v.available_quantity === 'number' && Number.isInteger(v.available_quantity) ? v.available_quantity : 0,
        price: typeof v.price === 'number' ? v.price : null,
        userProductId: typeof v.user_product_id === 'string' && /^MLBU[0-9]+$/.test(v.user_product_id) ? v.user_product_id : null,
        ...(varSku ? { sellerSku: varSku } : {}),
      }];
    }) : [];
    return {
      id: item.id as string, sellerId: capabilities.id,
      status: typeof item.status === 'string' ? item.status : 'active',
      categoryId: typeof item.category_id === 'string' ? item.category_id : input.categoryId,
      price: typeof item.price === 'number' ? item.price : input.price,
      currencyId: typeof item.currency_id === 'string' ? item.currency_id : 'BRL',
      availableQuantity: typeof item.available_quantity === 'number' && Number.isInteger(item.available_quantity) ? item.available_quantity : input.availableQuantity,
      userProductId: typeof item.user_product_id === 'string' && /^MLBU[0-9]+$/.test(item.user_product_id) ? item.user_product_id : null,
      permalink: typeof item.permalink === 'string' ? item.permalink : null,
      variations,
      modelUsed,
    };
  }

  async pauseTestItem(itemId: string): Promise<{ id: string; status: 'paused' }> {
    await this.inspectItem(itemId);
    let token = this.#tokens;
    if (!token || token.expiresAt <= this.#now() + 30000) token = await this.#refresh();
    const result = await this.#request(`/items/${itemId}`, token.accessToken, undefined, { status: 'paused' }, 'PUT');
    if (result.status < 200 || result.status >= 300) throw this.#httpError(result);
    return { id: itemId, status: 'paused' };
  }

  /** Utilitário explícito de preparação; nunca chamado pelo worker. Sem retry de POST. */
  async createTestUser(): Promise<{ id: string; nickname: string; password: string; site_status: string }> {
    let token = this.#tokens;
    if (!token || token.expiresAt <= this.#now() + 30000) token = await this.#refresh();
    const result = await this.#request('/users/test_user', token.accessToken, undefined, { site_id: 'MLB' }, 'POST');
    if (result.status < 200 || result.status >= 300) throw this.#httpError(result);
    const raw = result.body;
    if (!raw || typeof raw !== 'object' || !('id' in raw) || !('nickname' in raw) || typeof raw.nickname !== 'string' || !('password' in raw) || typeof raw.password !== 'string' || !('site_status' in raw) || typeof raw.site_status !== 'string') return invalidResponse();
    return { id: externalId(raw.id), nickname: raw.nickname, password: raw.password, site_status: raw.site_status };
  }

  async getOrder(id: string) {
    if (!this.#options.expectedSellerId) throw new AdapterError('MELI_INVALID_CONFIGURATION', 'Configure o vendedor esperado para consultar pedidos.', 400);
    const orderId = externalId(id);
    const raw = await this.#get(`/orders/${orderId}`);
    let order: ReturnType<typeof decodeMeliOrder>;
    try { order = decodeMeliOrder(raw); } catch { return invalidResponse(); }
    if (externalId(order.id) !== orderId || externalId(order.seller.id) !== this.#options.expectedSellerId) throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Pedido retornado não corresponde à consulta autorizada.', 403);
    return order;
  }

  async loadOrderInput(id: string): Promise<MeliOrderInput> {
    const order = await this.getOrder(id);
    let shipment: unknown, billingInfo: unknown;
    if (order.shipping?.id) shipment = await this.#get(`/shipments/${externalId(order.shipping.id)}`);
    if (order.buyer.billing_info?.id) billingInfo = await this.#get(`/orders/billing-info/MLB/${externalId(order.buyer.billing_info.id)}`);
    if (shipment !== undefined) {
      let resource: ReturnType<typeof decodeMeliShipment>;
      try { resource = decodeMeliShipment(shipment); } catch { return invalidResponse(); }
      if (externalId(resource.id) !== externalId(order.shipping?.id) || externalId(resource.destination.receiver_id) !== externalId(order.buyer.id)) {
        throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Entrega não corresponde ao pedido consultado.', 403);
      }
    }
    if (billingInfo !== undefined) {
      let resource: ReturnType<typeof decodeMeliBillingInfo>;
      try { resource = decodeMeliBillingInfo(billingInfo); } catch { return invalidResponse(); }
      if (externalId(resource.buyer.cust_id) !== externalId(order.buyer.id) || externalId(resource.seller.cust_id) !== externalId(order.seller.id)) {
        throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Faturamento não corresponde ao pedido consultado.', 403);
      }
    }
    return { order, ...(shipment === undefined ? {} : { shipment }), ...(billingInfo === undefined ? {} : { billingInfo }) };
  }

  async loadOrderNotification(raw: unknown): Promise<MeliOrderInput> {
    if (!this.#options.expectedSellerId) throw new AdapterError('MELI_INVALID_CONFIGURATION', 'Configure o vendedor esperado.', 400);
    const notification = parseMeliOrderNotification(raw, { applicationId: this.#options.clientId, sellerId: this.#options.expectedSellerId });
    return this.loadOrderInput(notification.orderId);
  }
}
