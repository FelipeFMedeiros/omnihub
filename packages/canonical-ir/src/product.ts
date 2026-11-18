export type ProductStatus = 'DRAFT' | 'ACTIVE' | 'ARCHIVED';

export type CatalogProvenanceSource = 'HUB_MANUAL' | 'CONNECTION' | 'ERP';

export type PrimaryReferenceKind = 'CONNECTION' | 'ERP';

export type StockAuthorityPolicy = 'HUB' | 'ERP';

export interface CatalogProvenance {
  readonly source: CatalogProvenanceSource;
  readonly sourceId: string | null;
  readonly externalRef: string | null;
  readonly recordedAt: Date;
}

export interface CanonicalProduct {
  readonly id: string;
  readonly sku: string;
  readonly title: string;
  readonly status: ProductStatus;
  readonly description: string | null;
  readonly imageUrl: string | null;
  readonly variantGroup: string | null;
  readonly variantLabel: string | null;
  readonly basePriceCents: number;
  readonly currentStock: number;
  readonly reservedStock: number;
  readonly safetyStock: number;
  readonly revision: number;
  readonly archivedAt: Date | null;
  readonly provenance: CatalogProvenance;
  readonly updatedAt: Date;
}
