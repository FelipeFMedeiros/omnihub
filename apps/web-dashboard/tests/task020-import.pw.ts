import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import type {
  CatalogImportJob,
  CatalogImportSource,
  Connection,
  Destination,
  ErpDestinationStatus,
  EvaluatedCatalogItem,
  MockErpCatalogEntry,
  Product,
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
  user: { id: '019a7b61-2000-7000-8000-000000000001', name: 'Lojista TASK-020', email: 'lojista20@example.invalid' },
  workspace: { id: '019a7b61-2000-7000-8000-000000000002', name: 'Negócio 20' },
  csrfToken: 'presentation-only-csrf-20',
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
};

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

function createTask020Harness(page: Page) {
  const mlShopId = '019a7b61-2000-7000-8000-000000000011';
  const amzShopId = '019a7b61-2000-7000-8000-000000000012';
  const erpId = '019a7b61-2000-7000-8000-000000000021';

  const shops: Connection[] = [
    {
      id: mlShopId,
      name: 'Loja ML Principal 20',
      platform: 'MERCADO_LIVRE',
      transportMode: 'OFFICIAL_TEST_USER',
      state: 'ACTIVE',
      status: 'CONNECTED',
      createdAt: '2026-11-19T00:00:00.000Z',
      checkedAt: '2026-11-19T00:05:00.000Z',
      checkStatus: 'AVAILABLE',
      latencyMs: 32,
    },
    {
      id: amzShopId,
      name: 'Amazon FBA',
      platform: 'AMAZON',
      transportMode: 'LOCAL_FIXTURE',
      state: 'ACTIVE',
      status: 'NOT_IMPLEMENTED',
      createdAt: '2026-11-19T00:01:00.000Z',
      checkedAt: null,
      checkStatus: null,
      latencyMs: null,
    },
  ];
  const erps: Destination[] = [];
  const erpCatalog: MockErpCatalogEntry[] = [];
  let erpNeedsReconcile = true;
  const products: Mutable<Product>[] = [];
  const jobs: CatalogImportJob[] = [];

  const settings: WorkspaceCatalogSettings = {
    primarySource: { kind: 'CONNECTION', id: mlShopId, name: 'Loja ML Principal 20', state: 'ACTIVE', platform: 'MERCADO_LIVRE', transportMode: 'OFFICIAL_TEST_USER' },
    primarySelectionPending: false,
    primaryPendingReason: null,
    stockAuthority: 'HUB',
    revision: 1,
    updatedAt: '2026-11-19T00:00:00.000Z',
    authorityChangeBlocked: false,
    authorityBlockReasons: [],
    activeErpAvailable: false,
    recentAudit: [],
  };

  const remoteMlItems: EvaluatedCatalogItem[] = [
    {
      item: {
        externalItemId: 'MLB9001',
        externalVariantId: '',
        externalSku: 'SKU-ML-PW-01',
        title: 'Fone Bluetooth ANC',
        description: null,
        imageUrl: null,
        variantGroup: null,
        variantLabel: null,
        priceCents: 24990,
        currency: 'BRL',
        externalStatus: 'ACTIVE',
        declaredStock: 8,
        stockSemantics: 'DECLARED_AVAILABLE',
        remoteRevision: 'rev-ml-9001-aaaa',
        missingFields: [],
        warnings: ['STOCK_IS_REFERENCE_ONLY'],
      },
      effectiveSku: 'SKU-ML-PW-01',
      plan: 'CREATE',
      conflictCode: null,
      conflictMessage: null,
      matchedProduct: null,
      existingMappingId: null,
      proposedInitialStock: 0,
      warnings: ['STOCK_IS_REFERENCE_ONLY'],
    },
    {
      item: {
        externalItemId: 'MLB9002',
        externalVariantId: '',
        externalSku: null,
        title: 'Suporte Notebook Alumínio',
        description: null,
        imageUrl: null,
        variantGroup: null,
        variantLabel: null,
        priceCents: 11900,
        currency: 'BRL',
        externalStatus: 'PAUSED',
        declaredStock: 4,
        stockSemantics: 'DECLARED_AVAILABLE',
        remoteRevision: 'rev-ml-9002-bbbb',
        missingFields: ['SKU'],
        warnings: ['STOCK_IS_REFERENCE_ONLY'],
      },
      effectiveSku: null,
      plan: 'CONFLICT',
      conflictCode: 'MISSING_SKU',
      conflictMessage: 'Item externo sem SKU válido. Informe um SKU canônico explícito para importar; o Hub nunca funde itens apenas pelo título.',
      matchedProduct: null,
      existingMappingId: null,
      proposedInitialStock: 0,
      warnings: ['STOCK_IS_REFERENCE_ONLY'],
    },
    {
      item: {
        externalItemId: 'MLB9003',
        externalVariantId: '',
        externalSku: 'SKU-JA-NO-HUB',
        title: 'Mousepad Já Importado',
        description: null,
        imageUrl: null,
        variantGroup: null,
        variantLabel: null,
        priceCents: 7990,
        currency: 'BRL',
        externalStatus: 'ACTIVE',
        declaredStock: 6,
        stockSemantics: 'DECLARED_AVAILABLE',
        remoteRevision: 'rev-ml-9003-cccc',
        missingFields: [],
        warnings: ['STOCK_IS_REFERENCE_ONLY'],
      },
      effectiveSku: 'SKU-JA-NO-HUB',
      plan: 'SKIP_IDENTICAL',
      conflictCode: null,
      conflictMessage: null,
      matchedProduct: {
        id: '019a7b61-2000-7000-8000-000000009003',
        sku: 'SKU-JA-NO-HUB',
        title: 'Mousepad Já Importado',
        status: 'ACTIVE',
        basePriceCents: 7990,
        currentStock: 6,
        reservedStock: 0,
        revision: 1,
      },
      existingMappingId: '019a7b61-2000-7000-8000-000000009099',
      proposedInitialStock: 0,
      warnings: ['STOCK_IS_REFERENCE_ONLY'],
    },
  ];

  const install = async () => {
    await challengeHarness(page);
    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      const method = route.request().method();

      if (path === '/api/auth/session') return route.fulfill({ json: account });
      if (path === '/api/v1/connections' && method === 'GET') return route.fulfill({ json: { data: shops } });
      if (path === '/api/v1/connections/' + mlShopId + '/oauth') return route.fulfill({ json: { attempt: null } });
      if (path === '/api/v1/erp-destinations' && method === 'GET') return route.fulfill({ json: { data: erps } });
      if (path === '/api/v1/workspace/catalog-settings' && method === 'GET') return route.fulfill({ json: settings });
      if (path === '/api/v1/inventory' && method === 'GET') return route.fulfill({ json: { data: products, limit: 10, offset: 0 } });
      if (path === '/api/v1/dashboard/mappings' && method === 'GET') return route.fulfill({ json: { data: [], limit: 10, offset: 0 } });

      if (path === '/api/v1/erp-destinations/provision-mock' && method === 'POST') {
        if (erps.length === 0) {
          erps.push({ id: erpId, name: 'MOCK-ERP-PW20', state: 'ACTIVE', contract: 'MOCK_ERP_V1', providerKind: 'MANAGED_MOCK_TEMPLATE', inMemorySimulator: true });
          settings.activeErpAvailable = true;
        }
        return route.fulfill({
          status: 201,
          json: {
            created: true,
            destination: erps[0],
            inMemoryLimitNotice: 'O Mock ERP mantém catálogo, estoque físico e recibos apenas em memória.',
            destinations: erps,
          },
        });
      }

      if (path === `/api/v1/erp-destinations/${erpId}/status` && method === 'GET') {
        const status: ErpDestinationStatus = {
          destinationId: erpId,
          name: 'MOCK-ERP-PW20',
          state: 'ACTIVE',
          providerKind: 'MANAGED_MOCK_TEMPLATE',
          contract: 'MOCK_ERP_V1',
          reachable: true,
          inMemorySimulator: true,
          inMemoryLimitNotice: 'O Mock ERP mantém catálogo, estoque físico e recibos apenas em memória.',
          instanceStartedAt: '2026-11-19T01:00:00.000Z',
          catalogCount: erpCatalog.length,
          warehouseSkuCount: erpNeedsReconcile ? 0 : erpCatalog.length,
          receiptsCount: 0,
          coherent: !erpNeedsReconcile,
          quiescent: true,
          missingErpReceiptsCount: 0,
          unexpectedErpReceiptsCount: 0,
          unexpectedWarehouseSkusCount: 0,
          mismatchedSkusCount: erpNeedsReconcile ? 1 : 0,
          needsReconciliation: erpNeedsReconcile,
        };
        return route.fulfill({ json: status });
      }

      if (path === `/api/v1/erp-destinations/${erpId}/reconcile` && method === 'POST') {
        erpNeedsReconcile = false;
        return route.fulfill({
          json: {
            reconciled: true,
            warehouseSkusSynced: erpCatalog.length,
            receiptsRestored: 0,
            adjustmentsRestored: 0,
            status: {
              destinationId: erpId,
              name: 'MOCK-ERP-PW20',
              state: 'ACTIVE',
              providerKind: 'MANAGED_MOCK_TEMPLATE',
              contract: 'MOCK_ERP_V1',
              reachable: true,
              inMemorySimulator: true,
              inMemoryLimitNotice: 'O Mock ERP mantém catálogo, estoque físico e recibos apenas em memória.',
              instanceStartedAt: '2026-11-19T01:00:00.000Z',
              catalogCount: erpCatalog.length,
              warehouseSkuCount: erpCatalog.length,
              receiptsCount: 0,
              coherent: true,
              quiescent: true,
              missingErpReceiptsCount: 0,
              unexpectedErpReceiptsCount: 0,
              unexpectedWarehouseSkusCount: 0,
              mismatchedSkusCount: 0,
              needsReconciliation: false,
            },
          },
        });
      }

      if (path === `/api/v1/erp-destinations/${erpId}/catalog` && method === 'GET') {
        return route.fulfill({
          json: {
            data: erpCatalog,
            paging: { total: erpCatalog.length, limit: 50, offset: 0, hasMore: false },
            instanceStartedAt: '2026-11-19T01:00:00.000Z',
          },
        });
      }

      if (path === `/api/v1/erp-destinations/${erpId}/catalog` && method === 'POST') {
        const body = route.request().postDataJSON() as { sku: string; title: string; basePriceCents: number; warehouseStock?: number };
        const entry: MockErpCatalogEntry = {
          id: `ERP-${body.sku}`,
          sku: body.sku,
          title: body.title,
          description: null,
          imageUrl: null,
          basePriceCents: body.basePriceCents,
          status: 'ACTIVE',
          variantGroup: null,
          variantLabel: null,
          revision: 1,
          updatedAt: new Date().toISOString(),
          warehouseStock: body.warehouseStock ?? 0,
        };
        erpCatalog.push(entry);
        return route.fulfill({ status: 201, json: { created: true, item: entry } });
      }

      if (path === '/api/v1/catalog-import/sources' && method === 'GET') {
        const sources: CatalogImportSource[] = [
          {
            kind: 'CONNECTION',
            id: mlShopId,
            name: 'Loja ML Principal 20',
            platform: 'MERCADO_LIVRE',
            transportMode: 'OFFICIAL_TEST_USER',
            state: 'ACTIVE',
            supported: true,
            unsupportedCode: null,
            unsupportedReason: null,
            isPrimaryReference: true,
            stockSemantics: 'DECLARED_AVAILABLE',
            stockSemanticsNotice: 'O saldo informado pelo Mercado Livre é apenas referência declarada do anúncio.',
          },
          {
            kind: 'CONNECTION',
            id: amzShopId,
            name: 'Amazon FBA',
            platform: 'AMAZON',
            transportMode: 'LOCAL_FIXTURE',
            state: 'ACTIVE',
            supported: false,
            unsupportedCode: 'CATALOG_IMPORT_NOT_SUPPORTED',
            unsupportedReason: 'Importação de catálogo ainda não implementada para este canal; o contrato canônico já está preparado.',
            isPrimaryReference: false,
            stockSemantics: 'UNKNOWN',
            stockSemanticsNotice: 'Canal sem conector nesta entrega.',
          },
        ];
        return route.fulfill({ json: { primaryReference: { kind: 'CONNECTION', id: mlShopId }, sources } });
      }

      if (path === `/api/v1/catalog-import/sources/CONNECTION/${mlShopId}/items` && method === 'GET') {
        const applyStock = url.searchParams.get('applyInitialStock') === 'true';
        const items = remoteMlItems.map(entry => ({
          ...entry,
          proposedInitialStock: entry.plan === 'CREATE' && applyStock ? entry.item.declaredStock : 0,
        }));
        return route.fulfill({
          json: {
            source: { kind: 'CONNECTION', id: mlShopId, name: 'Loja ML Principal 20', stockSemantics: 'DECLARED_AVAILABLE' },
            items,
            paging: { total: items.length, limit: 10, offset: 0, nextCursor: null, hasMore: false },
            summary: { totalOnPage: 2, createCount: 1, linkCount: 0, updateCount: 0, skipCount: 0, conflictCount: 1 },
            warnings: [],
          },
        });
      }

      if (path === '/api/v1/catalog-import/jobs' && method === 'GET') {
        return route.fulfill({ json: { data: jobs } });
      }

      if (path === '/api/v1/catalog-import/jobs' && method === 'POST') {
        const body = route.request().postDataJSON() as {
          idempotencyKey: string;
          mode: 'SELECTED' | 'ALL';
          applyInitialStock?: boolean;
          selectedItems?: Array<{ externalItemId: string; skuOverride?: string }>;
        };
        if (body.mode === 'ALL') {
          const failedJob: CatalogImportJob = {
            id: '019a7b61-2000-7000-8000-000000000099',
            idempotencyKey: body.idempotencyKey,
            sourceKind: 'CONNECTION',
            sourceId: mlShopId,
            sourceName: 'Loja ML Principal 20',
            mode: 'ALL',
            status: 'FAILED',
            applyInitialStock: Boolean(body.applyInitialStock),
            nextCursor: null,
            currentOffset: 1,
            pagesProcessed: 1,
            totalDiscovered: 2,
            eligibleCount: 1,
            processedCount: 1,
            createdCount: 1,
            linkedCount: 0,
            updatedCount: 0,
            skippedCount: 0,
            conflictCount: 0,
            failedCount: 0,
            resumable: true,
            errorCode: 'UPSTREAM_RATE_LIMITED',
            errorMessage: 'Limite de requisições da origem externa atingido (429). Aguarde e retome a importação.',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            finishedAt: new Date().toISOString(),
            items: [],
          };
          jobs.unshift(failedJob);
          return route.fulfill({ json: failedJob });
        }

        const created: Mutable<Product>[] = [];
        for (const sel of body.selectedItems ?? []) {
          const match = remoteMlItems.find(r => r.item.externalItemId === sel.externalItemId);
          if (!match) continue;
          const finalSku = sel.skuOverride || match.item.externalSku;
          if (!finalSku) continue;
          const stock = body.applyInitialStock ? match.item.declaredStock : 0;
          const prod: Mutable<Product> = {
            id: `019a7b61-2000-7000-8000-00000000100${products.length + 1}`,
            sku: finalSku,
            title: match.item.title,
            status: match.item.externalStatus === 'ACTIVE' ? 'ACTIVE' : 'DRAFT',
            description: null,
            imageUrl: null,
            variantGroup: null,
            variantLabel: null,
            basePriceCents: match.item.priceCents,
            currentStock: stock,
            reservedStock: 0,
            safetyStock: 0,
            availableStock: stock,
            revision: 1,
            archivedAt: null,
            provenance: { source: 'CONNECTION', sourceId: mlShopId, externalRef: match.item.externalItemId, recordedAt: new Date().toISOString() },
            updatedAt: new Date().toISOString(),
            mappingsCount: 1,
            activeSyncMappingsCount: 0,
          };
          products.push(prod);
          created.push(prod);
        }

        const job: CatalogImportJob = {
          id: `019a7b61-2000-7000-8000-00000000005${jobs.length + 1}`,
          idempotencyKey: body.idempotencyKey,
          sourceKind: 'CONNECTION',
          sourceId: mlShopId,
          sourceName: 'Loja ML Principal 20',
          mode: 'SELECTED',
          status: 'COMPLETED',
          applyInitialStock: Boolean(body.applyInitialStock),
          nextCursor: null,
          currentOffset: 0,
          pagesProcessed: 1,
          totalDiscovered: created.length,
          eligibleCount: created.length,
          processedCount: created.length,
          createdCount: created.length,
          linkedCount: 0,
          updatedCount: 0,
          skippedCount: 0,
          conflictCount: 0,
          failedCount: 0,
          resumable: false,
          errorCode: null,
          errorMessage: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          items: [],
        };
        jobs.unshift(job);
        return route.fulfill({ json: job });
      }

      if (path.endsWith('/resume') && method === 'POST') {
        const target = jobs.find(j => j.resumable);
        if (target) {
          target.status = 'COMPLETED';
          target.resumable = false;
          target.errorCode = null;
          target.errorMessage = null;
          target.pagesProcessed = 2;
          target.createdCount = 2;
          return route.fulfill({ json: target });
        }
      }

      if (path.startsWith('/api/v1/catalog-import/jobs/') && method === 'GET') {
        const id = path.split('/').pop();
        return route.fulfill({ json: jobs.find(j => j.id === id) ?? jobs[0] });
      }

      return route.fulfill({ json: { data: [] } });
    });
  };

  return { install, mlShopId, amzShopId, erpId };
}

test.describe('TASK-020 — Importação de catálogo e Mock ERP pela interface', () => {
  test('Conexões: provisionar Mock ERP isolado, cadastrar item de catálogo e reconciliar após alerta de reinício', async ({ page }) => {
    const harness = createTask020Harness(page);
    await harness.install();

    await page.goto('/connections');
    await expect(page.getByRole('heading', { name: 'Conexões' })).toBeVisible();

    // Provisiona Mock ERP de teste
    await page.getByRole('button', { name: /Preparar Mock ERP de teste/i }).first().click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.getByRole('button', { name: 'Preparar Mock ERP' }).click();

    // Mock ERP aparece com alerta de divergência/reconciliação em memória
    await expect(page.getByRole('heading', { name: 'MOCK-ERP-PW20' })).toBeVisible();
    await expect(page.getByText(/Reconciliação necessária/i)).toBeVisible();

    // Abre diálogo de catálogo ERP e cadastra item de teste
    await page.getByRole('button', { name: /Gerenciar catálogo ERP/i }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.getByLabel(/SKU no ERP/i).fill('SKU-ERP-PW-01');
    await page.getByLabel(/Título do produto/i).fill('Monitor PW 27');
    await page.getByLabel(/Preço base/i).fill('899,90');
    await page.getByLabel(/Estoque no armazém ERP/i).fill('5');
    await page.getByRole('button', { name: 'Salvar item no Mock ERP' }).click();
    await expect(page.getByText('SKU-ERP-PW-01')).toBeVisible();
    await page.getByRole('button', { name: 'Fechar', exact: true }).click();

    // Executa reconciliação explícita
    await page.getByRole('button', { name: /Reconciliar ERP/i }).click();
    await page.getByRole('button', { name: 'Executar reconciliação' }).click();
    await expect(page.getByText('Coerente com o Hub')).toBeVisible();

    // Acessibilidade em Conexões (light e dark após transições CSS)
    for (const theme of ['light', 'dark'] as const) {
      await page.getByRole('radio', { name: theme === 'dark' ? 'Escuro' : 'Claro', exact: true }).check();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await page.evaluate(async () => {
        await document.fonts.ready;
        await Promise.all(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished.catch(() => undefined)));
      });
      const axe = await new AxeBuilder({ page }).analyze();
      expect(axe.violations, `/connections ${theme}`).toEqual([]);
    }
  });

  test('Estoque: prévia read-only, aviso Amazon não suportado, resolução inline de SKU, importar selecionados e retomar job falho', async ({ page }) => {
    const harness = createTask020Harness(page);
    await harness.install();

    await page.goto('/inventory');
    await page.getByRole('button', { name: /Importar catálogo/i }).first().click();

    // Fonte principal pré-selecionada (Loja ML Principal 20)
    await expect(page.getByText('Fone Bluetooth ANC', { exact: true })).toBeVisible();
    await expect(page.getByText('Suporte Notebook Alumínio', { exact: true })).toBeVisible();
    await expect(page.getByText('Mousepad Já Importado', { exact: true })).toBeVisible();

    // Item já importado (SKIP_IDENTICAL) tem checkbox desabilitado e não pode ser selecionado
    const alreadyImportedCheck = page.getByRole('checkbox', { name: /Mousepad Já Importado já está importado no Hub/i });
    await expect(alreadyImportedCheck).toBeDisabled();

    // Trocar para Amazon exibe explicação clara de não suportado
    await page.getByLabel('Origem do catálogo').selectOption(`CONNECTION:${harness.amzShopId}`);
    await expect(page.getByText(/Importação de catálogo ainda não implementada para este canal/i)).toBeVisible();

    // Volta para Mercado Livre, resolve SKU manual do item sem SKU e ativa estoque inicial
    await page.getByLabel('Origem do catálogo').selectOption(`CONNECTION:${harness.mlShopId}`);
    await page.getByLabel(/Aplicar saldo inicial declarado somente para produtos novos/i).check();
    await page.getByLabel(/Informar SKU canônico para resolver conflito/i).fill('SKU-SUPORTE-MANUAL');
    await page.getByLabel('Selecionar página').check();

    // Selecionar página marca somente os 2 acionáveis (ignora o item já no Hub!)
    await expect(alreadyImportedCheck).not.toBeChecked();
    await page.getByRole('button', { name: /Importar selecionados \(2\)/i }).click();
    await page.getByRole('button', { name: 'Confirmar importação' }).click();

    await expect(page.getByText('SKU-ML-PW-01').first()).toBeVisible();
    await expect(page.getByText('SKU-SUPORTE-MANUAL').first()).toBeVisible();

    // Verifica modal largo, alinhamento pixel-perfect dos inputs (inclusive com erro!) e validação por campo
    await page.getByRole('button', { name: /Novo produto/i }).click();
    const productDialog = page.getByRole('dialog');
    const dialogBox = (await productDialog.boundingBox())!;
    expect(dialogBox.width).toBeGreaterThan(640);

    // Dar blur apenas em Título não exibe erro prematuro em Preço base
    await productDialog.getByLabel('Título do produto').focus();
    await productDialog.getByLabel('Título do produto').blur();
    await expect(productDialog.getByText('Informe um título com até 500 caracteres.')).toBeVisible();
    await expect(productDialog.getByText('Informe um valor válido, ex.: 149,90.')).toHaveCount(0);

    // Disparar erro em Preço base NÃO pode desalinhar os inputs vizinhos!
    await productDialog.getByLabel('Preço base (R$)').focus();
    await productDialog.getByLabel('Preço base (R$)').blur();
    await expect(productDialog.getByText('Informe um valor válido, ex.: 149,90.')).toBeVisible();
    const priceBox = (await productDialog.getByLabel('Preço base (R$)').boundingBox())!;
    const stockBox = (await productDialog.getByLabel('Estoque físico inicial').boundingBox())!;
    const safetyBox = (await productDialog.getByLabel('Margem de segurança').boundingBox())!;
    expect(Math.abs(priceBox.y - stockBox.y)).toBeLessThanOrEqual(2);
    expect(Math.abs(priceBox.y - safetyBox.y)).toBeLessThanOrEqual(2);

    const skuBox = (await productDialog.getByLabel('SKU canônico').boundingBox())!;
    const statusBox = (await productDialog.getByLabel('Situação').boundingBox())!;
    expect(Math.abs(skuBox.y - statusBox.y)).toBeLessThanOrEqual(2);

    await productDialog.getByLabel('Título do produto').fill('Teclado Gamer RGB');
    await productDialog.getByRole('button', { name: 'Sugerir' }).click();
    await expect(productDialog.getByLabel('SKU canônico')).toHaveValue('SKU-TECLADO-GAMER-RGB');
    await productDialog.getByLabel('Estoque físico inicial').fill('12');
    await productDialog.getByLabel('Margem de segurança').fill('2');
    await expect(productDialog.getByText(/Disponível imediato:\s*10 un\./i)).toBeVisible();
    await productDialog.getByRole('button', { name: 'Cancelar' }).click();

    // Verifica toggle Ver produto <-> Ocultar visualização
    await page.getByRole('button', { name: 'Ver produto SKU-ML-PW-01' }).click();
    await expect(page.getByRole('button', { name: 'Ocultar visualização de SKU-ML-PW-01' })).toBeVisible();
    await page.getByRole('button', { name: 'Ocultar visualização de SKU-ML-PW-01' }).click();
    await expect(page.getByRole('button', { name: 'Ver produto SKU-ML-PW-01' })).toBeVisible();

    // Dispara Importar todos -> falha 429 simulada -> botão Retomar importação conclui!
    await page.getByRole('button', { name: 'Importar todos' }).click();
    await page.getByRole('button', { name: 'Iniciar importação completa' }).click();
    await expect(page.getByText(/Limite de requisições da origem externa atingido/i)).toBeVisible();
    await page.getByRole('button', { name: /Retomar importação/i }).click();
    await page.getByRole('button', { name: 'Retomar agora' }).click();
    await expect(page.getByText(/Páginas: 2/i)).toBeVisible();

    // Responsividade 320px..1440px + 200% zoom sem overflow horizontal + 0 violações axe
    for (const width of [320, 768, 1280, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow).toBeLessThanOrEqual(1);
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    for (const theme of ['light', 'dark'] as const) {
      await page.getByRole('radio', { name: theme === 'dark' ? 'Escuro' : 'Claro', exact: true }).check();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await page.evaluate(async () => {
        await document.fonts.ready;
        await Promise.all(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished.catch(() => undefined)));
      });
      const axe = await new AxeBuilder({ page }).analyze();
      expect(axe.violations, `/inventory import ${theme}`).toEqual([]);
    }
  });
});
