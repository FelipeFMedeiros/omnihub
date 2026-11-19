import { test, expect, type Page, type Route } from '@playwright/test';
import type { Metrics } from '../src/api/contracts';

// Presentation/network timing harness: no fixture credentials or mutation reaches a provider.
const metrics: Metrics = {
  from: '2026-11-16T00:00:00.000Z', to: '2026-11-17T00:00:00.000Z', collectedAt: '2026-11-17T00:00:01.000Z', windowBasis: 'processing.createdAt',
  acceptedOrders: 5, receivedNotifications: 12, duplicateReceipts: 1, duplicateOrders: 1, stockRejections: 0, failedProcessings: 1, rejectedProcessings: 2, technicalFailures: 1,
  delivery: { confirmed: 4, eligibleOrders: 5, pendingOrFailed: 1, rate: 0.8 }, durations: [{ stage: 'parseMs', samples: 5, averageMs: 1 }],
  transportModes: { officialProcessings: 0, localFixtureProcessings: 12 }, units: { counts: 'events_or_unique_orders_as_named', duration: 'milliseconds', rate: '0_to_1' },
};
async function harness(page: Page, respond: (route: Route) => Promise<void> = route => route.fulfill({ json: metrics })) {
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/session') return route.fulfill({ json: {
      user: { id: '019a7b61-1000-7000-8000-000000000001', name: 'Conta sintética', email: 'ui@example.invalid' },
      workspace: { id: '019a7b61-1000-7000-8000-000000000002', name: 'Negócio sintético' }, csrfToken: 'presentation-only-csrf', expiresAt: new Date(Date.now() + 3600000).toISOString(),
    } });
    if (path === '/api/v1/dashboard/metrics') return respond(route);
    return route.fulfill({ json: { data: [] } });
  });
}
const orders = (page: Page) => page.getByRole('region', { name: 'Pedidos consolidados', exact: true }).locator('.metric-value');
const geometry = (page: Page) => page.locator('.metric-grid').first().evaluate(el => {
  const rect = el.getBoundingClientRect(); return { y: rect.y, height: rect.height };
});

test('first load has skeletons; metric details float without resizing and return keyboard focus', async ({ page }) => {
  let release: (() => void) | undefined;
  await harness(page, async route => { await new Promise<void>(resolve => { release = resolve; }); await route.fulfill({ json: metrics }); });
  await page.goto('/overview');
  // Metrics and connectivity load independently and can show skeletons together.
  await expect(page.getByRole('status', { name: 'Carregando dados do negócio' }).first()).toBeVisible();
  release!(); await expect(orders(page)).toHaveText('5');
  await page.evaluate(() => document.fonts.ready);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const before = await geometry(page);
    const trigger = page.getByRole('button', { name: 'Detalhes de Pedidos consolidados', exact: true });
    await trigger.click();
    const popup = page.getByRole('dialog', { name: 'Detalhes de Pedidos consolidados' });
    await expect(popup).toContainText('Duplicidades não criam um novo pedido.');
    expect(await geometry(page)).toEqual(before);
    const box = (await popup.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(width);
    await page.keyboard.press('Escape'); await expect(popup).not.toBeVisible(); await expect(trigger).toBeFocused();
  }
});

test('manual refresh keeps values, diagnostic state, card positions and button width; another period clears old data', async ({ page }) => {
  let count = 0; let release: (() => void) | undefined;
  await harness(page, async route => {
    count++;
    if (count > 1) await new Promise<void>(resolve => { release = resolve; });
    await route.fulfill({ json: { ...metrics, acceptedOrders: count === 1 ? 5 : count === 2 ? 6 : 99 } });
  });
  await page.goto('/overview'); await expect(orders(page)).toHaveText('5');
  await page.getByText('Diagnóstico do período', { exact: true }).click();
  const refresh = page.getByRole('button', { name: 'Atualizar', exact: true });
  await refresh.scrollIntoViewIfNeeded(); await page.evaluate(() => document.fonts.ready);
  const before = await geometry(page), width = (await refresh.boundingBox())!.width;
  await refresh.click(); await expect.poll(() => count).toBe(2);
  await expect(refresh).toBeDisabled(); await expect(orders(page)).toHaveText('5');
  await expect(page.locator('.query-skeleton')).toHaveCount(0);
  await expect(page.getByRole('table', { name: 'Durações em milissegundos' })).toBeVisible();
  expect(await geometry(page)).toEqual(before); expect((await refresh.boundingBox())!.width).toBe(width);
  release!(); await expect(orders(page)).toHaveText('6'); await expect(refresh).toBeEnabled();
  await page.getByRole('combobox', { name: 'Período', exact: true }).selectOption('168');
  await expect.poll(() => count).toBe(3);
  await expect(page.getByRole('status', { name: 'Carregando dados do negócio' })).toBeVisible();
  await expect(orders(page)).toHaveCount(0);
  release!(); await expect(orders(page)).toHaveText('99');
});

test('background polling preserves an open metric popup and does not shift the grid', async ({ page }) => {
  await page.clock.install(); let count = 0; let release: (() => void) | undefined;
  await harness(page, async route => {
    count++; if (count > 1) await new Promise<void>(resolve => { release = resolve; });
    await route.fulfill({ json: metrics });
  });
  await page.goto('/overview'); await expect(orders(page)).toHaveText('5');
  await page.getByRole('button', { name: 'Detalhes de Entrega ao ERP' }).click();
  const popup = page.getByRole('dialog', { name: 'Detalhes de Entrega ao ERP' });
  await expect(popup).toBeVisible(); const before = await geometry(page);
  await page.clock.fastForward(30001); await expect.poll(() => count).toBe(2);
  await expect(popup).toBeVisible(); await expect(orders(page)).toHaveText('5');
  expect(await geometry(page)).toEqual(before);
  release!(); await expect(page.getByRole('button', { name: 'Atualizar', exact: true })).toBeEnabled(); await expect(popup).toBeVisible();
});

test('full-height sidebar keeps branding and theme above the account; mobile menu preserves theming', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 720 }); await harness(page);
  await page.goto('/overview'); await expect(orders(page)).toHaveText('5');
  const sidebar = page.locator('.oh-app-sidebar'), brand = sidebar.locator('.oh-sidebar-brand'), main = page.locator('#oh-main-content');
  const before = { sidebar: await sidebar.boundingBox(), brand: await brand.boundingBox() };
  expect(before.sidebar?.y).toBe(0);
  expect(before.sidebar?.height).toBe(720);
  await expect(page.getByText('Central de operações', { exact: true })).toHaveCount(0);
  await expect(sidebar.getByRole('group', { name: 'Tema da interface' })).toBeVisible();
  await main.evaluate(el => el.scrollTo(0, el.scrollHeight));
  await expect.poll(() => main.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  expect(await sidebar.boundingBox()).toEqual(before.sidebar); expect(await brand.boundingBox()).toEqual(before.brand);
  await expect(sidebar.getByRole('button', { name: 'Sair', exact: true })).toBeVisible();
  await sidebar.getByRole('button', { name: 'Conexões', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Conexões', exact: true })).toBeVisible();
  await expect.poll(() => main.evaluate(el => el.scrollTop)).toBe(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('.oh-app-mobile-header')).toBeVisible();
  await expect(page.locator('.oh-app-mobile-header').getByRole('group', { name: 'Tema da interface' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Abrir navegação' }).click();
  await expect(page.getByRole('dialog', { name: 'Menu', exact: true }).getByRole('button', { name: 'Sair', exact: true })).toBeVisible();
  await page.getByRole('dialog', { name: 'Menu', exact: true }).getByRole('radio', { name: 'Escuro', exact: true }).check();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('a failed background refresh keeps the last values with an explicit error until recovery', async ({ page }) => {
  let count = 0;
  await harness(page, async route => {
    count++;
    if (count === 2) return route.fulfill({ status: 503, json: { error: { code: 'TEMPORARY_FAILURE', message: 'Falha sintética' } } });
    await route.fulfill({ json: { ...metrics, acceptedOrders: count === 1 ? 5 : 6 } });
  });
  await page.goto('/overview'); await expect(orders(page)).toHaveText('5');
  await page.getByRole('button', { name: 'Atualizar', exact: true }).click();
  await expect(page.getByText('Atualização não concluída', { exact: true })).toBeVisible();
  await expect(orders(page)).toHaveText('5');
  await page.getByRole('button', { name: 'Tentar novamente', exact: true }).click();
  await expect(orders(page)).toHaveText('6');
  await expect(page.getByText('Atualização não concluída', { exact: true })).not.toBeVisible();
});
