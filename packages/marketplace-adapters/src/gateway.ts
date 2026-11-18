import type { CanonicalOrder, MarketplaceSource } from '@omnihub/canonical-ir';
import { AdapterError } from './errors';
import { externalId } from './mercadolivre/schemas';
export interface SpokeReference { source: Exclude<MarketplaceSource, 'MANUAL'>; externalOrderId: string }
export interface SpokeMapping { externalItemId: string; externalVariantId: string; sku: string }
export function validateSpokeMapping(source: MarketplaceSource, mapping: SpokeMapping, transportMode?: 'OFFICIAL_TEST_USER' | 'LOCAL_FIXTURE'): void {
  if (source !== 'MERCADO_LIVRE' || !/^MLB[0-9]+$/.test(mapping.externalItemId)) throw new AdapterError('ADAPTER_INVALID_CONTEXT','Mapeamento não corresponde a um canal/anúncio implementado.');
  if (transportMode === 'OFFICIAL_TEST_USER' && mapping.externalItemId === 'MLB1234567890') throw new AdapterError('ADAPTER_INVALID_CONTEXT', 'Identificador sintético da demonstração não pode ser vinculado a conexão oficial.');
  if (mapping.externalVariantId) externalId(mapping.externalVariantId);
}
export interface LoadedSpokeOrder {
  raw: unknown;
  cancelled?: boolean;
  parse(context: { canonicalOrderId: string; mappings: readonly SpokeMapping[] }): CanonicalOrder;
}
export interface SpokeGateway {
  readonly source: SpokeReference['source'];
  readonly externalAccountId: string;
  identifyNotification(raw: unknown): SpokeReference;
  loadOrder(externalOrderId: string): Promise<LoadedSpokeOrder>;
  updateStock(mapping: SpokeMapping, availableQuantity: number): Promise<void>;
  checkConnection(): Promise<{ testUser: boolean }>;
}
