import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import type {
  CatalogSyncOperation,
  Connection,
  Destination,
  Product,
  ProductDestinationBinding,
  WorkspaceCatalogSettings,
} from '../src/api/contracts';

async function challengeHarness(page: Page) {
  await page.route('https://challenges.cloudflare.com/turnstile/v0/api.js*', route =>
    route.fulfill({
      contentType: 'application/javascript',
      body: `window.turnstile={render(el,options){window.presentationChallenge=options;setTimeout(()=>options.callback('presentation-only-token'),0);return 'ui-test';},remove(){}};`,
    }),
  );
}

const account = {
  user: { id: '019a7b61-3000-7000-8000-000000000001', name: 'Lojista TASK-021', email: 'lojista21@example.invalid' },
  workspace: { id: '019a7b61-3000-7000-8000-000000000002', name: 'Negócio 21' },
  csrfToken: 'presentation-only-csrf-21',
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
};

function createTask021Harness(page: Page) {
  const mlShopId = '019a7b61-3000-7000-8000-000000000011';
  const amzShopId = '019a7b61-3000-7000-8000-000000000012';
  const shpShopId = '019a7b61-3000-7000-8000-000000000013';
  const erpId = '019a7b61-3000-7000-8000-000000000021';
  const prodId = '019a7b61-3000-7000-8000-000000000101';

  const shops: Connection[] = [
    {
      id: mlShopId,
      name: 'Loja ML Oficial 21',
      platform: 'MERCADO_LIVRE',
      transportMode: 'OFFICIAL_TEST_USER',
      state: 'ACTIVE',
      status: 'CONNECTED',
      createdAt: '2026-11-19T00:00:00.000Z',
      checkedAt: '2026-11-19T00:05:00.000Z',
      checkStatus: 'AVAILABLE',
      latencyMs: 28,
    },
    {
      id: amzShopId,
      name: 'Amazon Sandbox 21',
      platform: 'AMAZON',
      transportMode: 'LOCAL_FIXTURE',
      state: 'ACTIVE',
      status: 'NOT_IMPLEMENTED',
      createdAt: '2026-11-19T00:01:00.000Z',
      checkedAt: null,
      checkStatus: null,
      latencyMs: null,
    },
    {
      id: shpShopId,
      name: 'Shopee Simulada 21',
      platform: 'SHOPEE',
      transportMode: 'LOCAL_FIXTURE',
      state: 'ACTIVE',
      status: 'NOT_IMPLEMENTED',
      createdAt: '2026-11-19T00:02:00.000Z',
      checkedAt: null,
      checkStatus: null,
      latencyMs: null,
    },
  ];
  const erps: Destination[] = [
    {
      id: erpId,
      name: 'MOCK-ERP-PW21',
      state: 'ACTIVE',
      contract: 'MOCK_ERP_V1',
      providerKind: 'MANAGED_MOCK_TEMPLATE',
      inMemorySimulator: true,
    },
  ];

  const product: Product = {
    id: prodId,
    sku: 'SKU-PUB-PW-21',
    title: 'Fone Studio ANC 21',
    status: 'ACTIVE',
    description: 'Fone com cancelamento de ruído.',
    imageUrl: 'https://cdn.example.com/fone-21.png',
    variantGroup: null,
    variantLabel: null,
    basePriceCents: 24990,
    currentStock: 8,
    reservedStock: 1,
    safetyStock: 1,
    availableStock: 6,
    revision: 1,
    archivedAt: null,
    provenance: { source: 'HUB_MANUAL', sourceId: null, externalRef: null, recordedAt: '2026-11-19T00:00:00.000Z' },
    mappingsCount: 0,
    activeSyncMappingsCount: 0,
    updatedAt: '2026-11-19T00:00:00.000Z',
  };

  const settings: WorkspaceCatalogSettings = {
    primarySource: null,
    primarySelectionPending: false,
    primaryPendingReason: null,
    stockAuthority: 'HUB',
    revision: 1,
    updatedAt: '2026-11-19T00:00:00.000Z',
    authorityChangeBlocked: false,
    authorityBlockReasons: [],
    activeErpAvailable: true,
    recentAudit: [],
  };

  const destinations: ProductDestinationBinding[] = [
    {
      destinationKind: 'CONNECTION',
      destinationId: mlShopId,
      destinationName: 'Loja ML Oficial 21',
      platform: 'MERCADO_LIVRE',
      transportMode: 'OFFICIAL_TEST_USER',
      providerKind: null,
      destinationState: 'ACTIVE',
      capabilities: {
        canLinkExisting: true,
        canPublishNew: true,
        canUpdateFields: true,
        canSyncStock: true,
        supportedFields: ['title', 'basePriceCents', 'description', 'imageUrl', 'status', 'stock'],
        requiresChannelData: ['categoryId', 'listingTypeId', 'condition', 'attributes'],
        unsupportedCode: null,
        unsupportedReason: null,
        modeLabel: 'OFFICIAL_TEST_USER',
      },
      linked: false,
      mappingId: null,
      externalItemId: null,
      externalVariantId: '',
      externalStatus: null,
      autoSyncCatalog: false,
      autoSyncStock: false,
      consentRecordedAt: null,
      overrides: {},
      channelMetadata: {},
      lastPublishedProductRevision: null,
      lastKnownRemoteRevision: null,
      lastOperationId: null,
      lastOperationStatus: null,
      lastSafeAction: 'NONE',
      lastSyncedAt: null,
      lastErrorCode: null,
      lastErrorMessage: null,
      outOfDate: false,
    },
    {
      destinationKind: 'CONNECTION',
      destinationId: amzShopId,
      destinationName: 'Amazon Sandbox 21',
      platform: 'AMAZON',
      transportMode: 'LOCAL_FIXTURE',
      providerKind: null,
      destinationState: 'ACTIVE',
      capabilities: {
        canLinkExisting: false,
        canPublishNew: false,
        canUpdateFields: false,
        canSyncStock: false,
        supportedFields: [],
        requiresChannelData: [],
        unsupportedCode: 'CHANNEL_PUBLISH_NOT_SUPPORTED',
        unsupportedReason: 'Amazon sandbox não suporta publicação ou sincronização remota nesta entrega (planejada na TASK-011).',
        modeLabel: 'SANDBOX_NOT_IMPLEMENTED',
      },
      linked: false,
      mappingId: null,
      externalItemId: null,
      externalVariantId: '',
      externalStatus: null,
      autoSyncCatalog: false,
      autoSyncStock: false,
      consentRecordedAt: null,
      overrides: {},
      channelMetadata: {},
      lastPublishedProductRevision: null,
      lastKnownRemoteRevision: null,
      lastOperationId: null,
      lastOperationStatus: 'UNSUPPORTED',
      lastSafeAction: 'NONE',
      lastSyncedAt: null,
      lastErrorCode: 'CHANNEL_PUBLISH_NOT_SUPPORTED',
      lastErrorMessage: 'Amazon sandbox não suporta publicação ou sincronização remota nesta entrega (planejada na TASK-011).',
      outOfDate: false,
    },
    {
      destinationKind: 'CONNECTION',
      destinationId: shpShopId,
      destinationName: 'Shopee Simulada 21',
      platform: 'SHOPEE',
      transportMode: 'LOCAL_FIXTURE',
      providerKind: null,
      destinationState: 'ACTIVE',
      capabilities: {
        canLinkExisting: false,
        canPublishNew: false,
        canUpdateFields: false,
        canSyncStock: false,
        supportedFields: [],
        requiresChannelData: [],
        unsupportedCode: 'CHANNEL_PUBLISH_NOT_SUPPORTED',
        unsupportedReason: 'Shopee simulada não suporta publicação ou sincronização remota nesta entrega (planejada na TASK-012).',
        modeLabel: 'SIMULATION_NOT_IMPLEMENTED',
      },
      linked: false,
      mappingId: null,
      externalItemId: null,
      externalVariantId: '',
      externalStatus: null,
      autoSyncCatalog: false,
      autoSyncStock: false,
      consentRecordedAt: null,
      overrides: {},
      channelMetadata: {},
      lastPublishedProductRevision: null,
      lastKnownRemoteRevision: null,
      lastOperationId: null,
      lastOperationStatus: 'UNSUPPORTED',
      lastSafeAction: 'NONE',
      lastSyncedAt: null,
      lastErrorCode: 'CHANNEL_PUBLISH_NOT_SUPPORTED',
      lastErrorMessage: 'Shopee simulada não suporta publicação ou sincronização remota nesta entrega (planejada na TASK-012).',
      outOfDate: false,
    },
    {
      destinationKind: 'ERP',
      destinationId: erpId,
      destinationName: 'MOCK-ERP-PW21',
      platform: 'MOCK_ERP',
      transportMode: 'MANAGED_MOCK_TEMPLATE',
      providerKind: 'MANAGED_MOCK_TEMPLATE',
      destinationState: 'ACTIVE',
      capabilities: {
        canLinkExisting: true,
        canPublishNew: true,
        canUpdateFields: true,
        canSyncStock: false,
        supportedFields: ['title', 'basePriceCents', 'description', 'imageUrl', 'status'],
        requiresChannelData: [],
        unsupportedCode: null,
        unsupportedReason: null,
        modeLabel: 'MANAGED_MOCK_TEMPLATE',
      },
      linked: false,
      mappingId: null,
      externalItemId: null,
      externalVariantId: '',
      externalStatus: null,
      autoSyncCatalog: false,
      autoSyncStock: false,
      consentRecordedAt: null,
      overrides: {},
      channelMetadata: {},
      lastPublishedProductRevision: null,
      lastKnownRemoteRevision: null,
      lastOperationId: null,
      lastOperationStatus: null,
      lastSafeAction: 'NONE',
      lastSyncedAt: null,
      lastErrorCode: null,
      lastErrorMessage: null,
      outOfDate: false,
    },
  ];

  const operations: CatalogSyncOperation[] = [];
  let reconcileCalled = 0;

  const install = async () => {
    await challengeHarness(page);
    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      const method = route.request().method();

      if (path === '/api/auth/session') return route.fulfill({ json: account });
      if (path === '/api/v1/connections' && method === 'GET') return route.fulfill({ json: { data: shops } });
      if (path === '/api/v1/erp-destinations' && method === 'GET') return route.fulfill({ json: { data: erps } });
      if (path === '/api/v1/workspace/catalog-settings' && method === 'GET') return route.fulfill({ json: settings });
      if (path === '/api/v1/inventory' && method === 'GET') return route.fulfill({ json: { data: [product], limit: 10, offset: 0 } });
      if (path === `/api/v1/inventory/by-sku/${product.sku}` && method === 'GET') return route.fulfill({ json: product });
      if (path === `/api/v1/inventory/${product.sku}/ledger` && method === 'GET') return route.fulfill({ json: { data: [], limit: 10, offset: 0 } });
      if (path === '/api/v1/dashboard/mappings' && method === 'GET') return route.fulfill({ json: { data: [], limit: 10, offset: 0 } });

      if (path === `/api/v1/catalog-sync/products/${prodId}/destinations` && method === 'GET') {
        return route.fulfill({
          json: {
            product: {
              id: product.id,
              sku: product.sku,
              title: product.title,
              status: product.status,
              basePriceCents: product.basePriceCents,
              availableStock: product.availableStock,
              revision: product.revision,
            },
            destinations,
            recentOperations: operations,
          },
        });
      }

      if (path === `/api/v1/catalog-sync/connections/${mlShopId}/seller-capabilities` && method === 'GET') {
        return route.fulfill({
          json: {
            connectionId: mlShopId,
            transportMode: 'OFFICIAL_TEST_USER',
            recommendedTitleField: 'family_name',
            requiresSafeTestTitle: true,
            seller: { id: '333444555', siteId: 'MLB', isTestUser: true, userProductSeller: true, scalableStock: false, capabilityTags: ['test_user', 'user_product_seller'] },
          },
        });
      }

      if (path === `/api/v1/catalog-sync/connections/${mlShopId}/categories/predict` && method === 'GET') {
        return route.fulfill({
          json: {
            connectionId: mlShopId,
            transportMode: 'OFFICIAL_TEST_USER',
            predictions: [
              { categoryId: 'MLB9198', categoryName: 'Fones e Acessórios de Áudio', domainId: 'MLB-HEADPHONES', domainName: 'Fones' },
            ],
          },
        });
      }

      if (path === `/api/v1/catalog-sync/connections/${mlShopId}/categories/MLB9198` && method === 'GET') {
        return route.fulfill({
          json: {
            connectionId: mlShopId,
            transportMode: 'OFFICIAL_TEST_USER',
            category: {
              categoryId: 'MLB9198',
              name: 'Fones e Acessórios de Áudio',
              listingAllowed: true,
              buyingModes: ['buy_it_now'],
              shippingModes: ['me2'],
              minimumPrice: 10,
              maximumPrice: 100000,
              requiredAttributes: [
                { id: 'BRAND', name: 'Marca', valueType: 'string', allowedValues: ['Omnihub', 'Studio'] },
                { id: 'MODEL', name: 'Modelo', valueType: 'string', allowedValues: [] },
              ],
              conditionalRequiredAttributes: [],
              maxPicturesPerItem: 12,
              maxTitleLength: 60,
              itemConditions: ['new', 'used'],
              catalogDomain: 'MLB-HEADPHONES',
            },
          },
        });
      }

      if (path === `/api/v1/catalog-sync/products/${prodId}/publish` && method === 'POST') {
        const body = route.request().postDataJSON() as {
          idempotencyKey: string;
          consentConfirmed: boolean;
          targets: Array<{
            destinationKind: 'CONNECTION' | 'ERP';
            destinationId: string;
            action: 'PUBLISH_NEW' | 'LINK_EXISTING' | 'UPDATE_CATALOG' | 'SYNC_STOCK';
            autoSyncCatalog?: boolean;
            autoSyncStock?: boolean;
            overrides?: { title?: string | null; priceCents?: number | null };
          }>;
        };
        const createdOps: CatalogSyncOperation[] = [];
        for (const t of body.targets) {
          const dest = destinations.find(d => d.destinationKind === t.destinationKind && d.destinationId === t.destinationId)!;
          const opId = `019a7b61-3000-7000-8000-${String(operations.length + 1).padStart(12, '0')}`;
          const isUncertainTrigger = t.destinationKind === 'CONNECTION' && t.overrides?.title?.includes('SIMULAR_TIMEOUT');

          if (isUncertainTrigger) {
            dest.lastOperationId = opId;
            dest.lastOperationStatus = 'UNCERTAIN';
            dest.lastSafeAction = 'RECONCILE';
            dest.lastErrorCode = 'PUBLISH_RESULT_UNCERTAIN';
            dest.lastErrorMessage = 'Timeout durante publicação; verifique na origem antes de repetir.';
            const op: CatalogSyncOperation = {
              id: opId, idempotencyKey: `${body.idempotencyKey}:${t.destinationId}`, productId: prodId,
              destinationKind: t.destinationKind, destinationId: t.destinationId, destinationName: dest.destinationName,
              operationType: t.action, productRevision: product.revision, status: 'UNCERTAIN', safeAction: 'RECONCILE',
              externalItemId: null, externalVariantId: '', correlationId: 'oh-unc-1', attempts: 1,
              errorCode: 'PUBLISH_RESULT_UNCERTAIN', errorMessage: dest.lastErrorMessage, resultSnapshot: null,
              createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
            };
            operations.unshift(op);
            createdOps.push(op);
          } else {
            const extId = t.destinationKind === 'ERP' ? `ERP-${product.sku}` : 'MLB88990011';
            dest.linked = true;
            dest.externalItemId = extId;
            dest.externalStatus = 'ACTIVE';
            dest.autoSyncCatalog = Boolean(t.autoSyncCatalog);
            dest.autoSyncStock = t.destinationKind === 'CONNECTION' ? Boolean(t.autoSyncStock) : false;
            dest.overrides = t.overrides ?? {};
            dest.lastPublishedProductRevision = product.revision;
            dest.lastOperationId = opId;
            dest.lastOperationStatus = 'APPLIED';
            dest.lastSafeAction = 'NONE';
            dest.lastSyncedAt = new Date().toISOString();
            dest.lastErrorCode = null;
            dest.lastErrorMessage = null;
            const op: CatalogSyncOperation = {
              id: opId, idempotencyKey: `${body.idempotencyKey}:${t.destinationId}`, productId: prodId,
              destinationKind: t.destinationKind, destinationId: t.destinationId, destinationName: dest.destinationName,
              operationType: t.action, productRevision: product.revision, status: 'APPLIED', safeAction: 'NONE',
              externalItemId: extId, externalVariantId: '', correlationId: 'oh-ok-1', attempts: 1,
              errorCode: null, errorMessage: null, resultSnapshot: { externalItemId: extId },
              createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
            };
            operations.unshift(op);
            createdOps.push(op);
          }
        }
        return route.fulfill({
          json: {
            productId: prodId,
            productRevision: product.revision,
            summary: {
              applied: createdOps.filter(o => o.status === 'APPLIED').length,
              pending: 0, requiresData: 0, unsupported: 0, conflict: 0,
              uncertain: createdOps.filter(o => o.status === 'UNCERTAIN').length,
              failed: 0,
            },
            operations: createdOps,
          },
        });
      }

      if (path.startsWith('/api/v1/catalog-sync/operations/') && path.endsWith('/reconcile') && method === 'POST') {
        reconcileCalled += 1;
        const mlDest = destinations.find(d => d.destinationId === mlShopId)!;
        mlDest.linked = true;
        mlDest.externalItemId = 'MLB88990011';
        mlDest.externalStatus = 'ACTIVE';
        mlDest.lastOperationStatus = 'APPLIED';
        mlDest.lastSafeAction = 'NONE';
        mlDest.lastPublishedProductRevision = product.revision;
        mlDest.lastErrorCode = null;
        mlDest.lastErrorMessage = null;
        return route.fulfill({
          json: {
            id: '019a7b61-3000-7000-8000-000000000999',
            idempotencyKey: 'rec-1',
            productId: prodId,
            destinationKind: 'CONNECTION',
            destinationId: mlShopId,
            destinationName: mlDest.destinationName,
            operationType: 'RECONCILE_UNCERTAIN',
            productRevision: product.revision,
            status: 'APPLIED',
            safeAction: 'NONE',
            externalItemId: 'MLB88990011',
            externalVariantId: '',
            correlationId: 'oh-rec-1',
            attempts: 1,
            errorCode: null,
            errorMessage: null,
            resultSnapshot: { reconciledExisting: true },
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            finishedAt: new Date().toISOString(),
          },
        });
      }

      return route.fulfill({ json: { data: [] } });
    });
  };

  return { install, getReconcileCalled: () => reconcileCalled };
}

test.describe('TASK-021 — Publicação e sincronização por destino na interface', () => {
  test('Publicar em destinos, capacidades Amazon/Shopee, categoria/atributos dinâmicos, reconciliação UNCERTAIN e acessibilidade claro/escuro', async ({ page }) => {
    const harness = createTask021Harness(page);
    await harness.install();

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/inventory?sku=SKU-PUB-PW-21');

    // 1) Seção Destinos e sincronização exibe capacidades reais para ML, Mock ERP, Amazon e Shopee
    await expect(page.getByRole('heading', { name: 'Destinos e sincronização' })).toBeVisible();
    await expect(page.getByText('Loja ML Oficial 21')).toBeVisible();
    await expect(page.getByText('MOCK-ERP-PW21')).toBeVisible();
    await expect(page.getByText('Amazon sandbox (TASK-011)')).toBeVisible();
    await expect(page.getByText('Shopee simulada (TASK-012)')).toBeVisible();

    // 2) Abre "Publicar em…", valida checkboxes desabilitados de Amazon/Shopee, busca categoria e preenche atributos obrigatórios
    await page.getByRole('button', { name: 'Publicar em…' }).first().click();
    const dialog = page.getByRole('dialog', { name: /Publicar em destinos/i });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('checkbox', { name: 'Selecionar destino Amazon Sandbox 21' })).toBeDisabled();
    await expect(dialog.getByRole('checkbox', { name: 'Selecionar destino Shopee Simulada 21' })).toBeDisabled();

    // Sugerir categoria -> selecionar MLB9198 -> atributos obrigatórios dinâmicos aparecem
    await dialog.getByRole('button', { name: 'Sugerir categoria' }).click();
    await dialog.getByRole('button', { name: /MLB9198/ }).click();
    await expect(dialog.getByLabel(/Marca \(BRAND\)/)).toBeVisible();
    await expect(dialog.getByLabel(/Modelo \(MODEL\)/)).toBeVisible();

    await dialog.getByLabel(/Marca \(BRAND\)/).fill('Omnihub');
    await dialog.getByLabel(/Modelo \(MODEL\)/).fill('ANC-21');
    await dialog.getByLabel(/Título específico neste canal/).first().fill('Item de Teste - Não Ofertar SIMULAR_TIMEOUT');

    // Sem consentimento botão fica desabilitado
    await expect(dialog.getByRole('button', { name: /Confirmar envio/ })).toBeDisabled();
    await dialog.getByLabel(/Confirmo a publicação\/sincronização nos destinos selecionados/).check();
    await expect(dialog.getByRole('button', { name: /Confirmar envio/ })).toBeEnabled();
    await dialog.getByRole('button', { name: /Confirmar envio/ }).click();

    // 3) Mock ERP foi aplicado (ERP-SKU-PUB-PW-21) e ML ficou UNCERTAIN com ação segura "Verificar na origem"
    const destGrid = page.locator('.destinations-grid');
    await expect(destGrid.getByText('ERP-SKU-PUB-PW-21')).toBeVisible();
    await expect(destGrid.getByText('Resultado incerto')).toBeVisible();
    await expect(destGrid.getByRole('button', { name: 'Verificar na origem' })).toBeVisible();

    // Reconciliação explícita vincula MLB88990011 sem repetir POST
    await destGrid.getByRole('button', { name: 'Verificar na origem' }).click();
    const recDialog = page.getByRole('dialog', { name: /Verificar na origem/i });
    await expect(recDialog).toBeVisible();
    await recDialog.getByRole('button', { name: 'Verificar agora' }).click();
    await expect(destGrid.getByText('MLB88990011')).toBeVisible();
    expect(harness.getReconcileCalled()).toBe(1);

    // 4) Acessibilidade axe-core (claro e escuro, aguardando transições/fontes) e zero overflow horizontal (320, 768, 1440)
    const settleTheme = async () => {
      await page.evaluate(async () => {
        await document.fonts.ready;
        await Promise.all(
          document.getAnimations()
            .filter(animation => animation instanceof CSSTransition)
            .map(animation => animation.finished.catch(() => undefined)),
        );
      });
    };

    await page.getByRole('radio', { name: 'Claro', exact: true }).check();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await settleTheme();
    const axeLight = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
    expect(axeLight.violations).toEqual([]);

    await page.getByRole('radio', { name: 'Escuro', exact: true }).check();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await settleTheme();
    const axeDark = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
    expect(axeDark.violations).toEqual([]);

    for (const width of [320, 768, 1440]) {
      await page.setViewportSize({ width, height: 860 });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow).toBeLessThanOrEqual(1);
    }
  });
});
