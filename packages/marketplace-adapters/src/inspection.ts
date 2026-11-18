import type { MarketplaceSource } from '@omnihub/canonical-ir';
import type { MeliLogicalEndpoint } from './errors';
import { sanitizeMeliDiagnosticText } from './mercadolivre/client';
import { decodeMeliOrder } from './mercadolivre/schemas';

export interface SanitizedJobDiagnosticCause {
  department?: string;
  causeId?: number;
  type: 'error' | 'warning' | 'unknown';
  code: string;
  references: string[];
  message?: string;
}

export interface SanitizedJobDiagnostics {
  httpStatus: number;
  logicalEndpoint?: MeliLogicalEndpoint;
  externalError?: string;
  externalCode?: string;
  blockedBy?: string;
  externalMessage?: string;
  causes: SanitizedJobDiagnosticCause[];
}

const KNOWN_LOGICAL_ENDPOINTS = new Set<MeliLogicalEndpoint>([
  '/oauth/token',
  '/users/me',
  '/users/:id',
  '/users/:id/items/search',
  '/users/:id/shipping_preferences',
  '/users/:id/applications/:appId',
  '/users/test_user',
  '/items',
  '/items/:id',
  '/items/:id/variations/:variationId',
  '/items/validate',
  '/user-products/:id',
  '/user-products/:id/stock',
  '/user-products/:id/stock/type/selling_address',
  '/sites/MLB/domain_discovery/search',
  '/categories/:id',
  '/categories/:id/attributes',
  '/orders/:id',
  '/shipments/:id',
  '/orders/billing-info/MLB/:id',
  'unknown_meli_endpoint',
]);

function safeDiagIdentifier(value: unknown, maxLength = 80): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return undefined;
  if (!/^[A-Za-z0-9_.:-]+$/.test(trimmed)) return undefined;
  if (/^(?:APP_USR|TG-|Bearer|eyJ)/i.test(trimmed)) return undefined;
  if (trimmed.length >= 32 && !/[_.:-]/.test(trimmed)) return undefined;
  return trimmed;
}

export function sanitizeJobDiagnostics(raw: unknown): SanitizedJobDiagnostics | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.httpStatus !== 'number' || !Number.isInteger(obj.httpStatus) || obj.httpStatus < 100 || obj.httpStatus > 599) {
    return null;
  }
  const logicalEndpoint = typeof obj.logicalEndpoint === 'string' && KNOWN_LOGICAL_ENDPOINTS.has(obj.logicalEndpoint as MeliLogicalEndpoint)
    ? (obj.logicalEndpoint as MeliLogicalEndpoint)
    : undefined;
  const externalError = safeDiagIdentifier(obj.externalError, 80);
  const externalCode = safeDiagIdentifier(obj.externalCode, 80);
  const blockedBy = safeDiagIdentifier(obj.blockedBy, 80);
  const externalMessage = typeof obj.externalMessage === 'string' && obj.externalMessage.trim().length > 0
    ? sanitizeMeliDiagnosticText(obj.externalMessage)
    : undefined;
  const rawCauses = Array.isArray(obj.causes) ? obj.causes.slice(0, 25) : [];
  const causes: SanitizedJobDiagnosticCause[] = [];
  for (const entry of rawCauses) {
    if (!entry || typeof entry !== 'object') continue;
    const c = entry as Record<string, unknown>;
    const department = safeDiagIdentifier(c.department, 50);
    const causeId = typeof c.causeId === 'number' && Number.isSafeInteger(c.causeId) && c.causeId >= 0 ? c.causeId : undefined;
    const type: 'error' | 'warning' | 'unknown' =
      c.type === 'warning' ? 'warning' : c.type === 'error' ? 'error' : 'unknown';
    const code = safeDiagIdentifier(c.code, 100) ?? 'unspecified_cause';
    const references = Array.isArray(c.references)
      ? c.references.filter((r): r is string =>
          typeof r === 'string' &&
          /^[A-Za-z0-9_.\[\]:/-]{1,80}$/.test(r) &&
          !r.includes('//') &&
          !/\/[0-9]{4,}/.test(r) &&
          !/^(?:APP_USR|TG-|Bearer|eyJ)/i.test(r),
        ).slice(0, 10)
      : [];
    const message = typeof c.message === 'string' && c.message.trim().length > 0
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
    httpStatus: obj.httpStatus,
    ...(logicalEndpoint ? { logicalEndpoint } : {}),
    ...(externalError ? { externalError } : {}),
    ...(externalCode ? { externalCode } : {}),
    ...(blockedBy ? { blockedBy } : {}),
    ...(externalMessage ? { externalMessage } : {}),
    causes,
  };
}

export function extractPersistedJobDiagnostics(rawSnapshot: unknown): SanitizedJobDiagnostics | null {
  if (!rawSnapshot || typeof rawSnapshot !== 'object') return null;
  const obj = rawSnapshot as Record<string, unknown>;
  if ('diagnostics' in obj && obj.diagnostics) {
    const direct = sanitizeJobDiagnostics(obj.diagnostics);
    if (direct) return direct;
  }
  if ('enrichmentDiagnostics' in obj && obj.enrichmentDiagnostics && typeof obj.enrichmentDiagnostics === 'object') {
    const ed = obj.enrichmentDiagnostics as Record<string, unknown>;
    const candidate = ed.billingInfoError ?? ed.shipmentError;
    if (candidate) return sanitizeJobDiagnostics(candidate);
  }
  return null;
}

/** Projeções dos snapshots já persistidos, sem reconstruir a tradução histórica. */
export function inspectRawSnapshot(source: MarketplaceSource, raw: unknown): unknown {
  const diag = source === 'MERCADO_LIVRE' ? extractPersistedJobDiagnostics(raw) : null;
  if (source !== 'MERCADO_LIVRE' || !raw || typeof raw !== 'object' || !('order' in raw)) {
    return {
      redacted: true,
      ...(diag ? { diagnostics: diag } : {}),
    };
  }
  try {
    const order = decodeMeliOrder(raw.order);
    return {
      order: {
        id: order.id, status: order.status, date_created: order.date_created, currency_id: order.currency_id, total_amount: order.total_amount,
        buyer: { redacted: true }, seller: { redacted: true }, shipping: { redacted: true },
        order_items: order.order_items.map(i => ({ item: { id: i.item.id, variation_id: i.item.variation_id ?? null }, quantity: i.quantity, unit_price: i.unit_price })),
      },
      ...(diag ? { diagnostics: diag } : {}),
    };
  } catch {
    return {
      redacted: true,
      ...(diag ? { diagnostics: diag } : {}),
    };
  }
}
export function inspectCanonicalSnapshot(value: unknown): unknown {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  return { id: v.id, source: v.source, externalOrderId: v.externalOrderId, status: v.status, createdAt: v.createdAt, totalAmountCents: v.totalAmountCents,
    customer: { redacted: true }, shippingAddress: { redacted: true }, items: Array.isArray(v.items) ? v.items.map((i: unknown) => {
      const item = i as Record<string, unknown>; return { sku: item.sku, externalItemId: item.externalItemId, quantity: item.quantity, unitPriceCents: item.unitPriceCents, currency: item.currency };
    }) : [] };
}
export function inspectErpSnapshot(value: unknown): unknown {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  return { codigo_pedido: v.codigo_pedido, origem_canal: v.origem_canal, valor_total: v.valor_total, itens_pedido: v.itens_pedido, documento_cliente: '[redacted]', cep_entrega: '[redacted]', uf_entrega: '[redacted]' };
}

export interface InspectionTransformation {
  id: string; label: string; description: string;
  /** JSON pointers into the public masked projections, never private payload paths. */
  paths: { raw: string[]; canonical: string[]; erp: string[] };
}
/** Describes this adapter's verified, persisted output; never reparses or emits a historical order. */
export function inspectTransformations(source: MarketplaceSource, canonical: unknown, erp: unknown): InspectionTransformation[] {
  if (source !== 'MERCADO_LIVRE' || !canonical || typeof canonical !== 'object' || !('items' in canonical) || !Array.isArray(canonical.items)) return [];
  const indices = canonical.items.map((_, index) => index);
  const target = (path: string) => erp ? [path] : [];
  return [
    { id: 'money', label: 'Valores em centavos', description: 'O adaptador converte valores monetários para centavos inteiros na IR. O emissor usa o contrato decimal legado do ERP. Valores exibidos vêm dos snapshots persistidos.', paths: { raw: ['/order/total_amount', ...indices.map(i => `/order/order_items/${i}/unit_price`)], canonical: ['/totalAmountCents', ...indices.map(i => `/items/${i}/unitPriceCents`)], erp: target('/valor_total') } },
    { id: 'document', label: 'Documento somente com dígitos', description: 'CPF/CNPJ normalizado na borda. Os valores pessoais estão mascarados nos três painéis; o destaque identifica apenas a região protegida.', paths: { raw: ['/order/buyer'], canonical: ['/customer'], erp: target('/documento_cliente') } },
    { id: 'postal', label: 'CEP somente com dígitos', description: 'CEP normalizado para a IR. O endereço pessoal está mascarado; seu conteúdo não é disponibilizado ao navegador.', paths: { raw: ['/order/shipping'], canonical: ['/shippingAddress'], erp: target('/cep_entrega') } },
    { id: 'state', label: 'UF em duas letras maiúsculas', description: 'UF normalizada sem prefixo BR-. A projeção pública protege o endereço e a UF do cliente.', paths: { raw: ['/order/shipping'], canonical: ['/shippingAddress'], erp: target('/uf_entrega') } },
    { id: 'sku', label: 'Resolução de SKU canônico', description: 'Anúncio e variação são resolvidos pelo mapeamento autorizado da loja para o SKU canônico. A interface não executa essa resolução.', paths: { raw: indices.map(i => `/order/order_items/${i}/item`), canonical: indices.map(i => `/items/${i}/sku`), erp: erp ? indices.map(i => `/itens_pedido/${i}/codigo_sku`) : [] } },
  ];
}
