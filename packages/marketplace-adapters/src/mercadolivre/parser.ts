import { isCanonicalOrder, type CanonicalOrder, type CanonicalOrderStatus } from '@omnihub/canonical-ir';
import { AdapterError, type AdapterErrorCauseItem, type AdapterErrorDiagnostics } from '../errors';
import type { OrderParseContext, SpokeAdapter } from '../types';
import {
  decodeMeliBillingInfo,
  decodeMeliBuyerProfile,
  decodeMeliNotification,
  decodeMeliOrder,
  decodeMeliShipment,
  externalId,
  type MeliBillingInfo,
  type MeliBuyerProfile,
  type MeliOrder,
  type MeliShipment,
} from './schemas';

export interface MeliOrderEnrichmentDiagnostics {
  readonly shipmentError?: AdapterErrorDiagnostics;
  readonly billingInfoError?: AdapterErrorDiagnostics;
}
export interface MeliOrderInput {
  /** Explicit server policy; nulls preserve unavailable PII, never fabricated defaults. */
  readonly personalDataPolicy?: 'ALLOW_RESTRICTED';
  readonly order: unknown;
  readonly shipment?: unknown;
  readonly billingInfo?: unknown;
  /** Somente recurso autorizado do comprador correspondente; nunca defaults sintéticos. */
  readonly buyerProfile?: unknown;
  /** Diagnóstico sanitizado quando chamadas auxiliares (/shipments/:id ou /orders/billing-info/MLB/:id) falham. */
  readonly enrichmentDiagnostics?: MeliOrderEnrichmentDiagnostics;
}
export type MeliCanonicalMissingField = 'shippingAddress' | 'customer.documentNumber' | 'customer.email' | 'customer.name';
export interface MeliOrderIrReadinessAnalysis {
  readonly hasBuyerFirstName: boolean;
  readonly hasBuyerLastName: boolean;
  readonly hasBuyerEmail: boolean;
  readonly hasBuyerPhone: boolean;
  readonly hasEmbeddedDocType: boolean;
  readonly hasEmbeddedDocNumber: boolean;
  readonly hasEmbeddedReceiverAddress: boolean;
  readonly hasAddress: boolean;
  readonly hasDoc: boolean;
  readonly hasName: boolean;
  readonly missingCanonicalFields: readonly MeliCanonicalMissingField[];
  readonly blockingReasons: readonly string[];
  readonly causes: readonly AdapterErrorCauseItem[];
}
export interface MeliSkuMapping {
  readonly itemId: string;
  readonly variationId?: string;
  readonly sku: string;
}
export interface MeliParseContext extends OrderParseContext {
  readonly expectedSellerId: string;
  readonly skuMappings: readonly MeliSkuMapping[];
}

const statuses: Readonly<Record<string, CanonicalOrderStatus>> = {
  paid: 'PAID', confirmed: 'PENDING', payment_required: 'PENDING',
  payment_in_process: 'PENDING', partially_paid: 'PENDING', cancelled: 'CANCELLED',
};
function isPresentUnmasked(value: string | null | undefined): value is string {
  return Boolean(value?.trim() && !/^(?:x{3,}|\*+|masked|redacted)$/i.test(value.trim()));
}
export function selectPrimaryMeliEnrichmentError(
  enrichmentDiagnostics: MeliOrderEnrichmentDiagnostics | undefined,
): AdapterErrorDiagnostics | undefined {
  const candidates = [enrichmentDiagnostics?.billingInfoError, enrichmentDiagnostics?.shipmentError].filter(
    (item): item is AdapterErrorDiagnostics => Boolean(item),
  );
  if (candidates.length === 0) return undefined;
  return (
    candidates.find(c => c.httpStatus === 401) ??
    candidates.find(c => c.httpStatus === 403) ??
    candidates[0]
  );
}
export function analyzeMeliOrderIrReadiness(params: {
  readonly order: MeliOrder;
  readonly shipment?: MeliShipment;
  readonly billingInfo?: MeliBillingInfo;
  readonly buyerProfile?: MeliBuyerProfile;
  readonly enrichmentDiagnostics?: MeliOrderEnrichmentDiagnostics;
}): MeliOrderIrReadinessAnalysis {
  const { order, shipment, billingInfo, buyerProfile, enrichmentDiagnostics } = params;
  const upstreamError = selectPrimaryMeliEnrichmentError(enrichmentDiagnostics);
  const causes: AdapterErrorCauseItem[] = [...(upstreamError?.causes ?? [])];

  if (enrichmentDiagnostics?.billingInfoError) {
    const bErr = enrichmentDiagnostics.billingInfoError;
    causes.push({
      department: 'billing-info',
      causeId: bErr.httpStatus,
      type: 'error',
      code: bErr.httpStatus === 403 ? 'billing_info.http_403_forbidden' : `billing_info.http_${bErr.httpStatus}`,
      references: ['/orders/billing-info/MLB/:id', 'buyer.billing_info.id'],
      message: bErr.externalCode
        ? `GET /orders/billing-info/MLB/:id bloqueado (${bErr.httpStatus} ${bErr.externalCode}${bErr.blockedBy ? ` · ${bErr.blockedBy}` : ''}).`
        : `GET /orders/billing-info/MLB/:id retornou HTTP ${bErr.httpStatus}.`,
    });
  }
  if (enrichmentDiagnostics?.shipmentError) {
    const sErr = enrichmentDiagnostics.shipmentError;
    causes.push({
      department: 'shipping',
      causeId: sErr.httpStatus,
      type: 'error',
      code: sErr.httpStatus === 403 ? 'shipments.http_403_forbidden' : `shipments.http_${sErr.httpStatus}`,
      references: ['/shipments/:id', 'order.shipping.id'],
      message: sErr.externalCode
        ? `GET /shipments/:id bloqueado (${sErr.httpStatus} ${sErr.externalCode}${sErr.blockedBy ? ` · ${sErr.blockedBy}` : ''}).`
        : `GET /shipments/:id retornou HTTP ${sErr.httpStatus}.`,
    });
  }

  const hasBuyerFirstName = isPresentUnmasked(order.buyer.first_name);
  const hasBuyerLastName = isPresentUnmasked(order.buyer.last_name);
  const hasBuyerEmail = isPresentUnmasked(order.buyer.email);
  const hasBuyerPhone = isPresentUnmasked(order.buyer.phone?.number);
  const hasEmbeddedDocType = isPresentUnmasked(order.buyer.billing_info?.doc_type);
  const hasEmbeddedDocNumber = isPresentUnmasked(order.buyer.billing_info?.doc_number);
  const hasEmbeddedReceiverAddress = isPresentUnmasked(order.shipping?.receiver_address?.street_name);

  const address = shipment?.destination.shipping_address ?? order.shipping?.receiver_address ?? undefined;
  const hasAddress = Boolean(
    address &&
    isPresentUnmasked(address.street_name) &&
    isPresentUnmasked(address.street_number == null ? undefined : String(address.street_number)) &&
    isPresentUnmasked(address.neighborhood?.name) &&
    isPresentUnmasked(address.city?.name) &&
    isPresentUnmasked(address.state?.id) &&
    isPresentUnmasked(address.zip_code),
  );

  const identification = billingInfo?.buyer.billing_info.identification ?? buyerProfile?.identification;
  const rawDoc = isPresentUnmasked(identification?.number)
    ? identification!.number
    : order.buyer.billing_info?.doc_number;
  const hasDoc = isPresentUnmasked(rawDoc);

  const rawEmail = isPresentUnmasked(buyerProfile?.email) ? buyerProfile!.email : order.buyer.email;
  const hasEmail = isPresentUnmasked(rawEmail);

  const billingName = billingInfo?.buyer.billing_info;
  const name = billingName?.name?.trim()
    ? [billingName.name, billingName.last_name].filter(Boolean).join(' ').trim()
    : [buyerProfile?.first_name ?? order.buyer.first_name, buyerProfile?.last_name ?? order.buyer.last_name].filter(Boolean).join(' ').trim();
  const hasName = isPresentUnmasked(name) && name.trim().length >= 2;

  const missingCanonicalFields: MeliCanonicalMissingField[] = [];
  const blockingReasons: string[] = [];
  const tags = Array.isArray(order.tags) ? order.tags : [];

  if (!hasAddress) {
    missingCanonicalFields.push('shippingAddress');
    const noShippingTag = tags.includes('no_shipping');
    if (enrichmentDiagnostics?.shipmentError) {
      const sErr = enrichmentDiagnostics.shipmentError;
      blockingReasons.push(sErr.externalCode ? `shipments.http_${sErr.httpStatus}_${sErr.externalCode}` : `shipments.http_${sErr.httpStatus}`);
    } else if (order.shipping?.id == null && noShippingTag) {
      blockingReasons.push('shipping.id_null_no_shipping');
    } else {
      blockingReasons.push('shipping.receiver_address_missing');
    }
    causes.push({
      department: 'shipping',
      type: 'error',
      code: order.shipping?.id == null ? 'shipping.no_shipping_address_in_order' : 'shipping.receiver_address_missing',
      references: [
        'order.shipping.id',
        'order.shipping.receiver_address',
        ...(noShippingTag ? ['order.tags[no_shipping]'] : []),
      ],
      message: order.shipping?.id == null
        ? 'Pedido com shipping.id=null (not_specified / no_shipping) sem receiver_address na API.'
        : 'Endereço de entrega incompleto ou ausente nos recursos retornados.',
    });
  }

  if (!hasDoc) {
    missingCanonicalFields.push('customer.documentNumber');
    if (enrichmentDiagnostics?.billingInfoError) {
      const bErr = enrichmentDiagnostics.billingInfoError;
      blockingReasons.push(bErr.externalCode ? `billing_info.http_${bErr.httpStatus}_${bErr.externalCode}` : `billing_info.http_${bErr.httpStatus}`);
    } else {
      blockingReasons.push('customer.document_number_missing');
    }
    causes.push({
      department: 'customer',
      type: 'error',
      code: 'customer.document_number_missing',
      references: ['buyer.billing_info.doc_number', 'billingInfo.buyer.billing_info.identification'],
      message: 'Documento CPF/CNPJ do comprador ausente nos recursos retornados.',
    });
  }

  if (!hasEmail) {
    missingCanonicalFields.push('customer.email');
    blockingReasons.push('buyer.email_omitted_by_orders_api');
    causes.push({
      department: 'customer',
      type: 'error',
      code: 'customer.email_missing',
      references: ['order.buyer.email'],
      message: 'E-mail do comprador ausente ou omitido em GET /orders/:id.',
    });
  }

  if (!hasName) {
    missingCanonicalFields.push('customer.name');
    blockingReasons.push('buyer.name_missing');
    causes.push({
      department: 'customer',
      type: 'error',
      code: 'customer.name_missing',
      references: ['order.buyer.first_name', 'billingInfo.buyer.billing_info.name'],
      message: 'Nome do comprador ausente ou incompleto nos recursos retornados.',
    });
  }

  return {
    hasBuyerFirstName,
    hasBuyerLastName,
    hasBuyerEmail,
    hasBuyerPhone,
    hasEmbeddedDocType,
    hasEmbeddedDocNumber,
    hasEmbeddedReceiverAddress,
    hasAddress,
    hasDoc,
    hasName,
    missingCanonicalFields,
    blockingReasons,
    causes,
  };
}
export function buildOrderEnrichmentDiagnostics(
  order: MeliOrder,
  shipment: MeliShipment | undefined,
  billing: MeliBillingInfo | undefined,
  profile: MeliBuyerProfile | undefined,
  enrichmentDiagnostics: MeliOrderEnrichmentDiagnostics | undefined,
  fallbackMessage: string,
): AdapterErrorDiagnostics {
  const upstreamError = selectPrimaryMeliEnrichmentError(enrichmentDiagnostics);
  const analysis = analyzeMeliOrderIrReadiness({
    order,
    shipment,
    billingInfo: billing,
    buyerProfile: profile,
    enrichmentDiagnostics,
  });

  return {
    httpStatus: upstreamError?.httpStatus ?? 422,
    logicalEndpoint: upstreamError?.logicalEndpoint ?? '/orders/:id',
    ...(upstreamError?.externalError ? { externalError: upstreamError.externalError } : upstreamError ? {} : { externalError: 'enrichment_required' }),
    ...(upstreamError?.externalCode ? { externalCode: upstreamError.externalCode } : {}),
    ...(upstreamError?.blockedBy ? { blockedBy: upstreamError.blockedBy } : {}),
    externalMessage: upstreamError?.externalMessage ?? fallbackMessage,
    causes: analysis.causes,
  };
}
function required(
  value: string | null | undefined,
  onMissing: () => AdapterErrorDiagnostics,
  message = 'Dados autorizados insuficientes para representar o pedido na IR atual.',
): string {
  if (!isPresentUnmasked(value)) {
    throw new AdapterError('ADAPTER_ENRICHMENT_REQUIRED', message, 422, onMissing());
  }
  return value.trim();
}
function cents(value: string | number): number {
  const amount = Number(value);
  const result = Math.round(amount * 100);
  if (!Number.isFinite(amount) || amount < 0 || !Number.isSafeInteger(result)) {
    throw new AdapterError('IR_SEMANTIC_VALIDATION_ERROR', 'Valor monetário fora dos limites canônicos.');
  }
  return result;
}
function createdAt(value: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!match) throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Data do pedido deve informar horário e fuso válidos.');
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) {
    throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Data do pedido inválida.');
  }
  return date;
}
function mismatch(): never {
  throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Recursos não pertencem ao mesmo pedido, comprador ou vendedor.');
}

export function parseMeliOrderToCanonical(input: MeliOrderInput, context: MeliParseContext): CanonicalOrder {
  const order = decodeMeliOrder(input.order);
  if (externalId(order.seller.id) !== externalId(context.expectedSellerId)) mismatch();
  if (order.currency_id !== 'BRL' || (order.context?.site && order.context.site !== 'MLB')) {
    throw new AdapterError('ADAPTER_UNSUPPORTED_ORDER', 'Esta versão do adaptador suporta somente pedidos brasileiros em BRL.');
  }
  const status = Object.hasOwn(statuses, order.status) ? statuses[order.status] : undefined;
  if (!status) throw new AdapterError('ADAPTER_UNSUPPORTED_ORDER', 'Estado do pedido sem representação canônica suportada.');

  const buyerId = externalId(order.buyer.id);
  const shipment = input.shipment === undefined ? undefined : decodeMeliShipment(input.shipment);
  if (shipment && (!order.shipping?.id || externalId(shipment.id) !== externalId(order.shipping.id) || externalId(shipment.destination.receiver_id) !== buyerId)) mismatch();
  const billing = input.billingInfo === undefined ? undefined : decodeMeliBillingInfo(input.billingInfo);
  if (billing && (externalId(billing.buyer.cust_id) !== buyerId || externalId(billing.seller.cust_id) !== externalId(order.seller.id))) mismatch();
  const profile = input.buyerProfile === undefined ? undefined : decodeMeliBuyerProfile(input.buyerProfile);
  if (profile && externalId(profile.id) !== buyerId) mismatch();

  const makeDiagnostics = (msg = 'Dados autorizados insuficientes para representar o pedido na IR atual.') =>
    buildOrderEnrichmentDiagnostics(order, shipment, billing, profile, input.enrichmentDiagnostics, msg);

  const address = shipment?.destination.shipping_address ?? order.shipping?.receiver_address ?? undefined;
  const restricted = input.personalDataPolicy === 'ALLOW_RESTRICTED';
  const arranged = restricted && !address && !order.shipping?.id && order.tags?.includes('no_shipping');
  if (!address && !arranged) {
    const addrMsg = 'Endereço de entrega não disponível para a IR atual.';
    throw new AdapterError('ADAPTER_ENRICHMENT_REQUIRED', addrMsg, 422, makeDiagnostics(addrMsg));
  }
  if (address?.country && address.country.id !== 'BR') throw new AdapterError('ADAPTER_UNSUPPORTED_ORDER', 'Endereço fora do recorte brasileiro.');
  const billingDoc = billing?.buyer.billing_info.identification;
  const profileDoc = profile?.identification;
  const orderDoc = order.buyer.billing_info;
  const docPair = isPresentUnmasked(billingDoc?.number)
    ? { type: billingDoc?.type ?? undefined, number: billingDoc!.number! }
    : isPresentUnmasked(profileDoc?.number)
      ? { type: profileDoc?.type ?? undefined, number: profileDoc!.number! }
      : { type: orderDoc?.doc_type ?? undefined, number: orderDoc?.doc_number ?? undefined };
  const documentType = docPair.type ?? billingDoc?.type ?? profileDoc?.type ?? orderDoc?.doc_type;
  if (documentType && !['CPF', 'CNPJ'].includes(documentType)) throw new AdapterError('ADAPTER_UNSUPPORTED_ORDER', 'Documento sem representação no recorte brasileiro.');
  const documentNumber = restricted && !isPresentUnmasked(docPair.number) ? null : required(docPair.number, makeDiagnostics).replace(/\D/g, '');
  if (documentNumber !== null && ((documentType === 'CPF' && documentNumber.length !== 11) || (documentType === 'CNPJ' && documentNumber.length !== 14))) {
    throw new AdapterError('IR_SEMANTIC_VALIDATION_ERROR', 'Documento incompatível com o tipo informado.');
  }

  const mappings = new Map<string, string>();
  for (const mapping of context.skuMappings) {
    if (!/^MLB[0-9]+$/.test(mapping.itemId) || !mapping.sku.trim() || mapping.sku !== mapping.sku.trim()) {
      throw new AdapterError('ADAPTER_INVALID_CONTEXT', 'Mapeamento canônico inválido.');
    }
    const key = `${mapping.itemId}:${mapping.variationId === undefined ? '' : externalId(mapping.variationId)}`;
    if (mappings.has(key)) throw new AdapterError('ADAPTER_INVALID_CONTEXT', 'Mapeamento canônico ambíguo.');
    mappings.set(key, mapping.sku);
  }
  const items = order.order_items.map(line => {
    const key = `${line.item.id}:${line.item.variation_id == null ? '' : externalId(line.item.variation_id)}`;
    const sku = mappings.get(key);
    if (!sku) throw new AdapterError('UNMAPPED_SPOKE_SKU', 'Item/variação sem mapeamento canônico ativo.');
    if (line.currency_id && line.currency_id !== order.currency_id) throw new AdapterError('ADAPTER_UNSUPPORTED_ORDER', 'Moedas divergentes no pedido.');
    return { sku, externalItemId: line.item.id, title: line.item.title.trim(), unitPriceCents: cents(line.unit_price), quantity: line.quantity, currency: order.currency_id };
  });
  const billingName = billing?.buyer.billing_info;
  const name = billingName?.name?.trim()
    ? [billingName.name, billingName.last_name].filter(Boolean).join(' ').trim()
    : [profile?.first_name ?? order.buyer.first_name, profile?.last_name ?? order.buyer.last_name].filter(Boolean).join(' ').trim();
  const buyerPhone = profile?.phone ?? order.buyer.phone;
  const rawEmail = profile?.email ?? order.buyer.email;
  const email = restricted && !isPresentUnmasked(rawEmail) ? null : required(rawEmail, makeDiagnostics);
  const phone = shipment?.destination.receiver_phone?.trim() || (buyerPhone?.number ? `${buyerPhone.area_code ?? ''}${buyerPhone.number}`.trim() : undefined);
  const canonical: CanonicalOrder = {
    id: context.canonicalOrderId, source: 'MERCADO_LIVRE', externalOrderId: externalId(order.id),
    createdAt: createdAt(order.date_created), status, totalAmountCents: cents(order.total_amount),
    customer: {
      externalCustomerId: buyerId, documentNumber, name: required(name, makeDiagnostics),
      email, ...(phone ? { phone } : {}),
      ...(documentNumber === null || email === null ? { unavailableData: {
        ...(documentNumber === null ? { documentNumber: input.enrichmentDiagnostics?.billingInfoError?.httpStatus === 403 ? 'ACCESS_DENIED' as const : 'NOT_PROVIDED' as const } : {}),
        ...(email === null ? { email: 'NOT_PROVIDED' as const } : {}),
      } } : {}),
    },
    shippingAddress: !address ? { kind: 'ARRANGED', reason: 'NO_SHIPPING' } : {
      street: required(address.street_name, makeDiagnostics), number: required(address.street_number == null ? undefined : String(address.street_number), makeDiagnostics),
      neighborhood: required(address.neighborhood?.name, makeDiagnostics), city: required(address.city?.name, makeDiagnostics),
      state: required(address.state?.id, makeDiagnostics).replace(/^BR-/i, '').toUpperCase(), postalCode: required(address.zip_code, makeDiagnostics).replace(/\D/g, ''),
      ...(address.comment?.trim() ? { complement: address.comment.trim() } : {}),
    }, items,
  };
  if (!isCanonicalOrder(canonical)) throw new AdapterError('IR_SEMANTIC_VALIDATION_ERROR', 'Pedido incompatível com a IR; confira dados obrigatórios, totais, frete e descontos.');
  return canonical;
}

/** A notificação é um aviso não confiável; nenhum recurso arbitrário é retornado. */
export function parseMeliOrderNotification(raw: unknown, expected: { applicationId: string; sellerId: string }): { orderId: string } {
  const notification = decodeMeliNotification(raw);
  if (externalId(notification.application_id) !== externalId(expected.applicationId) || externalId(notification.user_id) !== externalId(expected.sellerId)) mismatch();
  return { orderId: externalId(notification.resource.slice('/orders/'.length)) };
}

export const meliAdapter: SpokeAdapter<MeliOrderInput, MeliParseContext> = {
  source: 'MERCADO_LIVRE', parseOrderToCanonical: parseMeliOrderToCanonical,
};
