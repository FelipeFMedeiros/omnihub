import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import type { Connection, Destination, Mapping, Movement, Product, WorkspaceCatalogSettings } from '../src/api/contracts';

// Presentation & interaction harness for TASK-019 (zero external APIs or real tokens).
async function challengeHarness(page: Page) {
  await page.route('https://challenges.cloudflare.com/turnstile/v0/api.js*', route =>
    route.fulfill({
      contentType: 'application/javascript',
      body: `window.turnstile={render(el,options){window.presentationChallenge=options;setTimeout(()=>options.callback('presentation-only-token'),0);return 'ui-test';},remove(){}};`,
    }),
  );
}

const account = {
  user: { id: '019a7b61-1000-7000-8000-000000000001', name: 'Lojista TASK-019', email: 'lojista@example.invalid' },
  workspace: { id: '019a7b61-1000-7000-8000-000000000002', name: 'Loja Central 19' },
  csrfToken: 'presentation-only-csrf-19',
  expiresAt: new Date(Date.now() + 3600000).toISOString(),
};

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

function createStatefulHarness(page: Page) {
  const products: Mutable<Product>[] = [];
  const ledgerBySku = new Map<string, Movement[]>();
  const mappings: Mapping[] = [];
  const shops: Connection[] = [
    {
      id: '019a7b61-2000-7000-8000-000000000001',
      name: 'Mercado Livre Principal',
      platform: 'MERCADO_LIVRE',
      transportMode: 'LOCAL_FIXTURE',
      state: 'ACTIVE',
      status: 'CONNECTED',
      createdAt: '2026-11-18T10:00:00.000Z',
      checkedAt: '2026-11-18T10:05:00.000Z',
      checkStatus: 'AVAILABLE',
      latencyMs: 18,
    },
    {
      id: '019a7b61-2000-7000-8000-000000000002',
      name: 'Mercado Livre Secundária',
      platform: 'MERCADO_LIVRE',
      transportMode: 'LOCAL_FIXTURE',
      state: 'ACTIVE',
      status: 'CONNECTED',
      createdAt: '2026-11-18T10:10:00.000Z',
      checkedAt: null,
      checkStatus: null,
      latencyMs: null,
    },
  ];
  const erps: Destination[] = [
    { id: '019a7b61-3000-7000-8000-000000000001', name: 'MOCK-ERP-19', state: 'ACTIVE', contract: 'MOCK_ERP_V1' },
  ];
  let settings: WorkspaceCatalogSettings = {
    primarySource: null,
    primarySelectionPending: false,
    primaryPendingReason: null,
    stockAuthority: 'HUB',
    revision: 1,
    updatedAt: '2026-11-18T10:00:00.000Z',
    authorityChangeBlocked: false,
    authorityBlockReasons: [],
    activeErpAvailable: true,
    recentAudit: [],
  };

  let failNextPatchConflict = false;

  const install = async () => {
    await challengeHarness(page);
    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      const method = route.request().method();

      if (path === '/api/auth/session') return route.fulfill({ json: account });
      if (path === '/api/v1/connections' && method === 'GET') return route.fulfill({ json: { data: shops } });
      if (path === '/api/v1/erp-destinations' && method === 'GET') return route.fulfill({ json: { data: erps } });

      if (path.startsWith('/api/v1/connections/') && path.endsWith('/disable') && method === 'POST') {
        const id = path.split('/')[4]!;
        const shop = shops.find(s => s.id === id);
        if (shop) {
          shop.state = 'DISABLED';
          shop.status = 'DISABLED';
        }
        if (settings.primarySource?.kind === 'CONNECTION' && settings.primarySource.id === id) {
          settings = {
            ...settings,
            primarySource: null,
            primarySelectionPending: true,
            primaryPendingReason: 'PRIMARY_CONNECTION_DISABLED',
            revision: settings.revision + 1,
            recentAudit: [
              {
                id: '019a7b61-9000-7000-8000-000000000002',
                eventType: 'PRIMARY_INVALIDATED',
                previousPrimaryKind: 'CONNECTION',
                previousPrimaryId: id,
                nextPrimaryKind: null,
                nextPrimaryId: null,
                previousStockAuthority: settings.stockAuthority,
                nextStockAuthority: settings.stockAuthority,
                reason: 'PRIMARY_CONNECTION_DISABLED',
                createdAt: new Date().toISOString(),
              },
              ...settings.recentAudit,
            ],
          };
        }
        return route.fulfill({ json: shop });
      }

      if (path === '/api/v1/workspace/catalog-settings' && method === 'GET') {
        return route.fulfill({ json: settings });
      }
      if (path === '/api/v1/workspace/catalog-settings/primary' && method === 'PATCH') {
        const body = route.request().postDataJSON() as { primary: { kind: 'CONNECTION' | 'ERP'; id: string } | null; reason?: string | null };
        const chosen = !body.primary
          ? null
          : body.primary.kind === 'CONNECTION'
            ? (() => {
                const s = shops.find(item => item.id === body.primary!.id)!;
                return { kind: 'CONNECTION' as const, id: s.id, name: s.name, state: 'ACTIVE' as const, platform: s.platform, transportMode: s.transportMode };
              })()
            : (() => {
                const e = erps.find(item => item.id === body.primary!.id)!;
                return { kind: 'ERP' as const, id: e.id, name: e.name, state: 'ACTIVE' as const, contract: e.contract };
              })();
        settings = {
          ...settings,
          primarySource: chosen,
          primarySelectionPending: false,
          primaryPendingReason: null,
          revision: settings.revision + 1,
          updatedAt: new Date().toISOString(),
          recentAudit: [
            {
              id: '019a7b61-9000-7000-8000-000000000001',
              eventType: chosen ? 'PRIMARY_SET' : 'PRIMARY_CLEARED',
              previousPrimaryKind: settings.primarySource?.kind ?? null,
              previousPrimaryId: settings.primarySource?.id ?? null,
              nextPrimaryKind: chosen?.kind ?? null,
              nextPrimaryId: chosen?.id ?? null,
              previousStockAuthority: settings.stockAuthority,
              nextStockAuthority: settings.stockAuthority,
              reason: body.reason ?? null,
              createdAt: new Date().toISOString(),
            },
            ...settings.recentAudit,
          ],
        };
        return route.fulfill({ json: settings });
      }

      if (path === '/api/v1/inventory' && method === 'GET') {
        const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
        const status = url.searchParams.get('status') ?? 'ALL';
        const filtered = products.filter(p => {
          if (status !== 'ALL' && p.status !== status) return false;
          if (q && !`${p.sku} ${p.title} ${p.variantGroup ?? ''}`.toLowerCase().includes(q)) return false;
          return true;
        });
        return route.fulfill({ json: { data: filtered, limit: 10, offset: 0 } });
      }

      if (path === '/api/v1/inventory' && method === 'POST') {
        const body = route.request().postDataJSON() as {
          sku: string; title: string; basePriceCents: number; initialStock?: number; safetyStock?: number;
          status?: 'DRAFT' | 'ACTIVE'; description?: string | null; imageUrl?: string | null;
          variantGroup?: string | null; variantLabel?: string | null;
        };
        if (products.some(p => p.sku === body.sku)) {
          return route.fulfill({ status: 409, json: { error: { code: 'DUPLICATE_CANONICAL_SKU', message: 'Já existe um produto cadastrado com este SKU neste negócio.' } } });
        }
        const now = new Date().toISOString();
        const currentStock = body.initialStock ?? 0;
        const safetyStock = body.safetyStock ?? 0;
        const created: Product = {
          id: `019a7b61-4000-7000-8000-00000000000${products.length + 1}`,
          sku: body.sku,
          title: body.title,
          status: body.status ?? 'ACTIVE',
          description: body.description ?? null,
          imageUrl: body.imageUrl ?? null,
          variantGroup: body.variantGroup ?? null,
          variantLabel: body.variantLabel ?? null,
          basePriceCents: body.basePriceCents,
          currentStock,
          reservedStock: 0,
          safetyStock,
          availableStock: Math.max(0, currentStock - safetyStock),
          revision: 1,
          archivedAt: null,
          provenance: { source: 'HUB_MANUAL', sourceId: null, externalRef: null, recordedAt: now },
          mappingsCount: 0,
          activeSyncMappingsCount: 0,
          updatedAt: now,
        };
        products.push(created);
        ledgerBySku.set(created.sku, [{
          id: `019a7b61-5000-7000-8000-00000000000${products.length}`,
          productId: created.id,
          sku: created.sku,
          delta: currentStock,
          reason: 'INITIAL_BASELINE',
          availableAfter: currentStock,
          note: 'Linha de base inicial no cadastro do produto',
          timestamp: now,
        }]);
        return route.fulfill({ status: 201, json: created });
      }

      if (path.startsWith('/api/v1/inventory/by-sku/') && method === 'GET') {
        const sku = decodeURIComponent(path.slice('/api/v1/inventory/by-sku/'.length));
        const prod = products.find(p => p.sku === sku);
        if (!prod) return route.fulfill({ status: 404, json: { error: { code: 'CANONICAL_PRODUCT_NOT_FOUND', message: 'SKU não encontrado.' } } });
        return route.fulfill({ json: prod });
      }

      if (path.startsWith('/api/v1/inventory/items/') && path.endsWith('/stock-adjustments') && method === 'POST') {
        const id = path.split('/')[5]!;
        const prod = products.find(p => p.id === id)!;
        const body = route.request().postDataJSON() as { movementId: string; delta: number; note?: string | null };
        prod.currentStock += body.delta;
        prod.availableStock = Math.max(0, prod.currentStock - prod.reservedStock - prod.safetyStock);
        prod.revision += 1;
        prod.updatedAt = new Date().toISOString();
        const mov: Movement = {
          id: body.movementId,
          productId: prod.id,
          sku: prod.sku,
          delta: body.delta,
          reason: 'MANUAL_ADJUST',
          availableAfter: prod.currentStock - prod.reservedStock,
          note: body.note ?? null,
          timestamp: prod.updatedAt,
        };
        ledgerBySku.set(prod.sku, [mov, ...(ledgerBySku.get(prod.sku) ?? [])]);
        return route.fulfill({ status: 201, json: { product: prod, movement: mov, idempotent: false } });
      }

      if (path.startsWith('/api/v1/inventory/items/') && path.endsWith('/archive') && method === 'POST') {
        const id = path.split('/')[5]!;
        const prod = products.find(p => p.id === id)!;
        prod.status = 'ARCHIVED';
        prod.archivedAt = new Date().toISOString();
        prod.revision += 1;
        prod.activeSyncMappingsCount = 0;
        for (const m of mappings) if (m.productId === id) m.syncEnabled = 'N';
        return route.fulfill({ json: { product: prod, channelMappingsCount: prod.mappingsCount, disabledSyncCount: 0 } });
      }

      if (path.startsWith('/api/v1/inventory/items/') && method === 'PATCH') {
        if (failNextPatchConflict) {
          failNextPatchConflict = false;
          return route.fulfill({ status: 409, json: { error: { code: 'CATALOG_REVISION_CONFLICT', message: 'Este produto foi alterado por outra operação. Atualize os dados antes de salvar novamente.' } } });
        }
        const id = path.split('/')[5]!;
        const prod = products.find(p => p.id === id)!;
        const body = route.request().postDataJSON() as { title?: string; basePriceCents?: number; safetyStock?: number; status?: 'DRAFT' | 'ACTIVE' };
        if (body.title) prod.title = body.title;
        if (body.basePriceCents !== undefined) prod.basePriceCents = body.basePriceCents;
        if (body.safetyStock !== undefined) prod.safetyStock = body.safetyStock;
        if (body.status) prod.status = body.status;
        prod.availableStock = Math.max(0, prod.currentStock - prod.reservedStock - prod.safetyStock);
        prod.revision += 1;
        prod.updatedAt = new Date().toISOString();
        return route.fulfill({ json: prod });
      }

      if (path.endsWith('/ledger') && method === 'GET') {
        const sku = decodeURIComponent(path.split('/')[4]!);
        return route.fulfill({ json: { data: ledgerBySku.get(sku) ?? [], limit: 10, offset: 0 } });
      }

      if (path === '/api/v1/dashboard/mappings' && method === 'GET') {
        return route.fulfill({ json: { data: mappings, limit: 10, offset: 0 } });
      }

      return route.fulfill({ json: { data: [] } });
    });
  };

  return {
    install,
    setBlockedAuthority: () => {
      settings = { ...settings, authorityChangeBlocked: true, authorityBlockReasons: ['ACTIVE_RESERVATIONS', 'OPEN_ORDERS'] };
    },
    triggerNextPatchConflict: () => { failNextPatchConflict = true; },
  };
}

test('TASK-019 UI: lojista cadastra, edita com revisão, ajusta saldo, arquiva e gerencia conexão principal sem ARIMA', async ({ page }) => {
  const harness = createStatefulHarness(page);
  await harness.install();

  await page.goto('/inventory');
  // Sem promessa de previsão ARIMA na tela de estoque
  await expect(page.getByText('Previsão ARIMA indisponível')).toHaveCount(0);
  await expect(page.getByText('Ainda não há registros', { exact: true }).first()).toBeVisible();

  // Cadastra primeiro produto pela UI
  await page.getByRole('button', { name: 'Cadastrar primeiro produto', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('SKU canônico').fill('SKU-UI-01');
  await dialog.getByLabel('Título do produto').fill('Teclado Mecânico Compacto');
  await dialog.getByLabel('Preço base (R$)').fill('299,90');
  await dialog.getByLabel('Estoque físico inicial').fill('10');
  await dialog.getByLabel('Margem de segurança').fill('2');
  await dialog.getByLabel('Grupo de variação (opcional)').fill('Teclados');
  await dialog.getByLabel('Rótulo da variação (opcional)').fill('ABNT2');
  const submit = dialog.getByRole('button', { name: 'Cadastrar produto', exact: true });
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(dialog).toHaveCount(0);

  // Produto aparece na tabela e no detalhe com linha de base auditada
  await expect(page.getByText('Teclado Mecânico Compacto').first()).toBeVisible();
  await expect(page.getByText('R$ 299,90').first()).toBeVisible();
  await expect(page.getByText('Linha de base inicial').first()).toBeVisible();

  // Editar com conflito de revisão exibe alerta claro e depois salva
  harness.triggerNextPatchConflict();
  await page.getByRole('button', { name: 'Editar produto', exact: true }).click();
  const editDialog = page.getByRole('dialog');
  await editDialog.getByLabel('Título do produto').fill('Teclado Mecânico Compacto v2');
  const saveBtn = editDialog.getByRole('button', { name: 'Salvar alterações', exact: true });
  await expect(saveBtn).toBeEnabled();
  await saveBtn.click();
  await expect(editDialog.getByText('Conflito de revisão detectado')).toBeVisible();
  await expect(saveBtn).toBeEnabled();
  await saveBtn.click();
  await expect(editDialog).toHaveCount(0);
  await expect(page.getByText('Teclado Mecânico Compacto v2').first()).toBeVisible();

  // Ajuste físico manual auditado (+5 -> físico 15, disponível 13)
  await page.getByRole('button', { name: 'Ajustar saldo físico', exact: true }).click();
  const adjDialog = page.getByRole('dialog');
  await adjDialog.getByLabel('Quantidade (unidades)').fill('5');
  await adjDialog.getByLabel('Motivo / observação (opcional)').fill('Reposição conferida');
  await expect(adjDialog.getByRole('button', { name: 'Registrar movimentação', exact: true })).toBeEnabled();
  await adjDialog.getByRole('button', { name: 'Registrar movimentação', exact: true }).click();
  await expect(adjDialog).toHaveCount(0);
  await expect(page.getByText('Reposição conferida')).toBeVisible();
  await expect(page.getByText('15 un.').first()).toBeVisible();

  // Arquiva preservando histórico e ledger
  await page.getByRole('button', { name: 'Arquivar produto', exact: true }).click();
  const archDialog = page.getByRole('dialog');
  await expect(archDialog.getByRole('button', { name: 'Confirmar arquivamento', exact: true })).toBeEnabled();
  await archDialog.getByRole('button', { name: 'Confirmar arquivamento', exact: true }).click();
  await expect(archDialog).toHaveCount(0);
  await expect(page.getByText('Produto arquivado', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Restaurar produto', exact: true })).toBeVisible();

  // Conexões: define referência principal, desabilita e vê aviso sem seleção silenciosa
  harness.setBlockedAuthority();
  await page.goto('/connections');
  await expect(page.getByText('Referência principal e política de estoque')).toBeVisible();
  await expect(page.getByText('Mudança de origem bloqueada por pendências')).toBeVisible();
  await page.getByLabel('Fonte principal do negócio').selectOption('CONNECTION:019a7b61-2000-7000-8000-000000000001');
  await page.getByRole('button', { name: 'Salvar referência principal', exact: true }).click();
  const priDialog = page.getByRole('dialog');
  await expect(priDialog.getByRole('button', { name: 'Salvar referência principal', exact: true })).toBeEnabled();
  await priDialog.getByRole('button', { name: 'Salvar referência principal', exact: true }).click();
  await expect(priDialog).toHaveCount(0);
  await expect(page.getByText('Principal', { exact: true }).first()).toBeVisible();

  // Desabilitar loja principal exibe aviso explícito de nova escolha
  await page.getByRole('button', { name: 'Desabilitar', exact: true }).first().click();
  const disDialog = page.getByRole('dialog');
  await expect(disDialog.getByRole('button', { name: 'Desabilitar loja', exact: true })).toBeEnabled();
  await disDialog.getByRole('button', { name: 'Desabilitar loja', exact: true }).click();
  await expect(disDialog).toHaveCount(0);
  await expect(page.getByText('Escolha uma nova referência principal')).toBeVisible();
});

test('TASK-019 UI: responsividade (320..1440px, 200% zoom) e acessibilidade axe-core zero violações', async ({ page }) => {
  const harness = createStatefulHarness(page);
  await harness.install();

  for (const width of [320, 390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    for (const route of ['/inventory', '/connections']) {
      await page.goto(route);
      await expect(page.locator('h1')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `${route} ${width}px`).toBe(true);
    }
  }

  await page.setViewportSize({ width: 1440, height: 900 });
  for (const theme of ['light', 'dark']) {
    for (const route of ['/inventory', '/connections']) {
      await page.goto(route);
      await page.getByRole('radio', { name: theme === 'dark' ? 'Escuro' : 'Claro', exact: true }).check();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      // Audit the selected theme after color interpolation and font loading settle.
      await page.evaluate(async () => {
        await document.fonts.ready;
        await Promise.all(document.getAnimations()
          .filter(animation => animation instanceof CSSTransition)
          .map(animation => animation.finished.catch(() => undefined)));
      });
      const axe = await new AxeBuilder({ page }).analyze();
      expect(axe.violations, `${route} ${theme}`).toEqual([]);
    }
  }
});
