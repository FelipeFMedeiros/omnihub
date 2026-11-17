import type { MarketplaceSource } from '@omnihub/canonical-ir';
import { decodeMeliOrder } from './mercadolivre/schemas';
/** Projeções dos snapshots já persistidos, sem reconstruir a tradução histórica. */
export function inspectRawSnapshot(source: MarketplaceSource, raw: unknown): unknown {
  if (source !== 'MERCADO_LIVRE' || !raw || typeof raw !== 'object' || !('order' in raw)) return { redacted: true };
  try {
    const order = decodeMeliOrder(raw.order);
    return { order: { id: order.id, status: order.status, date_created: order.date_created, currency_id: order.currency_id, total_amount: order.total_amount,
      buyer: { redacted: true }, seller: { redacted: true }, shipping: { redacted: true },
      order_items: order.order_items.map(i => ({ item: { id: i.item.id, variation_id: i.item.variation_id ?? null }, quantity: i.quantity, unit_price: i.unit_price })) } };
  } catch { return { redacted: true }; }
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
