import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { canonicalOrders, connections, pipelineJobs, products, spokeMappings, workspaces, type Database } from '@omnihub/database';
import {
  AdapterError,
  evaluateMeliPublishReadiness,
  extractPersistedJobDiagnostics,
  isSafeMeliTestListingTitle,
  parseImageDimensions,
  validateSpokeMapping,
  verifyTestPictureAsset,
  type MeliPictureAssetVerification,
  type MeliTestItemAttributeInput,
  type MeliTestItemPublishInput,
} from '@omnihub/marketplace-adapters';
import { and, desc, eq } from 'drizzle-orm';
import { HubError } from '../errors';
import { ConnectionCredentialStore } from './connection-credentials';

export type MeliListingOperatorAction =
  | 'inspect-seller'
  | 'predict-category'
  | 'inspect-category'
  | 'list-items'
  | 'inspect-item'
  | 'inspect-order'
  | 'dry-run-publish'
  | 'validate-publish'
  | 'publish'
  | 'bind-item'
  | 'activate'
  | 'pause';

export interface MeliListingOperatorInput {
  readonly action: MeliListingOperatorAction;
  readonly workspaceId: string;
  readonly ownerId: string;
  readonly connectionId: string;
  readonly expectedSellerId: string;
  readonly query?: string;
  readonly categoryId?: string;
  readonly itemId?: string;
  readonly orderId?: string;
  readonly variationId?: string;
  readonly sku?: string;
  readonly title?: string;
  readonly listingTypeId?: 'gold_special' | 'free' | 'gold_pro';
  readonly condition?: 'new' | 'used';
  readonly attributes?: readonly MeliTestItemAttributeInput[];
  readonly saleTerms?: readonly MeliTestItemAttributeInput[];
  readonly shippingMode?: 'me2' | 'custom' | 'not_specified';
  readonly pictureUrl?: string;
  readonly useAppTestPicture?: boolean;
  readonly allowMissingPictures?: boolean;
  readonly allowExistingMapping?: boolean;
  readonly allowDuplicateItem?: boolean;
  readonly skipValidate?: boolean;
  readonly confirmPublish?: boolean;
  readonly confirmActivate?: boolean;
  readonly confirmPause?: boolean;
  readonly statusFilter?: 'active' | 'paused' | 'under_review' | 'payment_required' | 'inactive' | 'closed';
  readonly limit?: number;
  readonly offset?: number;
  readonly syncEnabled?: 'Y' | 'N';
  readonly dashboardDistDir?: string;
  readonly pictureTransport?: (request: Request) => Promise<Response>;
}

export async function resolveAppNeutralTestPicture(options: {
  readonly publicHubUrl: string;
  readonly dashboardDistDir?: string;
  readonly transport?: (request: Request) => Promise<Response>;
}): Promise<MeliPictureAssetVerification> {
  const origin = options.publicHubUrl.trim().replace(/\/+$/, '');
  const distDir = options.dashboardDistDir ?? process.env.DASHBOARD_DIST ?? resolve(process.cwd(), 'apps/web-dashboard/dist');
  const assetsDir = join(distDir, 'assets');
  let selectedAssetName = 'omnihub-logo-CX7a0rgN.png';
  try {
    const entries = await readdir(assetsDir);
    const logo = entries.find(e => /^omnihub-logo-.*\.png$/i.test(e));
    const symbol = entries.find(e => /^omnihub-symbol-.*\.png$/i.test(e));
    if (logo) selectedAssetName = logo;
    else if (symbol) selectedAssetName = symbol;
    const localBytes = new Uint8Array(await readFile(join(assetsDir, selectedAssetName)));
    const localDims = parseImageDimensions(localBytes);
    if (!localDims || localDims.width < 500 || localDims.height < 500) {
      throw new AdapterError('ADAPTER_INVALID_PAYLOAD', 'Asset local de imagem de teste inválido ou menor que 500x500 px.', 422);
    }
  } catch (error) {
    if (error instanceof AdapterError) throw error;
    // Se o diretório dist não estiver acessível localmente, valida diretamente via HTTPS público.
  }
  const publicUrl = `${origin}/assets/${selectedAssetName}`;
  return verifyTestPictureAsset(publicUrl, options.transport);
}

export async function executeMeliListingOperatorAction(
  db: Database,
  store: ConnectionCredentialStore,
  input: MeliListingOperatorInput,
): Promise<unknown> {
  const [workspace] = await db.select().from(workspaces).where(and(
    eq(workspaces.id, input.workspaceId),
    eq(workspaces.kind, 'ACCOUNT'),
    eq(workspaces.ownerId, input.ownerId),
  ));
  if (!workspace) throw new HubError(409, 'MELI_OP_TARGET_MISMATCH', 'Workspace/proprietário não conferem.');

  const [connection] = await db.select().from(connections).where(and(
    eq(connections.workspaceId, input.workspaceId),
    eq(connections.id, input.connectionId),
  ));
  if (!connection || connection.platform !== 'MERCADO_LIVRE' || connection.transportMode !== 'OFFICIAL_TEST_USER' || connection.state !== 'ACTIVE' || connection.credentialState !== 'CONNECTED') {
    throw new HubError(409, 'MELI_OP_CONNECTION_INVALID', 'Conexão oficial Mercado Livre ACTIVE/CONNECTED não encontrada.');
  }
  if (connection.externalAccountId !== input.expectedSellerId) {
    throw new HubError(409, 'MELI_OP_SELLER_MISMATCH', 'Vendedor vinculado diverge de --expected-seller.');
  }

  const context = { workspaceId: input.workspaceId };
  const sku = input.sku ?? 'SKU-MELI-TESTE-01';

  if (input.action === 'inspect-seller') {
    return store.use(context, input.connectionId, async (meli) => {
      const capabilities = await meli.inspectSellerCapabilities();
      return {
        checkedAt: new Date().toISOString(),
        custodyMode: 'hub_connection_credential_store_lease',
        seller: capabilities,
        recommendedTitleField: capabilities.userProductSeller ? 'family_name' : 'title',
      };
    });
  }

  if (input.action === 'predict-category') {
    if (!input.query?.trim()) throw new HubError(422, 'MELI_OP_MISSING_ARGUMENT', 'Argumento explícito obrigatório: --query.');
    return store.use(context, input.connectionId, async (meli) => ({
      checkedAt: new Date().toISOString(),
      query: input.query!,
      predictions: await meli.predictCategories(input.query!),
    }));
  }

  if (input.action === 'inspect-category') {
    if (!input.categoryId?.trim()) throw new HubError(422, 'MELI_OP_MISSING_ARGUMENT', 'Argumento explícito obrigatório: --category.');
    return store.use(context, input.connectionId, async (meli) => ({
      checkedAt: new Date().toISOString(),
      category: await meli.inspectCategory(input.categoryId!),
    }));
  }

  if (input.action === 'list-items') {
    const existingMappings = await db.select().from(spokeMappings).where(and(
      eq(spokeMappings.workspaceId, input.workspaceId),
      eq(spokeMappings.connectionId, input.connectionId),
    ));
    return store.use(context, input.connectionId, async (meli) => {
      const search = await meli.listSellerItems({
        ...(input.statusFilter ? { status: input.statusFilter } : {}),
        sellerSku: sku,
        titleContains: 'item de teste',
        limit: input.limit ?? 10,
        offset: input.offset ?? 0,
      });
      return {
        checkedAt: new Date().toISOString(),
        custodyMode: 'hub_connection_credential_store_lease',
        sellerId: search.sellerId,
        targetSku: sku,
        existingHubMappings: existingMappings.map(m => ({
          id: m.id,
          productId: m.productId,
          externalItemId: m.externalItemId,
          externalVariantId: m.externalVariantId,
          externalSku: m.externalSku,
          syncEnabled: m.syncEnabled,
        })),
        paging: search.paging,
        items: search.items,
        matchingItems: search.matchingItems,
        selectedItem: search.selectedItem,
        hasExistingMatchingItem: search.matchingItems.length > 0,
      };
    });
  }

  if (input.action === 'inspect-item') {
    if (!input.itemId?.trim()) throw new HubError(422, 'MELI_OP_MISSING_ARGUMENT', 'Argumento explícito obrigatório: --item-id.');
    const existingMappings = await db.select().from(spokeMappings).where(and(
      eq(spokeMappings.workspaceId, input.workspaceId),
      eq(spokeMappings.connectionId, input.connectionId),
    ));
    const boundMapping = existingMappings.find(m => m.externalItemId === input.itemId!.trim()) ?? null;
    return store.use(context, input.connectionId, async (meli) => {
      const item = await meli.inspectItem(input.itemId!.trim());
      return {
        checkedAt: new Date().toISOString(),
        custodyMode: 'hub_connection_credential_store_lease',
        item,
        stateDiagnosis: item.stateDiagnosis,
        shippingAndIrDiagnosis: {
          itemShippingMode: item.shippingMode,
          itemShippingLogisticType: item.shippingLogisticType,
          itemShippingTags: item.shippingTags,
          sellerMercadoEnviosStatus: item.sellerAccountStatus.mercadoEnviosStatus,
          irAddressReadiness: item.stateDiagnosis.irAddressReadiness,
          requiresSellerPanelForMe2:
            item.sellerAccountStatus.mercadoEnviosStatus === 'not_accepted' ||
            item.shippingTags.includes('adoption_required'),
          guidance: item.stateDiagnosis.irAddressReadiness === 'NOT_SPECIFIED_RISK_NO_RECEIVER_ADDRESS'
            ? 'Anúncio com shipping.mode=not_specified (combinar entrega com o vendedor): caso o pedido oficial omita shipping.id e receiver_address em /orders/:id, a compilação IR falhará fechado com ADAPTER_ENRICHMENT_REQUIRED sem inventar PII. Habilitar ME2 exige ação humana na conta do vendedor no painel Mercado Livre.'
            : 'Modo de envio configurado no anúncio; a presença efetiva de receiver_address será conferida na consulta autorizada /orders/:id e /shipments/:id após a compra.',
        },
        boundMapping: boundMapping ? {
          id: boundMapping.id,
          productId: boundMapping.productId,
          externalItemId: boundMapping.externalItemId,
          externalVariantId: boundMapping.externalVariantId,
          externalSku: boundMapping.externalSku,
          syncEnabled: boundMapping.syncEnabled,
        } : null,
        recommendedSyncEnabled: item.stockModel === 'unsupported_multi_origin' ? 'N' : 'Y',
      };
    });
  }

  if (input.action === 'inspect-order') {
    const orderId = input.orderId?.trim() ?? '';
    if (!orderId) throw new HubError(422, 'MELI_OP_MISSING_ARGUMENT', 'Argumento explícito obrigatório: --order-id.');
    if (!/^[1-9][0-9]*$/.test(orderId)) {
      throw new HubError(422, 'MELI_OP_INVALID_ARGUMENT', '--order-id deve conter identificador numérico válido.');
    }
    if (orderId === '2000000000000001' || orderId === '2000000000000002') {
      throw new HubError(422, 'SYNTHETIC_ORDER_FORBIDDEN', 'Identificador sintético de fixture não pode ser inspecionado na API oficial.');
    }
    const [existingOrders, recentJobs] = await Promise.all([
      db.select({ id: canonicalOrders.id, status: canonicalOrders.status, createdAt: canonicalOrders.createdAt })
        .from(canonicalOrders)
        .where(and(
          eq(canonicalOrders.workspaceId, input.workspaceId),
          eq(canonicalOrders.connectionId, input.connectionId),
          eq(canonicalOrders.externalOrderId, orderId),
        )),
      db.select({
        id: pipelineJobs.id,
        state: pipelineJobs.state,
        outcome: pipelineJobs.outcome,
        errorCode: pipelineJobs.errorCode,
        receiptCount: pipelineJobs.receiptCount,
        rawSnapshot: pipelineJobs.rawSnapshot,
        createdAt: pipelineJobs.createdAt,
        finishedAt: pipelineJobs.finishedAt,
      })
        .from(pipelineJobs)
        .where(and(
          eq(pipelineJobs.workspaceId, input.workspaceId),
          eq(pipelineJobs.connectionId, input.connectionId),
          eq(pipelineJobs.externalOrderId, orderId),
        ))
        .orderBy(desc(pipelineJobs.createdAt), desc(pipelineJobs.id))
        .limit(20),
    ]);

    return store.use(context, input.connectionId, async (meli) => {
      const orderInspection = await meli.inspectOrderResources(orderId);
      return {
        checkedAt: new Date().toISOString(),
        custodyMode: 'hub_connection_credential_store_lease',
        orderInspection,
        hubOrders: existingOrders.map(o => ({ id: o.id, status: o.status, createdAt: o.createdAt.toISOString() })),
        hubJobs: recentJobs.map(j => ({
          id: j.id,
          state: j.state,
          outcome: j.outcome,
          errorCode: j.errorCode,
          diagnostics: extractPersistedJobDiagnostics(j.rawSnapshot),
          receiptCount: j.receiptCount,
          createdAt: j.createdAt.toISOString(),
          finishedAt: j.finishedAt?.toISOString() ?? null,
        })),
      };
    });
  }

  if (input.action === 'bind-item') {
    const itemId = input.itemId?.trim() ?? '';
    if (!itemId) throw new HubError(422, 'MELI_OP_MISSING_ARGUMENT', 'Argumento explícito obrigatório: --item-id.');
    if (itemId === 'MLB1234567890' || /^sandbox-/i.test(itemId)) {
      throw new HubError(422, 'SYNTHETIC_ITEM_FORBIDDEN', 'Identificador sintético de demonstração não pode ser vinculado a conexão oficial.');
    }
    const [product] = await db.select().from(products).where(and(eq(products.workspaceId, input.workspaceId), eq(products.sku, sku)));
    if (!product) throw new HubError(404, 'CANONICAL_PRODUCT_NOT_FOUND', `Produto canônico ${sku} ainda não provisionado neste negócio.`);

    const item = await store.use(context, input.connectionId, async (meli) => meli.inspectItem(itemId));
    if (item.sellerId !== input.expectedSellerId) {
      throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Anúncio não pertence ao vendedor esperado.', 403);
    }
    if (item.status === 'closed') {
      throw new HubError(409, 'ITEM_NOT_BINDABLE', 'Anúncio fechado (closed) não pode ser vinculado para ciclo de pedido.');
    }
    const variantId = input.variationId?.trim() ?? '';
    if (variantId) {
      const foundVar = item.variations.find(v => v.id === variantId);
      if (!foundVar) {
        throw new AdapterError('ADAPTER_RESOURCE_MISMATCH', 'Variação informada não pertence ao anúncio.', 404);
      }
    }
    const recommendedSync: 'Y' | 'N' = item.stockModel === 'unsupported_multi_origin' ? 'N' : 'Y';
    const syncEnabled: 'Y' | 'N' = input.syncEnabled ?? recommendedSync;
    if (syncEnabled === 'Y' && item.stockModel === 'unsupported_multi_origin') {
      throw new HubError(422, 'UNSUPPORTED_STOCK_SYNC_MODEL', 'Anúncio com estoque multi-origem exige syncEnabled = N nesta PoC.');
    }

    validateSpokeMapping('MERCADO_LIVRE', {
      externalItemId: item.id,
      externalVariantId: variantId,
      sku: product.sku,
    }, 'OFFICIAL_TEST_USER');

    const existing = await db.select().from(spokeMappings).where(and(
      eq(spokeMappings.workspaceId, input.workspaceId),
      eq(spokeMappings.connectionId, input.connectionId),
    ));
    const exactMatch = existing.find(
      m => m.productId === product.id && m.externalItemId === item.id && m.externalVariantId === variantId,
    );
    if (exactMatch) {
      return {
        boundAt: new Date().toISOString(),
        action: 'PRESERVED_EXISTING' as const,
        mapping: {
          id: exactMatch.id,
          productId: exactMatch.productId,
          sku: product.sku,
          externalItemId: exactMatch.externalItemId,
          externalVariantId: exactMatch.externalVariantId,
          externalSku: exactMatch.externalSku,
          syncEnabled: exactMatch.syncEnabled,
        },
        item,
      };
    }
    if (existing.length > 0 && !input.allowExistingMapping) {
      throw new HubError(409, 'SPOKE_MAPPING_CONFLICT', 'A conexão oficial já possui outro anúncio mapeado; revise antes de vincular novo item.');
    }

    const [created] = await db.insert(spokeMappings).values({
      workspaceId: input.workspaceId,
      connectionId: input.connectionId,
      productId: product.id,
      marketplace: 'MERCADO_LIVRE',
      externalItemId: item.id,
      externalVariantId: variantId,
      externalSku: item.sellerSku ?? product.sku,
      syncEnabled,
    }).onConflictDoNothing().returning();
    if (!created) throw new HubError(409, 'SPOKE_MAPPING_CONFLICT', 'Anúncio/variação já mapeado.');

    return {
      boundAt: new Date().toISOString(),
      action: 'CREATED' as const,
      mapping: {
        id: created.id,
        productId: created.productId,
        sku: product.sku,
        externalItemId: created.externalItemId,
        externalVariantId: created.externalVariantId,
        externalSku: created.externalSku,
        syncEnabled: created.syncEnabled,
      },
      item,
    };
  }

  if (input.action === 'activate') {
    if (!input.confirmActivate) {
      throw new HubError(422, 'CONFIRMATION_REQUIRED', 'Passe --confirm-activate para ativar/retomar o anúncio de teste.');
    }
    const itemId = input.itemId?.trim() ?? '';
    if (!itemId) {
      throw new HubError(422, 'MELI_OP_MISSING_ARGUMENT', 'Argumento explícito obrigatório: --item-id.');
    }
    if (itemId === 'MLB1234567890' || /^sandbox-/i.test(itemId)) {
      throw new HubError(422, 'SYNTHETIC_ITEM_FORBIDDEN', 'Identificador sintético de demonstração não pode ser ativado em conexão oficial.');
    }
    const [product] = await db.select().from(products).where(and(eq(products.workspaceId, input.workspaceId), eq(products.sku, sku)));
    if (!product) {
      throw new HubError(404, 'CANONICAL_PRODUCT_NOT_FOUND', `Produto canônico ${sku} ainda não provisionado neste negócio.`);
    }
    const canonicalAvailable = Math.max(0, product.currentStock - product.reservedStock - product.safetyStock);
    if (canonicalAvailable < 1) {
      throw new HubError(409, 'INSUFFICIENT_CANONICAL_STOCK', 'Saldo canônico disponível insuficiente para ativar o anúncio de teste.');
    }

    const existingMappings = await db.select().from(spokeMappings).where(and(
      eq(spokeMappings.workspaceId, input.workspaceId),
      eq(spokeMappings.connectionId, input.connectionId),
    ));
    const boundMapping = existingMappings.find(m => m.externalItemId === itemId) ?? null;
    if (boundMapping && boundMapping.productId !== product.id) {
      throw new HubError(409, 'SPOKE_MAPPING_CONFLICT', 'Anúncio está vinculado a outro produto canônico.');
    }
    if (!boundMapping && existingMappings.length > 0 && !input.allowExistingMapping) {
      throw new HubError(409, 'SPOKE_MAPPING_CONFLICT', 'A conexão oficial possui outro anúncio vinculado; revise antes de ativar item diferente.');
    }

    const activation = await store.use(context, input.connectionId, async (meli) =>
      meli.activateTestItem(itemId, {
        expectedSku: product.sku,
        expectedAvailableQuantity: canonicalAvailable,
      }),
    );

    return {
      checkedAt: new Date().toISOString(),
      custodyMode: 'hub_connection_credential_store_lease',
      workspaceId: input.workspaceId,
      connectionId: input.connectionId,
      canonicalSku: product.sku,
      canonicalAvailableStock: canonicalAvailable,
      mappingBound: boundMapping ? {
        id: boundMapping.id,
        productId: boundMapping.productId,
        externalItemId: boundMapping.externalItemId,
        externalVariantId: boundMapping.externalVariantId,
        externalSku: boundMapping.externalSku,
        syncEnabled: boundMapping.syncEnabled,
      } : null,
      activation,
      shippingAndIrDiagnosis: {
        itemShippingMode: activation.after.shippingMode,
        itemShippingLogisticType: activation.after.shippingLogisticType,
        itemShippingTags: activation.after.shippingTags,
        sellerMercadoEnviosStatus: activation.after.sellerAccountStatus.mercadoEnviosStatus,
        irAddressReadiness: activation.after.stateDiagnosis.irAddressReadiness,
        requiresSellerPanelForMe2:
          activation.after.sellerAccountStatus.mercadoEnviosStatus === 'not_accepted' ||
          activation.after.shippingTags.includes('adoption_required'),
      },
    };
  }

  if (input.action === 'dry-run-publish' || input.action === 'validate-publish' || input.action === 'publish') {
    const [product] = await db.select().from(products).where(and(eq(products.workspaceId, input.workspaceId), eq(products.sku, sku)));
    if (!product) throw new HubError(404, 'CANONICAL_PRODUCT_NOT_FOUND', `Produto canônico ${sku} ainda não provisionado neste negócio.`);
    const available = Math.max(0, product.currentStock - product.reservedStock - product.safetyStock);
    if (available < 1) throw new HubError(409, 'INSUFFICIENT_CANONICAL_STOCK', 'Saldo disponível insuficiente para publicar anúncio de teste.');

    const existingMappings = await db.select().from(spokeMappings).where(and(
      eq(spokeMappings.workspaceId, input.workspaceId),
      eq(spokeMappings.connectionId, input.connectionId),
    ));
    if (existingMappings.length > 0 && !input.allowExistingMapping) {
      throw new HubError(409, 'LISTING_ALREADY_MAPPED', 'A conexão oficial já possui anúncio mapeado; não publique duplicata.');
    }

    const title = input.title ?? 'Item de Teste - Por Favor, Não Ofertar';
    if (!isSafeMeliTestListingTitle(title)) {
      throw new HubError(422, 'INVALID_TEST_TITLE', 'Título precisa conter explicitamente Item de Teste e Não Ofertar.');
    }
    const categoryId = input.categoryId ?? 'MLB9198';
    const listingTypeId = input.listingTypeId ?? 'gold_special';
    const condition = input.condition ?? 'new';
    const price = Number((product.basePriceCents / 100).toFixed(2));
    const attributes = input.attributes ?? [];
    const saleTerms = input.saleTerms ?? [];

    let pictureVerification: MeliPictureAssetVerification | null = null;
    if (input.useAppTestPicture || input.pictureUrl?.trim().toLowerCase() === 'auto') {
      pictureVerification = await resolveAppNeutralTestPicture({
        publicHubUrl: store.settings.publicHubUrl,
        ...(input.dashboardDistDir ? { dashboardDistDir: input.dashboardDistDir } : {}),
        ...(input.pictureTransport ? { transport: input.pictureTransport } : {}),
      });
    } else if (input.pictureUrl?.trim()) {
      pictureVerification = await verifyTestPictureAsset(input.pictureUrl.trim(), input.pictureTransport);
    }

    const publishInput: MeliTestItemPublishInput = {
      title,
      categoryId,
      price,
      availableQuantity: available,
      listingTypeId,
      condition,
      ...(pictureVerification ? { pictureUrls: [pictureVerification.url] } : {}),
      ...(attributes.length ? { attributes } : {}),
      ...(saleTerms.length ? { saleTerms } : {}),
      ...(input.shippingMode ? { shippingMode: input.shippingMode } : {}),
      expectedSku: product.sku,
    };

    return store.use(context, input.connectionId, async (meli) => {
      const [capabilities, category, sellerSearch] = await Promise.all([
        meli.inspectSellerCapabilities(),
        meli.inspectCategory(categoryId),
        meli.listSellerItems({ sellerSku: product.sku, titleContains: 'item de teste', limit: 20 }),
      ]);
      const localReadiness = evaluateMeliPublishReadiness(publishInput, capabilities, category);

      const basePlan = {
        checkedAt: new Date().toISOString(),
        mode: input.action === 'publish' ? 'PUBLISH' : input.action === 'validate-publish' ? 'VALIDATE_PUBLISH' : 'DRY_RUN_PUBLISH',
        custodyMode: 'hub_connection_credential_store_lease',
        canonicalSku: product.sku,
        canonicalAvailableStock: available,
        priceBrl: price,
        titleOrFamilyName: title,
        fieldSelected: localReadiness.fieldSelected,
        category: {
          id: category.categoryId,
          name: category.name,
          listingAllowed: category.listingAllowed,
          buyingModes: category.buyingModes,
          shippingModes: category.shippingModes,
          maxPicturesPerItem: category.maxPicturesPerItem,
          missingRequiredAttributes: localReadiness.missingRequiredAttributes,
          missingConditionalGtinOrReason: localReadiness.missingConditionalGtinOrReason,
        },
        localReadiness,
        pictureVerification,
        existingSellerItems: {
          totalActiveOrPausedFetched: sellerSearch.items.length,
          matchingCount: sellerSearch.matchingItems.length,
          selectedExistingItem: sellerSearch.selectedItem,
          matchingItems: sellerSearch.matchingItems.map(i => ({
            id: i.id,
            status: i.status,
            subStatus: i.subStatus,
            sellerSku: i.sellerSku,
            title: i.title,
            familyName: i.familyName,
            price: i.price,
            availableQuantity: i.availableQuantity,
            userProductId: i.userProductId,
            stockModel: i.stockModel,
          })),
        },
      };

      if (input.action === 'dry-run-publish') {
        return basePlan;
      }

      if (input.action === 'validate-publish') {
        const officialValidation = await meli.validateTestItem(publishInput);
        if (!officialValidation.canProceedToPublish) {
          throw new AdapterError(
            'MELI_HTTP_ERROR',
            'Validação oficial POST /items/validate recusou o payload; confira diagnostics.causes.',
            officialValidation.httpStatus,
            officialValidation.diagnostics ?? { httpStatus: officialValidation.httpStatus, causes: [] },
          );
        }
        return {
          ...basePlan,
          officialValidation,
          officialValidationWarnings: officialValidation.warnings,
        };
      }

      if (!input.confirmPublish) {
        throw new HubError(422, 'CONFIRMATION_REQUIRED', 'Passe --confirm-publish para publicar o anúncio de teste.');
      }
      if (sellerSearch.matchingItems.length > 0 && !input.allowDuplicateItem) {
        const existing = sellerSearch.selectedItem ?? sellerSearch.matchingItems[0]!;
        throw new HubError(
          409,
          'EXISTING_MELI_ITEM_FOUND',
          `Já existe anúncio de teste compatível (${existing.id}, status=${existing.status}, sku=${existing.sellerSku ?? 'n/a'}) para este vendedor; inspecione/vincule o existente antes de publicar outro.`,
        );
      }
      if (!category.listingAllowed || localReadiness.missingRequiredAttributes.length > 0 || localReadiness.missingConditionalGtinOrReason) {
        throw new HubError(422, 'CATEGORY_REQUIREMENTS_UNMET', 'Categoria bloqueada ou atributos obrigatórios/condicionais ausentes; revise dry-run-publish.');
      }
      if (localReadiness.missingPictures && !input.allowMissingPictures) {
        throw new HubError(422, 'PICTURE_REQUIRED_BY_CATEGORY', 'Categoria exige ao menos 1 imagem HTTPS >= 500x500 px; informe --use-app-test-picture ou --picture-url.');
      }

      let officialValidation = null;
      if (!input.skipValidate) {
        officialValidation = await meli.validateTestItem(publishInput);
        if (!officialValidation.canProceedToPublish) {
          throw new AdapterError(
            'MELI_HTTP_ERROR',
            'Validação oficial POST /items/validate recusou o payload antes da publicação.',
            officialValidation.httpStatus,
            officialValidation.diagnostics ?? { httpStatus: officialValidation.httpStatus, causes: [] },
          );
        }
      }

      const published = await meli.publishTestItem(publishInput);
      const inspected = await meli.inspectItem(published.id);
      return {
        ...basePlan,
        ...(officialValidation ? {
          officialValidation,
          officialValidationWarnings: officialValidation.warnings,
        } : {}),
        published,
        inspected,
        recommendedSyncEnabled: inspected.stockModel === 'unsupported_multi_origin' ? 'N' : 'Y',
      };
    });
  }

  if (input.action === 'pause') {
    if (!input.confirmPause) {
      throw new HubError(422, 'CONFIRMATION_REQUIRED', 'Passe --confirm-pause para pausar o anúncio de teste.');
    }
    if (!input.itemId?.trim()) throw new HubError(422, 'MELI_OP_MISSING_ARGUMENT', 'Argumento explícito obrigatório: --item-id.');
    return store.use(context, input.connectionId, async (meli) => ({
      pausedAt: new Date().toISOString(),
      result: await meli.pauseTestItem(input.itemId!),
    }));
  }

  throw new HubError(
    422,
    'MELI_OP_UNKNOWN_ACTION',
    'Ações: inspect-seller, predict-category, inspect-category, list-items, inspect-item, inspect-order, dry-run-publish, validate-publish, publish, bind-item, activate, pause.',
  );
}
