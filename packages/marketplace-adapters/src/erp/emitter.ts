import { createHash } from 'node:crypto';
import { Type } from '@sinclair/typebox';
import { isCanonicalOrder, type CanonicalOrder } from '@omnihub/canonical-ir';
import { AdapterError } from '../errors';
import { decoder } from '../mercadolivre/schemas';

export const LegacyErpOrderSchema = Type.Object({
  codigo_pedido: Type.String({ minLength: 1, maxLength: 200 }), origem_canal: Type.String({ minLength: 1 }),
  documento_cliente: Type.Union([Type.String({ pattern: '^(?:[0-9]{11}|[0-9]{14})$' }), Type.Null()]),
  cep_entrega: Type.Union([Type.String({ pattern: '^[0-9]{8}$' }), Type.Null()]), uf_entrega: Type.Union([Type.String({ pattern: '^[A-Z]{2}$' }), Type.Null()]),
  modalidade_entrega: Type.Optional(Type.Literal('COMBINADA')),
  dados_indisponiveis: Type.Optional(Type.Object({
    documento_cliente: Type.Optional(Type.Union([Type.Literal('NOT_PROVIDED'),Type.Literal('ACCESS_DENIED')])),
    email: Type.Optional(Type.Union([Type.Literal('NOT_PROVIDED'),Type.Literal('ACCESS_DENIED')])),
  }, { additionalProperties: false })),
  valor_total: Type.Number({ minimum: 0 }),
  itens_pedido: Type.Array(Type.Object({ codigo_sku: Type.String({ minLength: 1, maxLength: 100 }), quantidade: Type.Integer({ minimum: 1, maximum: 2147483647 }), preco_unitario: Type.Number({ minimum: 0 }) }, { additionalProperties: false }), { minItems: 1 }),
}, { additionalProperties: false });
const decode = decoder(LegacyErpOrderSchema);
export type LegacyErpOrderPayload = ReturnType<typeof decode>;
export function decodeLegacyErpOrder(value: unknown): LegacyErpOrderPayload {
  const order = decode(value);
  if ((order.documento_cliente === null) !== Boolean(order.dados_indisponiveis?.documento_cliente)) throw new AdapterError('IR_SEMANTIC_VALIDATION_ERROR','Documento ausente exige motivo explícito.');
  const arranged = order.modalidade_entrega === 'COMBINADA';
  if (arranged ? order.cep_entrega !== null || order.uf_entrega !== null : order.cep_entrega === null || order.uf_entrega === null) throw new AdapterError('IR_SEMANTIC_VALIDATION_ERROR','Modalidade e endereço de entrega incompatíveis.');
  const cents = (n: number) => Math.round(n * 100);
  const total = order.itens_pedido.reduce((sum, line) => sum + cents(line.preco_unitario) * line.quantidade, 0);
  if (!Number.isSafeInteger(total) || total !== cents(order.valor_total)) throw new AdapterError('IR_SEMANTIC_VALIDATION_ERROR', 'Total legado incompatível com os itens.');
  // Ordem canônica determinística de chaves (independente de PostgreSQL jsonb vs Elysia),
  // preservando semântica e ordem exata dos elementos de itens_pedido.
  return {
    codigo_pedido: order.codigo_pedido,
    origem_canal: order.origem_canal,
    documento_cliente: order.documento_cliente,
    cep_entrega: order.cep_entrega,
    uf_entrega: order.uf_entrega,
    ...(order.modalidade_entrega ? { modalidade_entrega: order.modalidade_entrega } : {}),
    ...(order.dados_indisponiveis ? { dados_indisponiveis: order.dados_indisponiveis } : {}),
    valor_total: order.valor_total,
    itens_pedido: order.itens_pedido.map(line => ({
      codigo_sku: line.codigo_sku,
      quantidade: line.quantidade,
      preco_unitario: line.preco_unitario,
    })),
  };
}
export function serializeCanonicalLegacyErpOrder(value: unknown): string {
  return JSON.stringify(decodeLegacyErpOrder(value));
}
export function hashLegacyErpOrder(value: unknown): string {
  return createHash('sha256').update(serializeCanonicalLegacyErpOrder(value)).digest('hex');
}
export function emitCanonicalOrderToLegacyErp(order: CanonicalOrder, externalIdempotencyKey?: string): LegacyErpOrderPayload {
  if (!isCanonicalOrder(order)) throw new AdapterError('IR_SEMANTIC_VALIDATION_ERROR', 'IR inválida para emissão.');
  return decodeLegacyErpOrder({
    codigo_pedido: externalIdempotencyKey ?? `${order.source}-${order.externalOrderId}`, origem_canal: order.source,
    documento_cliente: order.customer.documentNumber,
    cep_entrega: 'kind' in order.shippingAddress ? null : order.shippingAddress.postalCode,
    uf_entrega: 'kind' in order.shippingAddress ? null : order.shippingAddress.state,
    ...('kind' in order.shippingAddress ? { modalidade_entrega: 'COMBINADA' } : {}),
    ...(order.customer.unavailableData ? { dados_indisponiveis: {
      ...(order.customer.unavailableData.documentNumber ? { documento_cliente: order.customer.unavailableData.documentNumber } : {}),
      ...(order.customer.unavailableData.email ? { email: order.customer.unavailableData.email } : {}),
    } } : {}),
    valor_total: Number((order.totalAmountCents / 100).toFixed(2)),
    itens_pedido: order.items.map(item => ({ codigo_sku: item.sku, quantidade: item.quantity, preco_unitario: Number((item.unitPriceCents / 100).toFixed(2)) })),
  });
}
