export type AdapterErrorCode =
  | 'ADAPTER_INVALID_PAYLOAD' | 'ADAPTER_INVALID_CONTEXT' | 'ADAPTER_ENRICHMENT_REQUIRED'
  | 'ADAPTER_RESOURCE_MISMATCH' | 'ADAPTER_UNSUPPORTED_ORDER' | 'UNMAPPED_SPOKE_SKU'
  | 'IR_SEMANTIC_VALIDATION_ERROR' | 'MELI_INVALID_CONFIGURATION' | 'MELI_OAUTH_CALLBACK_REJECTED'
  | 'MELI_NETWORK_ERROR' | 'MELI_HTTP_ERROR' | 'MELI_INVALID_RESPONSE' | 'MELI_TOKEN_PERSISTENCE_FAILED' | 'REAUTH_REQUIRED'
  | 'MELI_ITEM_UNDER_REVIEW' | 'MELI_ITEM_BLOCKED_OR_MODERATED' | 'MELI_ITEM_OUT_OF_STOCK' | 'MELI_ITEM_CLOSED' | 'MELI_ITEM_ACTIVATION_FAILED';

export type MeliLogicalEndpoint =
  | '/oauth/token'
  | '/users/me'
  | '/users/:id'
  | '/users/:id/items/search'
  | '/users/:id/shipping_preferences'
  | '/users/:id/applications/:appId'
  | '/users/test_user'
  | '/items'
  | '/items/bulk'
  | '/items/:id'
  | '/items/:id/description'
  | '/items/:id/variations/:variationId'
  | '/items/validate'
  | '/user-products/:id'
  | '/user-products/:id/stock'
  | '/user-products/:id/stock/type/selling_address'
  | '/user-products-families/:id'
  | '/sites/MLB/domain_discovery/search'
  | '/categories/:id'
  | '/categories/:id/attributes'
  | '/orders/:id'
  | '/shipments/:id'
  | '/orders/billing-info/MLB/:id'
  | 'unknown_meli_endpoint';

export interface AdapterErrorCauseItem {
  readonly department?: string;
  readonly causeId?: number;
  readonly type: 'error' | 'warning' | 'unknown';
  readonly code: string;
  readonly references: readonly string[];
  readonly message?: string;
}

export interface AdapterErrorDiagnostics {
  readonly httpStatus: number;
  readonly logicalEndpoint?: string;
  readonly externalError?: string;
  readonly externalCode?: string;
  readonly blockedBy?: string;
  readonly externalMessage?: string;
  readonly causes: readonly AdapterErrorCauseItem[];
}

/** Mensagens estáticas em `message` para rotas públicas: nunca inclui corpo externo bruto, URL, token ou causa do fetch. Diagnóstico estruturado/sanitizado fica restrito a `diagnostics` para uso operacional. */
export class AdapterError extends Error {
  constructor(
    readonly code: AdapterErrorCode,
    message: string,
    readonly status = 422,
    readonly diagnostics?: AdapterErrorDiagnostics,
    readonly partialRaw?: unknown,
  ) {
    super(message);
    this.name = 'AdapterError';
  }
}
