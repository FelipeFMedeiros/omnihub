import { Type } from '@sinclair/typebox';
import type { ExternalCatalogItem } from '@omnihub/canonical-ir';
import { AdapterError, type AdapterErrorCauseItem, type AdapterErrorDiagnostics, type MeliLogicalEndpoint } from '../errors';
import {
  normalizeMeliRawItemToCatalogItems,
  type MeliCatalogItemReadError,
  type MeliCatalogItemsBatchResult,
  type MeliCatalogPageOptions,
  type MeliCatalogPageResult,
} from './catalog';
import { validateMeliCallback, type MeliAuthorizationAttempt } from './oauth';
import { decoder, decodeMeliBillingInfo, decodeMeliIdentity, decodeMeliOrder, decodeMeliShipment, externalId, type MeliBillingInfo, type MeliShipment } from './schemas';
import {
  analyzeMeliOrderIrReadiness,
  buildOrderEnrichmentDiagnostics,
  parseMeliOrderNotification,
  selectPrimaryMeliEnrichmentError,
  type MeliCanonicalMissingField,
  type MeliOrderEnrichmentDiagnostics,
  type MeliOrderInput,
} from './parser';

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
export type MeliItemLifecycleCategory =
  | 'ACTIVE'
  | 'PAUSED_VOLUNTARY'
  | 'PAUSED_NO_STOCK'
  | 'UNDER_REVIEW'
  | 'BLOCKED_ACCOUNT_OR_MODERATION'
  | 'CLOSED'
  | 'UNKNOWN_STATUS';

export type MeliItemStateReasonCode =
  | 'ALREADY_ACTIVE'
  | 'PAUSED_VOLUNTARY'
  | 'ITEM_OUT_OF_STOCK'
  | 'ITEM_UNDER_REVIEW'
  | 'ITEM_BLOCKED_OR_MODERATED'
  | 'SELLER_ACCOUNT_RESTRICTED'
  | 'ITEM_CLOSED'
  | 'ITEM_UNKNOWN_STATUS';

export interface MeliSellerAccountStatusSummary {
  readonly siteStatus: string | null;
  readonly mercadoEnviosStatus: string | null;
  readonly sellAllowed: boolean | null;
  readonly sellBlockCodes: readonly string[];
  readonly requiredAction: string | null;
}

export interface MeliItemStateDiagnosis {
  readonly category: MeliItemLifecycleCategory;
  readonly canActivate: boolean;
  readonly isAlreadyActive: boolean;
  readonly reasonCode: MeliItemStateReasonCode;
  readonly blockingReasons: readonly string[];
  readonly shippingAdvisoryCodes: readonly string[];
  readonly irAddressReadiness: 'ME2_OR_CUSTOM_CONFIGURED' | 'NOT_SPECIFIED_RISK_NO_RECEIVER_ADDRESS' | 'UNKNOWN_UNTIL_ORDER';
  readonly summary: string;
}

export interface MeliItemInspection {
  readonly id: string;
  readonly sellerId: string;
  readonly title: string | null;
  readonly familyName: string | null;
  readonly categoryId: string;
  readonly status: string;
  readonly subStatus: readonly string[];
  readonly statusReasons: readonly string[];
  readonly itemTags: readonly string[];
  readonly channels: readonly string[];
  readonly buyingMode: string | null;
  readonly listingTypeId: string | null;
  readonly condition: string | null;
  readonly domainId: string | null;
  readonly health: number | null;
  readonly price: number;
  readonly currencyId: string;
  readonly availableQuantity: number;
  readonly soldQuantity: number;
  readonly userProductId: string | null;
  readonly sellerSku: string | null;
  readonly picturesCount: number;
  readonly isTestListing: boolean;
  readonly dateCreated: string | null;
  readonly permalink: string | null;
  readonly freeShipping: boolean;
  readonly shippingMode: string | null;
  readonly shippingLogisticType: string | null;
  readonly shippingTags: readonly string[];
  readonly localPickUp: boolean;
  readonly storePickUp: boolean;
  readonly sellerAccountStatus: MeliSellerAccountStatusSummary;
  readonly stateDiagnosis: MeliItemStateDiagnosis;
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
export type MeliValidationOutcome = 'VALID_NO_WARNINGS' | 'VALID_WITH_WARNINGS' | 'INVALID_BLOCKED';
export interface MeliTestItemValidationResult {
  readonly validationScope: 'OFFICIAL_MELI_ITEMS_VALIDATE';
  readonly outcome: MeliValidationOutcome;
  readonly valid: boolean;
  readonly canProceedToPublish: boolean;
  readonly warningsOnly: boolean;
  readonly hasWarnings: boolean;
  readonly warningsCount: number;
  readonly blockingErrorsCount: number;
  readonly unknownCausesCount: number;
  readonly warnings: readonly AdapterErrorCauseItem[];
  readonly blockingCauses: readonly AdapterErrorCauseItem[];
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
  readonly validationOutcome?: MeliValidationOutcome;
  readonly validationHttpStatus?: number;
  readonly validationWarnings?: readonly AdapterErrorCauseItem[];
}
export interface MeliActivateTestItemOptions {
  readonly expectedSku?: string;
  readonly expectedAvailableQuantity?: number;
}
export interface MeliTestItemActivationResult {
  readonly action: 'ACTIVATED' | 'ALREADY_ACTIVE';
  readonly putExecuted: boolean;
  readonly itemId: string;
  readonly sellerId: string;
  readonly previousStatus: string;
  readonly currentStatus: string;
  readonly putResponseStatus: string | null;
  readonly before: MeliItemInspection;
  readonly after: MeliItemInspection;
}
export interface MeliListingUpdateInput {
  readonly externalVariantId?: string;
  readonly title?: string;
  readonly priceCents?: number;
  readonly description?: string | null;
  readonly imageUrl?: string | null;
  readonly targetStatus?: 'active' | 'paused';
  readonly expectedRemoteRevision?: string | null;
  readonly forceOverwrite?: boolean;
}
export type MeliListingUpdateResult =
  | {
      readonly outcome: 'CONFLICT';
      readonly itemId: string;
      readonly externalVariantId: string;
      readonly currentRemoteRevision: string;
      readonly currentItem: ExternalCatalogItem;
    }
  | {
      readonly outcome: 'APPLIED';
      readonly itemId: string;
      readonly externalVariantId: string;
      readonly externalStatus: ExternalCatalogItem['externalStatus'];
      readonly remoteRevision: string;
      readonly appliedFields: readonly string[];
      readonly warnings: readonly string[];
    };
export interface MeliOrderEndpointProbeResult {
  readonly logicalEndpoint: MeliLogicalEndpoint;
  readonly called: boolean;
  readonly httpStatus: number | null;
  readonly ok: boolean;
  readonly skipReason?: 'NO_SHIPPING_ID_IN_ORDER' | 'NO_BILLING_INFO_ID_IN_ORDER';
  readonly ownershipVerified?: boolean;
  readonly diagnostics: AdapterErrorDiagnostics | null;
}
export interface MeliOrderSanitizedSummary {
  readonly id: string;
  readonly packId: string | null;
  readonly status: string;
  readonly dateCreated: string;
  readonly currencyId: string;
  readonly totalAmount: number;
  readonly buyingMode: string | null;
  readonly tags: readonly string[];
  readonly staticTags: readonly string[];
  readonly isTestOrder: boolean;
  readonly sellerId: string;
  readonly sellerMatchesExpected: boolean;
  readonly buyerId: string;
  readonly hasBuyerFirstName: boolean;
  readonly hasBuyerLastName: boolean;
  readonly hasBuyerEmail: boolean;
  readonly hasBuyerPhone: boolean;
  readonly billingInfoId: string | null;
  readonly hasEmbeddedDocType: boolean;
  readonly hasEmbeddedDocNumber: boolean;
  readonly shippingId: string | null;
  readonly hasEmbeddedReceiverAddress: boolean;
  readonly items: readonly {
    readonly itemId: string;
    readonly variationId: string | null;
    readonly title: string;
    readonly sellerSku: string | null;
    readonly quantity: number;
    readonly unitPrice: number;
    readonly currencyId: string;
  }[];
}
export interface MeliOrderIrReadinessDiagnosis {
  readonly readyForDirectCanonicalIr: boolean;
  readonly missingCanonicalFields: readonly MeliCanonicalMissingField[];
  readonly blockingReasons: readonly string[];
  readonly summary: string;
}
export interface MeliOrderDiagnosticInspection {
  readonly seller: {
    readonly id: string;
    readonly siteId: string;
    readonly isTestUser: boolean;
    readonly matchesExpectedSeller: boolean;
  };
  readonly orderProbe: MeliOrderEndpointProbeResult;
  readonly shipmentProbe: MeliOrderEndpointProbeResult;
  readonly billingInfoProbe: MeliOrderEndpointProbeResult;
  readonly applicationScopes: readonly string[] | null;
  readonly order: MeliOrderSanitizedSummary;
  readonly irReadiness: MeliOrderIrReadinessDiagnosis;
}

const KNOWN_CAPABILITY_TAGS = new Set(['test_user', 'user_product_seller', 'scalable_stock', 'normal', 'mshops']);
const VALID_SEARCH_STATUSES = new Set(['active', 'paused', 'under_review', 'payment_required', 'inactive', 'closed']);
const REVIEW_SUB_STATUSES = new Set([
  'picture_downloading_pending',
  'waiting_for_patch',
  'held',
  'pending_documentation',
  'under_review',
  'reviewing',
]);
const MODERATION_OR_BLOCK_SUB_STATUSES = new Set([
  'forbidden',
  'suspended_for_prevention',
  'banned',
  'infringement',
  'moderation_penalty',
  'blocked',
  'deleted',
  'freezed',
  'unanswered_questions',
  'warning',
]);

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
    .replace(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, '[REDACTED_DOC]')
    .replace(/\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g, '[REDACTED_DOC]')
    .replace(/\b\d{5}-\d{3}\b/g, '[REDACTED_CEP]')
    .replace(/\b\d{8,}\b/g, '[REDACTED_DOC]')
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

function safeScopeIdentifier(value: unknown, maxLength = 100): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return undefined;
  if (!/^[A-Za-z0-9_.:/-]+$/.test(trimmed) || trimmed.includes('//')) return undefined;
  if (/^(?:APP_USR|TG-|Bearer|eyJ)/i.test(trimmed)) return undefined;
  return trimmed;
}

function extractSafeIdentifierList(raw: unknown, maxItems = 30, maxLength = 80): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw) {
    if (out.length >= maxItems) break;
    const id = safeIdentifier(entry, maxLength);
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

function extractSafeScopeList(raw: unknown, maxItems = 40, maxLength = 100): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw) {
    if (out.length >= maxItems) break;
    const scope = safeScopeIdentifier(entry, maxLength);
    if (scope && !out.includes(scope)) out.push(scope);
  }
  return out;
}

export function resolveMeliLogicalEndpoint(path: string): MeliLogicalEndpoint {
  const pathname = (path.split('?')[0] ?? '').trim();
  if (pathname === '/oauth/token') return '/oauth/token';
  if (pathname === '/users/me') return '/users/me';
  if (pathname === '/users/test_user') return '/users/test_user';
  if (/^\/users\/[1-9][0-9]*\/items\/search$/.test(pathname)) return '/users/:id/items/search';
  if (/^\/users\/[1-9][0-9]*\/shipping_preferences$/.test(pathname)) return '/users/:id/shipping_preferences';
  if (/^\/users\/[1-9][0-9]*\/applications\/[1-9][0-9]*$/.test(pathname)) return '/users/:id/applications/:appId';
  if (/^\/users\/[1-9][0-9]*$/.test(pathname)) return '/users/:id';
  if (pathname === '/items') return '/items';
  if (pathname === '/items/bulk') return '/items/bulk';
  if (pathname === '/items/validate') return '/items/validate';
  if (/^\/items\/MLB[0-9]+\/description$/.test(pathname)) return '/items/:id/description';
  if (/^\/items\/MLB[0-9]+\/variations\/[1-9][0-9]*$/.test(pathname)) return '/items/:id/variations/:variationId';
  if (/^\/items\/MLB[0-9]+$/.test(pathname)) return '/items/:id';
  if (/^\/user-products\/MLBU[0-9]+\/stock\/type\/selling_address$/.test(pathname)) return '/user-products/:id/stock/type/selling_address';
  if (/^\/user-products\/MLBU[0-9]+\/stock$/.test(pathname)) return '/user-products/:id/stock';
  if (/^\/user-products\/MLBU[0-9]+$/.test(pathname)) return '/user-products/:id';
  if (/^\/user-products-families\/[1-9][0-9]*$/.test(pathname)) return '/user-products-families/:id';
  if (pathname === '/sites/MLB/domain_discovery/search') return '/sites/MLB/domain_discovery/search';
  if (/^\/categories\/MLB[0-9]+\/attributes$/.test(pathname)) return '/categories/:id/attributes';
  if (/^\/categories\/MLB[0-9]+$/.test(pathname)) return '/categories/:id';
  if (/^\/orders\/billing-info\/MLB\/[1-9][0-9]*$/.test(pathname)) return '/orders/billing-info/MLB/:id';
  if (/^\/orders\/[1-9][0-9]*$/.test(pathname)) return '/orders/:id';
  if (/^\/shipments\/[1-9][0-9]*$/.test(pathname)) return '/shipments/:id';
  return 'unknown_meli_endpoint';
}

export function extractMeliErrorDiagnostics(
  status: number,
  body: unknown,
  options?: { readonly isAuthEndpoint?: boolean; readonly logicalEndpoint?: MeliLogicalEndpoint },
): AdapterErrorDiagnostics {
  if (options?.isAuthEndpoint) {
    return {
      httpStatus: status,
      ...(options.logicalEndpoint ? { logicalEndpoint: options.logicalEndpoint } : {}),
      causes: [],
    };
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
      ...(options?.logicalEndpoint ? { logicalEndpoint: options.logicalEndpoint } : {}),
      ...(authFallbackMessage ? { externalMessage: authFallbackMessage } : {}),
      causes: [],
    };
  }

  const raw = body as Record<string, unknown>;
  const externalError = safeIdentifier(raw.error, 80);
  const descriptiveErrorText =
    !isAuthStatus && !externalError && typeof raw.error === 'string' && raw.error.trim().length > 0
      ? sanitizeMeliDiagnosticText(raw.error)
      : undefined;
  const blockedBy = safeIdentifier(raw.blocked_by, 80);
  const externalCode = safeIdentifier(raw.code, 80) ?? blockedBy;
  const rawMessageText =
    !isAuthStatus && typeof raw.message === 'string' && raw.message.trim().length > 0
      ? sanitizeMeliDiagnosticText(raw.message)
      : undefined;
  const externalMessage = isAuthStatus
    ? authFallbackMessage
    : rawMessageText && descriptiveErrorText && descriptiveErrorText !== rawMessageText
      ? sanitizeMeliDiagnosticText(`${rawMessageText}: ${descriptiveErrorText}`)
      : rawMessageText ?? descriptiveErrorText;

  const rawCauses = Array.isArray(raw.cause) ? raw.cause.slice(0, 25) : [];
  const causes: AdapterErrorCauseItem[] = [];
  if (!Array.isArray(raw.cause) && typeof raw.cause === 'number' && Number.isSafeInteger(raw.cause) && raw.cause >= 0) {
    causes.push({
      type: 'error',
      causeId: raw.cause,
      code: `cause_${raw.cause}`,
      references: [],
      ...(descriptiveErrorText ? { message: descriptiveErrorText } : {}),
    });
  }
  for (const entry of rawCauses) {
    if (typeof entry === 'string') {
      const code = safeIdentifier(entry, 100);
      if (code) causes.push({ type: 'unknown', code, references: [] });
      else causes.push({ type: 'unknown', code: 'unspecified_cause', references: [] });
      continue;
    }
    if (!entry || typeof entry !== 'object') {
      causes.push({ type: 'unknown', code: 'unspecified_cause', references: [] });
      continue;
    }
    const c = entry as Record<string, unknown>;
    const department = safeIdentifier(c.department, 50);
    const causeId = typeof c.cause_id === 'number' && Number.isSafeInteger(c.cause_id) && c.cause_id >= 0 ? c.cause_id : undefined;
    const type: 'error' | 'warning' | 'unknown' =
      c.type === 'warning' ? 'warning' : c.type === 'error' ? 'error' : 'unknown';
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
    ...(options?.logicalEndpoint ? { logicalEndpoint: options.logicalEndpoint } : {}),
    ...(externalError ? { externalError } : {}),
    ...(externalCode ? { externalCode } : {}),
    ...(blockedBy ? { blockedBy } : {}),
    ...(externalMessage ? { externalMessage } : {}),
    causes,
  };
}

export function classifyMeliValidationResponse(
  status: number,
  body: unknown,
): Omit<MeliTestItemValidationResult, 'validationScope' | 'sellerId' | 'modelUsed' | 'payloadSent'> {
  if (status >= 200 && status < 300) {
    return {
      outcome: 'VALID_NO_WARNINGS',
      valid: true,
      canProceedToPublish: true,
      warningsOnly: false,
      hasWarnings: false,
      warningsCount: 0,
      blockingErrorsCount: 0,
      unknownCausesCount: 0,
      warnings: [],
      blockingCauses: [],
      httpStatus: status,
      diagnostics: null,
    };
  }
  const diagnostics = extractMeliErrorDiagnostics(status, body);
  const warnings = diagnostics.causes.filter(c => c.type === 'warning' && c.code !== 'unspecified_cause');
  const errorCauses = diagnostics.causes.filter(c => c.type === 'error');
  const unknownCauses = diagnostics.causes.filter(
    c => c.type === 'unknown' || (c.type === 'warning' && c.code === 'unspecified_cause'),
  );
  const blockingCauses = [...errorCauses, ...unknownCauses];
  const isWarningsOnly =
    status === 400 &&
    diagnostics.externalError === 'validation_error' &&
    diagnostics.causes.length > 0 &&
    warnings.length === diagnostics.causes.length &&
    errorCauses.length === 0 &&
    unknownCauses.length === 0;

  return {
    outcome: isWarningsOnly ? 'VALID_WITH_WARNINGS' : 'INVALID_BLOCKED',
    valid: isWarningsOnly,
    canProceedToPublish: isWarningsOnly,
    warningsOnly: isWarningsOnly,
    hasWarnings: warnings.length > 0,
    warningsCount: warnings.length,
    blockingErrorsCount: errorCauses.length,
    unknownCausesCount: unknownCauses.length,
    warnings,
    blockingCauses,
    httpStatus: status,
    diagnostics,
  };
}

export function classifyMeliItemLifecycleState(params: {
  readonly status: string;
  readonly subStatus: readonly string[];
  readonly itemTags: readonly string[];
  readonly availableQuantity: number;
  readonly stockModel: MeliItemInspection['stockModel'];
  readonly stockLocations: readonly { type: string; quantity: number }[];
  readonly shippingMode: string | null;
  readonly shippingLogisticType: string | null;
  readonly shippingTags: readonly string[];
  readonly sellerAccountStatus: MeliSellerAccountStatusSummary;
}): MeliItemStateDiagnosis {
  const {
    status,
    subStatus,
    itemTags,
    availableQuantity,
    stockModel,
    stockLocations,
    shippingMode,
    shippingLogisticType,
    shippingTags,
    sellerAccountStatus,
  } = params;

  const shippingAdvisoryCodes: string[] = [];
  if (shippingMode === 'not_specified' || shippingLogisticType === 'not_specified') {
    shippingAdvisoryCodes.push('shipping.mode_not_specified');
  }
  if (shippingTags.includes('adoption_required')) {
    shippingAdvisoryCodes.push('shipping.adoption_required');
  }
  if (sellerAccountStatus.mercadoEnviosStatus === 'not_accepted') {
    shippingAdvisoryCodes.push('seller.mercadoenvios_not_accepted');
  }
  const irAddressReadiness: MeliItemStateDiagnosis['irAddressReadiness'] =
    shippingMode === 'not_specified' || shippingLogisticType === 'not_specified'
      ? 'NOT_SPECIFIED_RISK_NO_RECEIVER_ADDRESS'
      : shippingMode === 'me2' || shippingMode === 'custom' || shippingMode === 'me1'
        ? 'ME2_OR_CUSTOM_CONFIGURED'
        : 'UNKNOWN_UNTIL_ORDER';

  const sellingAddressQty = stockModel === 'user_product_selling_address'
    ? (stockLocations.find(l => l.type === 'selling_address')?.quantity ?? availableQuantity)
    : availableQuantity;
  const effectiveStock = Math.min(availableQuantity, sellingAddressQty);

  const blockingReasons: string[] = [];
  if (sellerAccountStatus.sellAllowed === false) {
    blockingReasons.push('seller.sell_not_allowed');
  }
  if (sellerAccountStatus.siteStatus && sellerAccountStatus.siteStatus !== 'active') {
    blockingReasons.push(`seller.site_status.${sellerAccountStatus.siteStatus}`);
  }
  for (const code of sellerAccountStatus.sellBlockCodes) {
    blockingReasons.push(`seller.sell_code.${code}`);
  }
  for (const sub of subStatus) {
    blockingReasons.push(`sub_status.${sub}`);
  }
  if (itemTags.includes('moderation_penalty')) {
    blockingReasons.push('tag.moderation_penalty');
  }

  if (status === 'closed' || subStatus.includes('expired') || subStatus.includes('deleted')) {
    return {
      category: 'CLOSED',
      canActivate: false,
      isAlreadyActive: false,
      reasonCode: 'ITEM_CLOSED',
      blockingReasons: blockingReasons.length > 0 ? blockingReasons : [`status.${status}`],
      shippingAdvisoryCodes,
      irAddressReadiness,
      summary: 'Anúncio encerrado/fechado (closed/expired); não pode ser reativado via PUT status=active.',
    };
  }

  if (sellerAccountStatus.sellAllowed === false || (sellerAccountStatus.siteStatus && sellerAccountStatus.siteStatus !== 'active')) {
    return {
      category: 'BLOCKED_ACCOUNT_OR_MODERATION',
      canActivate: false,
      isAlreadyActive: false,
      reasonCode: 'SELLER_ACCOUNT_RESTRICTED',
      blockingReasons,
      shippingAdvisoryCodes,
      irAddressReadiness,
      summary: 'Conta vendedora com restrição de venda (sell.allow=false ou site_status inativo); ativação bloqueada.',
    };
  }

  const hasModerationSub = subStatus.some(s => MODERATION_OR_BLOCK_SUB_STATUSES.has(s)) || itemTags.includes('moderation_penalty');
  if (status === 'inactive' || status === 'payment_required' || hasModerationSub) {
    return {
      category: 'BLOCKED_ACCOUNT_OR_MODERATION',
      canActivate: false,
      isAlreadyActive: false,
      reasonCode: 'ITEM_BLOCKED_OR_MODERATED',
      blockingReasons: blockingReasons.length > 0 ? blockingReasons : [`status.${status}`],
      shippingAdvisoryCodes,
      irAddressReadiness,
      summary: `Anúncio com bloqueio ou moderação (status=${status}, sub_status=${subStatus.join(',') || 'none'}); não contornar restrição.`,
    };
  }

  const hasReviewSub = subStatus.some(s => REVIEW_SUB_STATUSES.has(s));
  if (status === 'under_review' || hasReviewSub) {
    return {
      category: 'UNDER_REVIEW',
      canActivate: false,
      isAlreadyActive: false,
      reasonCode: 'ITEM_UNDER_REVIEW',
      blockingReasons: blockingReasons.length > 0 ? blockingReasons : [`status.${status}`],
      shippingAdvisoryCodes,
      irAddressReadiness,
      summary: `Anúncio em revisão ou processamento assíncrono (status=${status}, sub_status=${subStatus.join(',') || 'none'}); aguarde conclusão.`,
    };
  }

  if (effectiveStock < 1 || subStatus.includes('out_of_stock')) {
    return {
      category: 'PAUSED_NO_STOCK',
      canActivate: false,
      isAlreadyActive: false,
      reasonCode: 'ITEM_OUT_OF_STOCK',
      blockingReasons: [...blockingReasons, 'stock.zero_available'],
      shippingAdvisoryCodes,
      irAddressReadiness,
      summary: 'Anúncio sem saldo disponível (available_quantity < 1 ou out_of_stock); confirme estoque antes de ativar.',
    };
  }

  if (subStatus.length > 0) {
    return {
      category: 'BLOCKED_ACCOUNT_OR_MODERATION',
      canActivate: false,
      isAlreadyActive: false,
      reasonCode: 'ITEM_BLOCKED_OR_MODERATED',
      blockingReasons,
      shippingAdvisoryCodes,
      irAddressReadiness,
      summary: `Anúncio possui sub_status restritivo (${subStatus.join(',')}); ativação recusada por segurança.`,
    };
  }

  if (status === 'active') {
    return {
      category: 'ACTIVE',
      canActivate: true,
      isAlreadyActive: true,
      reasonCode: 'ALREADY_ACTIVE',
      blockingReasons: [],
      shippingAdvisoryCodes,
      irAddressReadiness,
      summary: 'Anúncio ativo e sem sub_status restritivo (status=active, sub_status=[]).',
    };
  }

  if (status === 'paused') {
    return {
      category: 'PAUSED_VOLUNTARY',
      canActivate: true,
      isAlreadyActive: false,
      reasonCode: 'PAUSED_VOLUNTARY',
      blockingReasons: [],
      shippingAdvisoryCodes,
      irAddressReadiness,
      summary: 'Anúncio pausado sem sub_status de bloqueio ou moderação e com saldo disponível; elegível para PUT status=active.',
    };
  }

  return {
    category: 'UNKNOWN_STATUS',
    canActivate: false,
    isAlreadyActive: false,
    reasonCode: 'ITEM_UNKNOWN_STATUS',
    blockingReasons: [`status.${status}`],
    shippingAdvisoryCodes,
    irAddressReadiness,
    summary: `Estado do anúncio (${status}) não reconhecido para ativação automática.`,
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
  readonly allowRestrictedOrderData?: boolean;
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

  #httpError(
    result: { status: number; body: unknown; logicalEndpoint?: MeliLogicalEndpoint },
    isAuthEndpoint = false,
    partialRaw?: unknown,
  ): AdapterError {
    return new AdapterError(
      'MELI_HTTP_ERROR',
      HTTP_ERROR,
      result.status,
      extractMeliErrorDiagnostics(result.status, result.body, {
        isAuthEndpoint,
        ...(result.logicalEndpoint ? { logicalEndpoint: result.logicalEndpoint } : {}),
      }),
      partialRaw,
    );
  }

  async #request(
    path: string,
    accessToken?: string,
    form?: URLSearchParams,
    jsonBody?: Record<string, unknown>,
    jsonMethod: 'PUT' | 'POST' = 'PUT',
    extraHeaders?: Record<string, string>,
    allowRetry?: boolean,
  ): Promise<{ status: number; body: unknown; headers: Headers; logicalEndpoint: MeliLogicalEndpoint }> {
    const logicalEndpoint = resolveMeliLogicalEndpoint(path);
    const retryable = allowRetry !== undefined ? allowRetry : (form === undefined && !(jsonBody && jsonMethod === 'POST'));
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
        if (response.ok) return { status: response.status, body: await readJson(response, allowEmptyOk), headers: response.headers, logicalEndpoint };
        if (!retryable || attempt >= 2 || (response.status !== 429 && response.status < 500)) {
          if (form) {
            await response.body?.cancel();
            return { status: response.status, body: undefined, headers: response.headers, logicalEndpoint };
          }
          const errorBody = await readErrorJson(response);
          return { status: response.status, body: errorBody, headers: response.headers, logicalEndpoint };
        }
        const retryAfter = response.headers.get('Retry-After');
        if (retryAfter) {
          const seconds = Number(retryAfter);
          waitMs = Number.isFinite(seconds) ? Math.max(0, seconds * 1000) : Math.max(0, Date.parse(retryAfter) - this.#now());
          // Não retentar cedo quando o servidor pede uma espera fora do orçamento local.
          if (!Number.isFinite(waitMs) || waitMs > 5000) {
            const errorBody = await readErrorJson(response);
            return { status: response.status, body: errorBody, headers: response.headers, logicalEndpoint };
          }
        } else waitMs = 200 * 2 ** attempt + Math.floor((this.#options.random ?? Math.random)() * 100);
        await response.body?.cancel();
      } catch (error) {
        if (error instanceof AdapterError) throw error;
        if (!retryable || attempt >= 2) {
          throw new AdapterError('MELI_NETWORK_ERROR', 'Falha ou timeout na comunicação externa.', 503, {
            httpStatus: 503,
            logicalEndpoint,
            externalError: 'network_error',
            externalMessage: 'Falha ou timeout na comunicação externa.',
            causes: [],
          });
        }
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

  async #getSellerIdentityWithAccountStatus(): Promise<{
    id: string;
    siteId: string;
    isTestUser: boolean;
    accountStatus: MeliSellerAccountStatusSummary;
  }> {
    const raw = await this.#get('/users/me');
    let user: ReturnType<typeof decodeMeliIdentity>;
    try {
      user = decodeMeliIdentity(raw);
    } catch {
      return invalidResponse();
    }
    const id = externalId(user.id);
    this.#checkOwner(id);
    const rawObj = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const statusObj = rawObj.status && typeof rawObj.status === 'object' ? rawObj.status as Record<string, unknown> : null;
    const sellObj = statusObj?.sell && typeof statusObj.sell === 'object' ? statusObj.sell as Record<string, unknown> : null;
    const siteStatus = safeIdentifier(statusObj?.site_status ?? rawObj.site_status, 50) ?? null;
    const mercadoEnviosStatus = safeIdentifier(statusObj?.mercadoenvios, 50) ?? null;
    const sellAllowed = typeof sellObj?.allow === 'boolean' ? sellObj.allow : null;
    const sellBlockCodes = extractSafeIdentifierList(sellObj?.codes, 20, 60);
    const requiredAction = safeIdentifier(statusObj?.required_action, 60) ?? null;
    return {
      id,
      siteId: user.site_id,
      isTestUser: user.tags.includes('test_user'),
      accountStatus: {
        siteStatus,
        mercadoEnviosStatus,
        sellAllowed,
        sellBlockCodes,
        requiredAction,
      },
    };
  }

  async getCurrentUser(): Promise<{ id: string; siteId: string; isTestUser: boolean }> {
    const { id, siteId, isTestUser } = await this.#getSellerIdentityWithAccountStatus();
    return { id, siteId, isTestUser };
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

  async #inspectItemForIdentity(
    itemId: string,
    identity: {
      id: string;
      siteId: string;
      isTestUser: boolean;
      accountStatus?: MeliSellerAccountStatusSummary;
    },
  ): Promise<MeliItemInspection> {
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
    const status = safeIdentifier(item.status, 50) ?? 'unknown';
    const subStatus = extractSafeIdentifierList(item.sub_status, 25, 80);
    const itemTags = extractSafeIdentifierList(item.tags, 30, 80);
    const channels = extractSafeIdentifierList(item.channels, 15, 50);
    const buyingMode = safeIdentifier(item.buying_mode, 50) ?? null;
    const listingTypeId = safeIdentifier(item.listing_type_id, 50) ?? null;
    const condition = safeIdentifier(item.condition, 50) ?? null;
    const domainId = safeIdentifier(item.domain_id, 80) ?? null;
    const health = typeof item.health === 'number' && Number.isFinite(item.health) ? item.health : null;
    const availableQuantity = typeof item.available_quantity === 'number' && Number.isInteger(item.available_quantity) ? item.available_quantity : 0;
    const soldQuantity = typeof item.sold_quantity === 'number' && Number.isInteger(item.sold_quantity) && item.sold_quantity >= 0 ? item.sold_quantity : 0;
    const shippingMode = safeIdentifier(shipping.mode, 50) ?? null;
    const shippingLogisticType = safeIdentifier(shipping.logistic_type, 50) ?? null;
    const shippingTags = extractSafeIdentifierList(shipping.tags, 25, 80);
    const freeShipping = shipping.free_shipping === true;
    const localPickUp = shipping.local_pick_up === true;
    const storePickUp = shipping.store_pick_up === true;

    const sellerAccountStatus: MeliSellerAccountStatusSummary = identity.accountStatus ?? {
      siteStatus: null,
      mercadoEnviosStatus: null,
      sellAllowed: null,
      sellBlockCodes: [],
      requiredAction: null,
    };

    const stateDiagnosis = classifyMeliItemLifecycleState({
      status,
      subStatus,
      itemTags,
      availableQuantity,
      stockModel,
      stockLocations,
      shippingMode,
      shippingLogisticType,
      shippingTags,
      sellerAccountStatus,
    });

    const statusReasons: string[] = [
      ...subStatus,
      ...stateDiagnosis.blockingReasons.filter(r => !subStatus.includes(r)),
    ];

    return {
      id: typeof item.id === 'string' ? item.id : itemId,
      sellerId: identity.id,
      title,
      familyName,
      categoryId: typeof item.category_id === 'string' ? item.category_id : '',
      status,
      subStatus,
      statusReasons,
      itemTags,
      channels,
      buyingMode,
      listingTypeId,
      condition,
      domainId,
      health,
      price: typeof item.price === 'number' ? item.price : Number(item.price ?? 0),
      currencyId: typeof item.currency_id === 'string' ? item.currency_id : 'BRL',
      availableQuantity,
      soldQuantity,
      userProductId,
      sellerSku,
      picturesCount,
      isTestListing,
      dateCreated: typeof item.date_created === 'string' ? item.date_created : null,
      permalink: typeof item.permalink === 'string' ? item.permalink : null,
      freeShipping,
      shippingMode,
      shippingLogisticType,
      shippingTags,
      localPickUp,
      storePickUp,
      sellerAccountStatus,
      stateDiagnosis,
      variations,
      stockModel,
      xVersionPresent,
      stockLocations,
    };
  }

  async inspectItem(itemId: string): Promise<MeliItemInspection> {
    if (!/^MLB[0-9]+$/.test(itemId)) throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Identificador de anúncio MLB inválido.');
    const identity = await this.#getSellerIdentityWithAccountStatus();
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

    const identity = await this.#getSellerIdentityWithAccountStatus();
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
    const trimmedSku = input.expectedSku?.trim();
    const mergedAttributes: MeliTestItemAttributeInput[] = [...(input.attributes ?? [])];
    if (trimmedSku && !mergedAttributes.some(a => a.id === 'SELLER_SKU')) {
      mergedAttributes.push({ id: 'SELLER_SKU', value_name: trimmedSku });
    }
    const body: Record<string, unknown> = {
      ...(useFamilyName ? { family_name: input.title.trim() } : { title: input.title.trim() }),
      category_id: input.categoryId,
      price: input.price,
      currency_id: 'BRL',
      available_quantity: input.availableQuantity,
      buying_mode: 'buy_it_now',
      condition: input.condition ?? 'new',
      listing_type_id: input.listingTypeId ?? 'gold_special',
      ...(trimmedSku ? { seller_custom_field: trimmedSku } : {}),
      ...(input.pictureUrls?.length ? { pictures: input.pictureUrls.map(source => ({ source: source.trim() })) } : {}),
      ...(mergedAttributes.length ? { attributes: mergedAttributes } : {}),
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
      const classified = classifyMeliValidationResponse(result.status, result.body);
      return {
        validationScope: 'OFFICIAL_MELI_ITEMS_VALIDATE',
        ...classified,
        sellerId: capabilities.id,
        modelUsed,
        payloadSent: body,
      };
    }
    if (result.status === 400 || result.status === 422) {
      const classified = classifyMeliValidationResponse(result.status, result.body);
      return {
        validationScope: 'OFFICIAL_MELI_ITEMS_VALIDATE',
        ...classified,
        sellerId: capabilities.id,
        modelUsed,
        payloadSent: body,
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
    let validation: MeliTestItemValidationResult | undefined;
    if (input.validateBeforePost) {
      validation = await this.validateTestItem(input);
      if (!validation.canProceedToPublish) {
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
      ...(validation ? {
        validationOutcome: validation.outcome,
        validationHttpStatus: validation.httpStatus,
        validationWarnings: validation.warnings,
      } : {}),
    };
  }

  /**
   * Ativa/retoma explicitamente um anúncio de teste do vendedor test_user esperado.
   * Diferencia paused voluntário, under_review, bloqueio/moderação/conta, falta de estoque e closed.
   * Idempotente se já active (sem PUT desnecessário); executa PUT único sem retry cego e confirma via releitura.
   */
  async activateTestItem(itemId: string, options: MeliActivateTestItemOptions = {}): Promise<MeliTestItemActivationResult> {
    if (itemId === 'MLB1234567890' || /^sandbox-/i.test(itemId) || !/^MLB[0-9]+$/.test(itemId)) {
      throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Identificador de anúncio MLB inválido ou sintético.', 422);
    }
    const identity = await this.#getSellerIdentityWithAccountStatus();
    if (!this.#options.expectedSellerId || identity.id !== this.#options.expectedSellerId || !identity.isTestUser || identity.siteId !== 'MLB') {
      throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Ativação habilitada somente para vendedor de teste MLB esperado.', 403);
    }
    const before = await this.#inspectItemForIdentity(itemId, identity);
    if (!before.isTestListing) {
      throw new AdapterError(
        'ADAPTER_INVALID_CONTEXT',
        'Ativação permitida exclusivamente para anúncio identificado como Item de Teste - Não Ofertar.',
        422,
      );
    }
    if (options.expectedSku && before.sellerSku && before.sellerSku !== options.expectedSku) {
      throw new AdapterError(
        'ADAPTER_RESOURCE_MISMATCH',
        `SKU do anúncio (${before.sellerSku}) diverge do SKU canônico esperado (${options.expectedSku}).`,
        409,
      );
    }

    const { stateDiagnosis } = before;
    if (stateDiagnosis.category === 'CLOSED') {
      throw new AdapterError(
        'MELI_ITEM_CLOSED',
        `Anúncio fechado/encerrado (status=${before.status}, sub_status=${before.subStatus.join(',') || 'none'}) não pode ser reativado.`,
        409,
      );
    }
    if (stateDiagnosis.category === 'UNDER_REVIEW') {
      throw new AdapterError(
        'MELI_ITEM_UNDER_REVIEW',
        `Anúncio em revisão ou processamento assíncrono (status=${before.status}, sub_status=${before.subStatus.join(',') || 'none'}); aguarde conclusão sem forçar ativação.`,
        409,
      );
    }
    if (stateDiagnosis.category === 'BLOCKED_ACCOUNT_OR_MODERATION') {
      throw new AdapterError(
        'MELI_ITEM_BLOCKED_OR_MODERATED',
        `Anúncio ou conta com restrição/moderação (${stateDiagnosis.reasonCode}: ${stateDiagnosis.blockingReasons.join(',') || before.status}); ativação recusada sem contornar restrição.`,
        409,
      );
    }
    if (stateDiagnosis.category === 'PAUSED_NO_STOCK' || before.availableQuantity < 1) {
      throw new AdapterError(
        'MELI_ITEM_OUT_OF_STOCK',
        'Anúncio sem saldo disponível no Mercado Livre (available_quantity < 1); confirme estoque antes de ativar.',
        409,
      );
    }
    if (options.expectedAvailableQuantity !== undefined && before.availableQuantity > options.expectedAvailableQuantity) {
      throw new AdapterError(
        'ADAPTER_INVALID_CONTEXT',
        `Saldo disponível no anúncio (${before.availableQuantity}) excede o saldo canônico disponível no Hub (${options.expectedAvailableQuantity}).`,
        409,
      );
    }

    if (stateDiagnosis.category === 'ACTIVE' && stateDiagnosis.isAlreadyActive) {
      return {
        action: 'ALREADY_ACTIVE',
        putExecuted: false,
        itemId: before.id,
        sellerId: before.sellerId,
        previousStatus: before.status,
        currentStatus: before.status,
        putResponseStatus: null,
        before,
        after: before,
      };
    }

    if (stateDiagnosis.category !== 'PAUSED_VOLUNTARY' || !stateDiagnosis.canActivate) {
      throw new AdapterError(
        'MELI_ITEM_BLOCKED_OR_MODERATED',
        `Estado atual do anúncio (${before.status}) não permite ativação automática segura.`,
        409,
      );
    }

    let token = this.#tokens;
    if (!token || token.expiresAt <= this.#now() + 30000) token = await this.#refresh();
    const putResult = await this.#request(`/items/${itemId}`, token.accessToken, undefined, { status: 'active' }, 'PUT', undefined, false);
    if (putResult.status < 200 || putResult.status >= 300) throw this.#httpError(putResult);

    if (!putResult.body || typeof putResult.body !== 'object') return invalidResponse();
    const putBody = putResult.body as Record<string, unknown>;
    if ('seller_id' in putBody && putBody.seller_id !== undefined && externalId(putBody.seller_id) !== identity.id) {
      throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Resposta do PUT /items não pertence ao vendedor esperado.', 403);
    }
    if ('id' in putBody && typeof putBody.id === 'string' && putBody.id !== itemId) {
      throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Resposta do PUT /items diverge do item solicitado.', 403);
    }
    const putResponseStatus = safeIdentifier(putBody.status, 50) ?? 'unknown';
    const putSubStatus = extractSafeIdentifierList(putBody.sub_status, 25, 80);

    const after = await this.#inspectItemForIdentity(itemId, identity);
    if (putResponseStatus !== 'active' || putSubStatus.length > 0 || after.status !== 'active' || after.subStatus.length > 0) {
      throw new AdapterError(
        'MELI_ITEM_ACTIVATION_FAILED',
        `Ativação não efetivada após PUT /items/${itemId} (putStatus=${putResponseStatus}, afterStatus=${after.status}, subStatus=${after.subStatus.join(',') || 'none'}).`,
        409,
      );
    }

    return {
      action: 'ACTIVATED',
      putExecuted: true,
      itemId: after.id,
      sellerId: after.sellerId,
      previousStatus: before.status,
      currentStatus: after.status,
      putResponseStatus,
      before,
      after,
    };
  }

  async pauseTestItem(itemId: string): Promise<{ id: string; status: 'paused' }> {
    const item = await this.inspectItem(itemId);
    if (!item.isTestListing) {
      throw new AdapterError('ADAPTER_INVALID_CONTEXT', 'Pausa permitida exclusivamente para anúncio identificado como Item de Teste.', 422);
    }
    let token = this.#tokens;
    if (!token || token.expiresAt <= this.#now() + 30000) token = await this.#refresh();
    const result = await this.#request(`/items/${itemId}`, token.accessToken, undefined, { status: 'paused' }, 'PUT', undefined, false);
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
    let decodedShipment: MeliShipment | undefined;
    let decodedBilling: MeliBillingInfo | undefined;
    let shipmentError: AdapterErrorDiagnostics | undefined;
    let billingInfoError: AdapterErrorDiagnostics | undefined;

    if (order.shipping?.id) {
      try {
        shipment = await this.#get(`/shipments/${externalId(order.shipping.id)}`);
        try {
          decodedShipment = decodeMeliShipment(shipment);
        } catch {
          return invalidResponse();
        }
        if (externalId(decodedShipment.id) !== externalId(order.shipping.id) || externalId(decodedShipment.destination.receiver_id) !== externalId(order.buyer.id)) {
          throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Entrega não corresponde ao pedido consultado.', 403);
        }
      } catch (error) {
        if (error instanceof AdapterError && error.code === 'MELI_HTTP_ERROR' && (error.status === 403 || error.status === 404)) {
          shipmentError = error.diagnostics ?? { httpStatus: error.status, logicalEndpoint: '/shipments/:id', causes: [] };
        } else if (error instanceof AdapterError && (error.code === 'MELI_HTTP_ERROR' || error.code === 'MELI_NETWORK_ERROR')) {
          const errDiag = error.diagnostics ?? { httpStatus: error.status, logicalEndpoint: '/shipments/:id', causes: [] };
          const enrichmentDiagnostics: MeliOrderEnrichmentDiagnostics = { shipmentError: errDiag };
          const combined = buildOrderEnrichmentDiagnostics(order, undefined, undefined, undefined, enrichmentDiagnostics, error.message);
          throw new AdapterError(error.code, error.message, error.status, combined, { order, enrichmentDiagnostics });
        } else {
          throw error;
        }
      }
    }

    if (order.buyer.billing_info?.id) {
      try {
        billingInfo = await this.#get(`/orders/billing-info/MLB/${externalId(order.buyer.billing_info.id)}`);
        try {
          decodedBilling = decodeMeliBillingInfo(billingInfo);
        } catch {
          return invalidResponse();
        }
        if (externalId(decodedBilling.buyer.cust_id) !== externalId(order.buyer.id) || externalId(decodedBilling.seller.cust_id) !== externalId(order.seller.id)) {
          throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Faturamento não corresponde ao pedido consultado.', 403);
        }
      } catch (error) {
        if (error instanceof AdapterError && error.code === 'MELI_HTTP_ERROR' && (error.status === 403 || error.status === 404)) {
          billingInfoError = error.diagnostics ?? { httpStatus: error.status, logicalEndpoint: '/orders/billing-info/MLB/:id', causes: [] };
        } else if (error instanceof AdapterError && (error.code === 'MELI_HTTP_ERROR' || error.code === 'MELI_NETWORK_ERROR')) {
          const errDiag = error.diagnostics ?? { httpStatus: error.status, logicalEndpoint: '/orders/billing-info/MLB/:id', causes: [] };
          const enrichmentDiagnostics: MeliOrderEnrichmentDiagnostics = {
            ...(shipmentError ? { shipmentError } : {}),
            billingInfoError: errDiag,
          };
          const primaryError = selectPrimaryMeliEnrichmentError(enrichmentDiagnostics) ?? errDiag;
          const combined = buildOrderEnrichmentDiagnostics(order, decodedShipment, undefined, undefined, enrichmentDiagnostics, error.message);
          throw new AdapterError(
            primaryError.httpStatus === 401 ? 'MELI_HTTP_ERROR' : error.code,
            error.message,
            primaryError.httpStatus,
            combined,
            { order, ...(shipment !== undefined ? { shipment } : {}), enrichmentDiagnostics },
          );
        } else {
          throw error;
        }
      }
    }

    if (shipmentError || (billingInfoError && (!this.#options.allowRestrictedOrderData || billingInfoError.httpStatus !== 403))) {
      const enrichmentDiagnostics: MeliOrderEnrichmentDiagnostics = {
        ...(shipmentError ? { shipmentError } : {}),
        ...(billingInfoError ? { billingInfoError } : {}),
      };
      const primaryError = selectPrimaryMeliEnrichmentError(enrichmentDiagnostics)!;
      const combinedDiagnostics = buildOrderEnrichmentDiagnostics(
        order,
        decodedShipment,
        decodedBilling,
        undefined,
        enrichmentDiagnostics,
        primaryError.externalMessage ?? HTTP_ERROR,
      );
      throw new AdapterError(
        'MELI_HTTP_ERROR',
        HTTP_ERROR,
        primaryError.httpStatus,
        combinedDiagnostics,
        {
          order,
          ...(shipment !== undefined ? { shipment } : {}),
          ...(billingInfo !== undefined ? { billingInfo } : {}),
          enrichmentDiagnostics,
        },
      );
    }

    return {
      order,
      ...(shipment === undefined ? {} : { shipment }),
      ...(billingInfo === undefined ? {} : { billingInfo }),
      ...(this.#options.allowRestrictedOrderData ? { personalDataPolicy: 'ALLOW_RESTRICTED' as const,
        ...(billingInfoError ? { enrichmentDiagnostics: { billingInfoError } } : {}),
      } : {}),
    };
  }

  /**
   * Inspeção diagnóstica somente leitura (GET) de um pedido oficial do vendedor test_user esperado.
   * Reporta status/códigos sanitizados de /orders/:id, /shipments/:id, /orders/billing-info/MLB/:id e escopos da aplicação sem vazar PII ou tokens.
   */
  async inspectOrderResources(id: string): Promise<MeliOrderDiagnosticInspection> {
    if (!this.#options.expectedSellerId) {
      throw new AdapterError('MELI_INVALID_CONFIGURATION', 'Configure o vendedor esperado para inspecionar pedidos.', 400);
    }
    const orderId = externalId(id);
    if (orderId === '2000000000000001' || orderId === '2000000000000002') {
      throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Identificador de pedido sintético de fixture não pode ser inspecionado na API oficial.', 422);
    }
    const identity = await this.#getSellerIdentityWithAccountStatus();
    if (identity.id !== this.#options.expectedSellerId || !identity.isTestUser || identity.siteId !== 'MLB') {
      throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Inspeção de pedido habilitada somente para vendedor de teste MLB esperado.', 403);
    }

    const order = await this.getOrder(orderId);
    const orderProbe: MeliOrderEndpointProbeResult = {
      logicalEndpoint: '/orders/:id',
      called: true,
      httpStatus: 200,
      ok: true,
      ownershipVerified: true,
      diagnostics: null,
    };

    const shippingId = order.shipping?.id != null ? externalId(order.shipping.id) : null;
    let shipmentProbe: MeliOrderEndpointProbeResult;
    let decodedShipment: MeliShipment | undefined;
    let shipmentError: AdapterErrorDiagnostics | undefined;
    if (!shippingId) {
      shipmentProbe = {
        logicalEndpoint: '/shipments/:id',
        called: false,
        httpStatus: null,
        ok: false,
        skipReason: 'NO_SHIPPING_ID_IN_ORDER',
        diagnostics: null,
      };
    } else {
      try {
        const rawShip = await this.#get(`/shipments/${shippingId}`);
        try {
          decodedShipment = decodeMeliShipment(rawShip);
        } catch {
          return invalidResponse();
        }
        if (externalId(decodedShipment.id) !== shippingId || externalId(decodedShipment.destination.receiver_id) !== externalId(order.buyer.id)) {
          throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Entrega não corresponde ao pedido consultado.', 403);
        }
        shipmentProbe = {
          logicalEndpoint: '/shipments/:id',
          called: true,
          httpStatus: 200,
          ok: true,
          ownershipVerified: true,
          diagnostics: null,
        };
      } catch (error) {
        if (error instanceof AdapterError && error.code === 'MELI_HTTP_ERROR' && error.status !== 401) {
          shipmentError = error.diagnostics ?? { httpStatus: error.status, logicalEndpoint: '/shipments/:id', causes: [] };
          shipmentProbe = {
            logicalEndpoint: '/shipments/:id',
            called: true,
            httpStatus: error.status,
            ok: false,
            diagnostics: shipmentError,
          };
        } else {
          throw error;
        }
      }
    }

    const billingInfoId = order.buyer.billing_info?.id != null ? externalId(order.buyer.billing_info.id) : null;
    let billingInfoProbe: MeliOrderEndpointProbeResult;
    let decodedBilling: MeliBillingInfo | undefined;
    let billingInfoError: AdapterErrorDiagnostics | undefined;
    if (!billingInfoId) {
      billingInfoProbe = {
        logicalEndpoint: '/orders/billing-info/MLB/:id',
        called: false,
        httpStatus: null,
        ok: false,
        skipReason: 'NO_BILLING_INFO_ID_IN_ORDER',
        diagnostics: null,
      };
    } else {
      try {
        const rawBilling = await this.#get(`/orders/billing-info/MLB/${billingInfoId}`);
        try {
          decodedBilling = decodeMeliBillingInfo(rawBilling);
        } catch {
          return invalidResponse();
        }
        if (externalId(decodedBilling.buyer.cust_id) !== externalId(order.buyer.id) || externalId(decodedBilling.seller.cust_id) !== externalId(order.seller.id)) {
          throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Faturamento não corresponde ao pedido consultado.', 403);
        }
        billingInfoProbe = {
          logicalEndpoint: '/orders/billing-info/MLB/:id',
          called: true,
          httpStatus: 200,
          ok: true,
          ownershipVerified: true,
          diagnostics: null,
        };
      } catch (error) {
        if (error instanceof AdapterError && error.code === 'MELI_HTTP_ERROR' && error.status !== 401) {
          billingInfoError = error.diagnostics ?? { httpStatus: error.status, logicalEndpoint: '/orders/billing-info/MLB/:id', causes: [] };
          billingInfoProbe = {
            logicalEndpoint: '/orders/billing-info/MLB/:id',
            called: true,
            httpStatus: error.status,
            ok: false,
            diagnostics: billingInfoError,
          };
        } else {
          throw error;
        }
      }
    }

    let applicationScopes: readonly string[] | null = null;
    try {
      const rawGrants = await this.#get(`/users/${identity.id}/applications/${this.#options.clientId}`);
      if (rawGrants && typeof rawGrants === 'object' && 'scopes' in rawGrants) {
        applicationScopes = extractSafeScopeList((rawGrants as Record<string, unknown>).scopes, 40, 100);
      }
    } catch {
      applicationScopes = null;
    }

    const tags = extractSafeIdentifierList(order.tags, 30, 80);
    const staticTags = extractSafeIdentifierList(order.static_tags, 20, 80);
    const isTestOrder =
      tags.includes('test_order') ||
      staticTags.includes('test_order') ||
      order.order_items.every(line => isSafeMeliTestListingTitle(line.item.title));

    const enrichmentDiagnostics: MeliOrderEnrichmentDiagnostics | undefined =
      shipmentError || billingInfoError
        ? {
            ...(shipmentError ? { shipmentError } : {}),
            ...(billingInfoError ? { billingInfoError } : {}),
          }
        : undefined;
    const analysis = analyzeMeliOrderIrReadiness({
      order,
      shipment: decodedShipment,
      billingInfo: decodedBilling,
      enrichmentDiagnostics,
    });

    const readyForDirectCanonicalIr = !shipmentError && !billingInfoError && analysis.missingCanonicalFields.length === 0;
    const summary = readyForDirectCanonicalIr
      ? 'Pedido oficial possui permissão nos recursos referenciados e todos os campos obrigatórios para compilação direta na IR.'
      : `Leitura GET /orders/:id concluída (200 OK, status=${order.status}); impedimentos: [${analysis.blockingReasons.join('; ')}], campos IR ausentes: [${analysis.missingCanonicalFields.join(', ')}].`;

    return {
      seller: {
        id: identity.id,
        siteId: identity.siteId,
        isTestUser: identity.isTestUser,
        matchesExpectedSeller: true,
      },
      orderProbe,
      shipmentProbe,
      billingInfoProbe,
      applicationScopes,
      order: {
        id: externalId(order.id),
        packId: order.pack_id != null ? externalId(order.pack_id) : null,
        status: safeIdentifier(order.status, 50) ?? 'unknown',
        dateCreated: order.date_created,
        currencyId: order.currency_id,
        totalAmount: Number(order.total_amount),
        buyingMode: safeIdentifier(order.buying_mode, 50) ?? null,
        tags,
        staticTags,
        isTestOrder,
        sellerId: externalId(order.seller.id),
        sellerMatchesExpected: externalId(order.seller.id) === this.#options.expectedSellerId,
        buyerId: externalId(order.buyer.id),
        hasBuyerFirstName: analysis.hasBuyerFirstName,
        hasBuyerLastName: analysis.hasBuyerLastName,
        hasBuyerEmail: analysis.hasBuyerEmail,
        hasBuyerPhone: analysis.hasBuyerPhone,
        billingInfoId,
        hasEmbeddedDocType: analysis.hasEmbeddedDocType,
        hasEmbeddedDocNumber: analysis.hasEmbeddedDocNumber,
        shippingId,
        hasEmbeddedReceiverAddress: analysis.hasEmbeddedReceiverAddress,
        items: order.order_items.map(line => ({
          itemId: line.item.id,
          variationId: line.item.variation_id != null ? externalId(line.item.variation_id) : null,
          title: line.item.title,
          sellerSku: line.item.seller_sku ?? null,
          quantity: line.quantity,
          unitPrice: Number(line.unit_price),
          currencyId: line.currency_id ?? order.currency_id,
        })),
      },
      irReadiness: {
        readyForDirectCanonicalIr,
        missingCanonicalFields: analysis.missingCanonicalFields,
        blockingReasons: analysis.blockingReasons,
        summary,
      },
    };
  }

  async #fetchCatalogItemsForIdentity(
    itemIds: readonly string[],
    identity: { readonly id: string },
  ): Promise<{ readonly items: ExternalCatalogItem[]; readonly itemErrors: MeliCatalogItemReadError[] }> {
    const items: ExternalCatalogItem[] = [];
    const itemErrors: MeliCatalogItemReadError[] = [];
    const uniqueIds = [...new Set(itemIds)];
    for (let start = 0; start < uniqueIds.length; start += 20) {
      const chunk = uniqueIds.slice(start, start + 20);
      let bulkRaw: unknown;
      let useSingleFallback = false;
      try {
        bulkRaw = await this.#get(`/items/bulk?ids=${encodeURIComponent(chunk.join(','))}`);
      } catch (error) {
        if (error instanceof AdapterError && error.code === 'MELI_HTTP_ERROR' && [404, 405, 501].includes(error.status)) {
          useSingleFallback = true;
        } else {
          throw error;
        }
      }

      if (useSingleFallback) {
        for (const itemId of chunk) {
          try {
            const singleRaw = await this.#get(`/items/${itemId}`);
            items.push(...normalizeMeliRawItemToCatalogItems(singleRaw, identity.id));
          } catch (error) {
            if (error instanceof AdapterError && [403, 404, 422].includes(error.status)) {
              itemErrors.push({ externalItemId: itemId, httpStatus: error.status, code: error.code });
            } else {
              throw error;
            }
          }
        }
        continue;
      }

      if (!Array.isArray(bulkRaw)) return invalidResponse();
      const returnedIds = new Set<string>();
      for (const entry of bulkRaw) {
        if (!entry || typeof entry !== 'object') return invalidResponse();
        const row = entry as Record<string, unknown>;
        const statusCode = typeof row.status_code === 'number' ? row.status_code : null;
        if (statusCode === null) return invalidResponse();
        const bodyObj = row.body && typeof row.body === 'object' ? row.body as Record<string, unknown> : null;
        const entryId = typeof row.id === 'string' && /^MLB[0-9]+$/.test(row.id)
          ? row.id
          : typeof bodyObj?.id === 'string' && /^MLB[0-9]+$/.test(bodyObj.id)
            ? bodyObj.id
            : null;
        if (entryId) returnedIds.add(entryId);
        if (statusCode !== 200 || !bodyObj) {
          itemErrors.push({
            externalItemId: entryId ?? 'UNKNOWN',
            httpStatus: statusCode,
            code: statusCode === 404 ? 'MELI_ITEM_NOT_FOUND' : statusCode === 403 ? 'MELI_ITEM_FORBIDDEN' : 'MELI_HTTP_ERROR',
          });
          continue;
        }
        try {
          items.push(...normalizeMeliRawItemToCatalogItems(bodyObj, identity.id));
        } catch (error) {
          if (error instanceof AdapterError && error.code === 'ADAPTER_RESOURCE_MISMATCH') {
            itemErrors.push({ externalItemId: entryId ?? 'UNKNOWN', httpStatus: 403, code: error.code });
          } else {
            throw error;
          }
        }
      }
      for (const requestedId of chunk) {
        if (!returnedIds.has(requestedId)) {
          itemErrors.push({ externalItemId: requestedId, httpStatus: 404, code: 'MELI_ITEM_MISSING_IN_BULK' });
        }
      }
    }
    return { items, itemErrors };
  }

  /** Leitura paginada do catálogo do vendedor usando /users/:id/items/search (offset ou search_type=scan) + /items/bulk oficial. */
  async listCatalogPage(options: MeliCatalogPageOptions = {}): Promise<MeliCatalogPageResult> {
    const limit = options.limit ?? 20;
    const offset = options.offset ?? 0;
    const scanMode = options.scanMode === true || Boolean(options.cursor);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
      throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Limite de leitura de catálogo deve estar entre 1 e 50.');
    }
    if (!scanMode && (!Number.isSafeInteger(offset) || offset < 0 || offset > 1000)) {
      throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Offset de leitura de catálogo deve estar entre 0 e 1000; use scan para listas maiores.');
    }
    if (options.status !== undefined && !VALID_SEARCH_STATUSES.has(options.status)) {
      throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Status de busca de anúncios inválido.');
    }

    const identity = await this.#getSellerIdentityWithAccountStatus();
    if (!this.#options.expectedSellerId || identity.id !== this.#options.expectedSellerId || !identity.isTestUser || identity.siteId !== 'MLB') {
      throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Leitura de catálogo habilitada somente para o vendedor de teste MLB esperado.', 403);
    }

    const searchParams = new URLSearchParams({ limit: String(limit) });
    if (scanMode) {
      searchParams.set('search_type', 'scan');
      if (options.cursor?.trim()) searchParams.set('scroll_id', options.cursor.trim());
    } else {
      searchParams.set('offset', String(offset));
    }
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
    const itemIds: string[] = [];
    for (const rawId of envelope.results.slice(0, limit)) {
      if (typeof rawId !== 'string' || !/^MLB[0-9]+$/.test(rawId)) return invalidResponse();
      itemIds.push(rawId);
    }

    const pagingRaw = envelope.paging && typeof envelope.paging === 'object' ? envelope.paging as Record<string, unknown> : {};
    const total = typeof pagingRaw.total === 'number' && Number.isInteger(pagingRaw.total) && pagingRaw.total >= 0 ? pagingRaw.total : null;
    const rawScrollId = typeof envelope.scroll_id === 'string' && envelope.scroll_id.trim() ? envelope.scroll_id.trim() : null;

    const { items, itemErrors } = await this.#fetchCatalogItemsForIdentity(itemIds, identity);
    const hasMore = scanMode
      ? Boolean(rawScrollId && itemIds.length > 0 && (total === null || itemIds.length >= limit))
      : total !== null
        ? offset + itemIds.length < total
        : itemIds.length === limit;

    const warnings: string[] = [];
    if (itemErrors.length > 0) warnings.push('PARTIAL_ITEM_READ_ERRORS');

    return {
      sellerId: identity.id,
      items,
      itemErrors,
      paging: {
        total,
        limit,
        offset: scanMode ? 0 : offset,
        nextCursor: scanMode && hasMore ? rawScrollId : null,
        hasMore,
      },
      warnings,
    };
  }

  /** Consulta itens específicos do vendedor via /items/bulk oficial com validação de ownership. */
  async getCatalogItemsByIds(itemIds: readonly string[]): Promise<MeliCatalogItemsBatchResult> {
    if (itemIds.length === 0 || itemIds.length > 100) {
      throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Informe entre 1 e 100 anúncios para consulta.');
    }
    for (const id of itemIds) {
      if (!/^MLB[0-9]+$/.test(id)) {
        throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Identificador de anúncio MLB inválido.');
      }
    }
    const identity = await this.#getSellerIdentityWithAccountStatus();
    if (!this.#options.expectedSellerId || identity.id !== this.#options.expectedSellerId || !identity.isTestUser || identity.siteId !== 'MLB') {
      throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Leitura de catálogo habilitada somente para o vendedor de teste MLB esperado.', 403);
    }
    const { items, itemErrors } = await this.#fetchCatalogItemsForIdentity(itemIds, identity);
    return { sellerId: identity.id, items, itemErrors };
  }

  /** Consulta anúncios não encerrados do vendedor de teste que possuam exatamente o SKU informado (via /items/bulk oficial). */
  async findCatalogItemsBySku(sku: string, options: { readonly maxPages?: number } = {}): Promise<readonly ExternalCatalogItem[]> {
    const trimmed = sku.trim();
    if (!trimmed || trimmed.length > 150) {
      throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Informe um SKU válido para busca no Mercado Livre.');
    }
    const maxPages = Math.min(Math.max(options.maxPages ?? 3, 1), 10);
    const matches: ExternalCatalogItem[] = [];
    let offset = 0;
    for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
      const page = await this.listCatalogPage({ limit: 50, offset });
      for (const item of page.items) {
        if (item.externalStatus === 'CLOSED') continue;
        if (item.externalSku === trimmed) {
          matches.push(item);
        }
      }
      if (matches.length > 0 || !page.paging.hasMore || page.items.length === 0) break;
      offset += page.paging.limit;
    }
    return matches;
  }

  /**
   * Atualiza subconjunto validado de campos de catálogo em um anúncio existente do vendedor de teste esperado.
   * Detecta conflito externo comparando remoteRevision antes do PUT; nunca força ativação em anúncios bloqueados/em revisão.
   * Sem retry cego de escrita.
   */
  async updateListingFields(itemId: string, input: MeliListingUpdateInput): Promise<MeliListingUpdateResult> {
    if (!/^MLB[0-9]+$/.test(itemId)) {
      throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Identificador de anúncio MLB inválido.');
    }
    const variantId = input.externalVariantId?.trim() ?? '';
    if (variantId && !/^[1-9][0-9]*$/.test(variantId)) {
      throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Identificador de variação MLB inválido.');
    }
    const identity = await this.#getSellerIdentityWithAccountStatus();
    if (!this.#options.expectedSellerId || identity.id !== this.#options.expectedSellerId || !identity.isTestUser || identity.siteId !== 'MLB') {
      throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Atualização de anúncio habilitada somente para vendedor de teste MLB esperado.', 403);
    }

    const rawBefore = await this.#get(`/items/${itemId}`);
    const normalizedBeforeList = normalizeMeliRawItemToCatalogItems(rawBefore, identity.id);
    const currentItem = normalizedBeforeList.find(i => i.externalVariantId === variantId) ?? (variantId === '' ? normalizedBeforeList[0] : undefined);
    if (!currentItem) {
      throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Variação ou anúncio não encontrado na conta do vendedor.', 404);
    }

    if (
      input.expectedRemoteRevision &&
      !input.forceOverwrite &&
      currentItem.remoteRevision !== input.expectedRemoteRevision
    ) {
      return {
        outcome: 'CONFLICT',
        itemId,
        externalVariantId: variantId,
        currentRemoteRevision: currentItem.remoteRevision,
        currentItem,
      };
    }

    const rawObj = rawBefore as Record<string, unknown>;
    const soldQuantity = typeof rawObj.sold_quantity === 'number' && Number.isInteger(rawObj.sold_quantity) ? rawObj.sold_quantity : 0;
    const rawTags = Array.isArray(rawObj.tags) ? rawObj.tags.filter((t): t is string => typeof t === 'string') : [];
    const isUserProductListing =
      rawTags.includes('user_product_listing') ||
      (typeof rawObj.user_product_id === 'string' && rawObj.user_product_id.trim().length > 0) ||
      (typeof rawObj.family_name === 'string' && rawObj.family_name.trim().length > 0);
    const rawFamilyId =
      typeof rawObj.family_id === 'number' && Number.isSafeInteger(rawObj.family_id) && rawObj.family_id > 0
        ? String(rawObj.family_id)
        : typeof rawObj.family_id === 'string' && /^[1-9][0-9]*$/.test(rawObj.family_id.trim())
          ? rawObj.family_id.trim()
          : null;
    const currentFamilyName =
      typeof rawObj.family_name === 'string' && rawObj.family_name.trim().length > 0
        ? rawObj.family_name.trim()
        : currentItem.title;
    const currentStatus = typeof rawObj.status === 'string' ? rawObj.status.toLowerCase() : 'unknown';

    const putBody: Record<string, unknown> = {};
    let familyNameUpdate: string | null = null;
    const appliedFields: string[] = [];
    const warnings: string[] = [];

    if (input.title !== undefined && input.title.trim()) {
      const nextTitle = input.title.trim();
      if (soldQuantity > 0) {
        warnings.push('TITLE_LOCKED_BY_SALES');
      } else if (isUserProductListing) {
        if (nextTitle !== currentFamilyName && nextTitle !== currentItem.title) {
          if (rawFamilyId) {
            // Modelo oficial User Products (2026): family_name é atualizado via PUT /user-products-families/{family_id}
            // e nunca enviado dentro de PUT /items/{item_id} (que rejeita com 400 BODY_INVALID_FIELDS / cause 374).
            familyNameUpdate = nextTitle;
          } else {
            putBody.family_name = nextTitle;
            appliedFields.push('title');
          }
        }
      } else if (nextTitle !== currentItem.title) {
        putBody.title = nextTitle;
        appliedFields.push('title');
      }
    }

    if (input.priceCents !== undefined) {
      if (!Number.isInteger(input.priceCents) || input.priceCents <= 0) {
        throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Preço em centavos deve ser inteiro positivo para atualizar o Mercado Livre.');
      }
      if (input.priceCents !== currentItem.priceCents) {
        const priceDecimal = Number((input.priceCents / 100).toFixed(2));
        if (variantId) {
          putBody.variations = [{ id: Number(variantId), price: priceDecimal }];
        } else {
          putBody.price = priceDecimal;
        }
        appliedFields.push('basePriceCents');
      }
    }

    if (input.imageUrl !== undefined && input.imageUrl !== null && input.imageUrl.trim()) {
      const trimmedUrl = input.imageUrl.trim();
      let parsed: URL;
      try { parsed = new URL(trimmedUrl); } catch { throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'URL de imagem inválida.'); }
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) {
        warnings.push('IMAGE_URL_REQUIRES_HTTPS');
      } else if (trimmedUrl !== currentItem.imageUrl) {
        putBody.pictures = [{ source: trimmedUrl }];
        appliedFields.push('imageUrl');
      }
    }

    if (input.targetStatus !== undefined && input.targetStatus !== currentStatus) {
      if (currentStatus === 'under_review' || currentStatus === 'closed' || currentStatus === 'inactive') {
        warnings.push(`STATUS_TRANSITION_BLOCKED_${currentStatus.toUpperCase()}`);
      } else {
        putBody.status = input.targetStatus;
        appliedFields.push('status');
      }
    }

    let token = this.#tokens;
    if (!token || token.expiresAt <= this.#now() + 30000) token = await this.#refresh();

    if (Object.keys(putBody).length > 0) {
      const putResult = await this.#request(`/items/${itemId}`, token.accessToken, undefined, putBody, 'PUT', undefined, false);
      if (putResult.status < 200 || putResult.status >= 300) throw this.#httpError(putResult);
    }

    if (familyNameUpdate && rawFamilyId) {
      const familyPut = await this.#request(
        `/user-products-families/${rawFamilyId}`,
        token.accessToken,
        undefined,
        { family_name: familyNameUpdate },
        'PUT',
        undefined,
        false,
      );
      if (familyPut.status < 200 || familyPut.status >= 300) throw this.#httpError(familyPut);
      appliedFields.push('title');
    }

    if (input.description !== undefined && input.description !== null && input.description.trim()) {
      const descBody = { plain_text: input.description.trim() };
      const descPut = await this.#request(`/items/${itemId}/description?api_version=2`, token.accessToken, undefined, descBody, 'PUT', undefined, false);
      if (descPut.status === 404) {
        const descPost = await this.#request(`/items/${itemId}/description`, token.accessToken, undefined, descBody, 'POST', undefined, false);
        if (descPost.status < 200 || descPost.status >= 300) throw this.#httpError(descPost);
      } else if (descPut.status < 200 || descPut.status >= 300) {
        throw this.#httpError(descPut);
      }
      appliedFields.push('description');
    }

    const didMutateItem = Object.keys(putBody).length > 0 || Boolean(familyNameUpdate);
    let rawAfter = didMutateItem ? await this.#get(`/items/${itemId}`) : rawBefore;
    if (familyNameUpdate) {
      const expectedNorm = familyNameUpdate.toLocaleLowerCase('pt-BR');
      const isReplicated = (raw: unknown): boolean => {
        const obj = raw as Record<string, unknown>;
        return typeof obj.family_name === 'string' && obj.family_name.trim().toLocaleLowerCase('pt-BR') === expectedNorm;
      };
      if (!isReplicated(rawAfter)) {
        for (const delayMs of [400, 600, 800]) {
          await Bun.sleep(delayMs);
          rawAfter = await this.#get(`/items/${itemId}`);
          if (isReplicated(rawAfter)) break;
        }
        if (!isReplicated(rawAfter)) {
          warnings.push('FAMILY_TITLE_REPLICATING_ASYNC');
        }
      }
    }
    const afterList = normalizeMeliRawItemToCatalogItems(rawAfter, identity.id);
    const afterItem = afterList.find(i => i.externalVariantId === variantId) ?? afterList[0] ?? currentItem;

    return {
      outcome: 'APPLIED',
      itemId,
      externalVariantId: variantId,
      externalStatus: afterItem.externalStatus,
      remoteRevision: afterItem.remoteRevision,
      appliedFields,
      warnings,
    };
  }

  async loadOrderNotification(raw: unknown): Promise<MeliOrderInput> {
    if (!this.#options.expectedSellerId) throw new AdapterError('MELI_INVALID_CONFIGURATION', 'Configure o vendedor esperado.', 400);
    const notification = parseMeliOrderNotification(raw, { applicationId: this.#options.clientId, sellerId: this.#options.expectedSellerId });
    return this.loadOrderInput(notification.orderId);
  }
}
