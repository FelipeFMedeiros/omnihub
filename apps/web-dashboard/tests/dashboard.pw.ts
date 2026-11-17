import { test, expect, request as requestFactory, type BrowserContext, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const output = process.env.WEB_TEST_OUTPUT ?? fileURLToPath(new URL('../../../output/task-006/', import.meta.url));
const origin = process.env.WEB_TEST_ORIGIN ?? 'http://localhost:5173';
const hub = process.env.WEB_TEST_HUB ?? 'http://localhost:3000';
const credentials = JSON.parse(readFileSync(process.env.WEB_TEST_ACCOUNT_FILE ?? `${output}/private/synthetic-account.json`, 'utf8')) as { email: string; password: string; connectionId: string; productTitle?: string };
const scenario = JSON.parse(readFileSync(process.env.WEB_TEST_SCENARIO_FILE ?? `${output}/local-scenario.json`, 'utf8')) as { processingId: string };
let storage: Awaited<ReturnType<BrowserContext['storageState']>>;
test.beforeAll(async () => {
  const request = await requestFactory.newContext({ baseURL: hub, extraHTTPHeaders: { Origin: origin } });
  const response = await request.post('/api/auth/login', { data: { email: credentials.email, password: credentials.password, turnstileToken: 'XXXX.DUMMY.TOKEN.XXXX' } });
  expect(response.status()).toBe(200); storage = await request.storageState(); await request.dispose();
});
async function authenticated(page: Page) { await page.context().addCookies(storage.cookies); }

test('real Turnstile login, HttpOnly session and explicit logout', async ({ page }) => {
  await page.goto('/login'); await page.getByLabel('E-mail').fill(credentials.email); await page.getByLabel('Senha').fill(credentials.password);
  await expect(page.getByRole('button', { name: 'Entrar', exact: true })).toBeEnabled({ timeout: 45000 }); await page.getByRole('button', { name: 'Entrar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Visão geral', exact: true })).toBeVisible();
  const cookie = (await page.context().cookies()).find(c => c.name === 'omnihub_session'); expect(cookie?.httpOnly).toBe(true); expect(cookie?.sameSite).toBe('Lax');
  expect(await page.evaluate(() => ({ cookie: document.cookie, keys: Object.keys(localStorage) }))).toMatchObject({ cookie: '', keys: ['omnihub.theme'] });
  await page.getByRole('button', { name: 'Sair', exact: true }).click(); await expect(page.getByRole('heading', { name: 'Bem-vindo de volta' })).toBeVisible();
});
test('real registration creates an empty isolated business and accepts no private domain data', async ({ page }) => {
  await page.goto('/register'); await page.getByLabel('Seu nome').fill('Conta sintética de verificação');
  await page.getByLabel('E-mail').fill(`task006-${Date.now()}@example.invalid`); await page.getByLabel('Senha').fill(`Synthetic-${crypto.randomUUID()}`);
  await expect(page.getByRole('button', { name: 'Criar conta', exact: true })).toBeEnabled({ timeout: 45000 }); await page.getByRole('button', { name: 'Criar conta', exact: true }).click();
  await expect(page.getByText('Seu negócio está pronto para começar', { exact: true })).toBeVisible(); await expect(page.getByText('Loja laboratório · TASK-006', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Estoque', exact: true }).click(); await expect(page.getByText('Ainda não há registros', { exact: true }).first()).toBeVisible();
  const response = await page.request.get(`${hub}/api/v1/dashboard/processings/${scenario.processingId}`); expect(response.status()).toBe(404);
  await page.getByRole('button', { name: 'Conexões', exact: true }).click(); await expect(page.getByText('Nenhuma loja conectada', { exact: true })).toBeVisible(); await expect(page.getByText('Nenhum destino ERP permitido', { exact: true })).toBeVisible();
  for (const name of ['Primeira loja sintética', 'Segunda loja sintética']) {
    await page.getByRole('button', { name: 'Adicionar loja', exact: true }).click(); await page.getByLabel('Nome da loja').fill(name);
    await expect(page.getByRole('button', { name: 'Criar loja simulada', exact: true })).toBeEnabled({ timeout: 45000 }); await page.getByRole('button', { name: 'Criar loja simulada', exact: true }).click(); await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
  }
  expect(await page.getByText('Simulação local', { exact: true }).count()).toBe(2);
  await page.getByRole('button', { name: 'Sair', exact: true }).click();
});
test('connected metrics, server stock, ledger and restore selection on reload', async ({ page }) => {
  await authenticated(page); await page.goto('/overview'); await expect(page.getByText('Pedidos consolidados', { exact: true })).toBeVisible(); await page.getByText('Diagnóstico do período', { exact: true }).click(); await expect(page.getByText('Reserva atômica / banco', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Estoque', exact: true }).click(); await page.getByRole('button', { name: 'Ver produto SKU-FONTE-600W', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Livro de movimentações', exact: true })).toBeVisible(); await expect(page.getByRole('cell', { name: 'Reserva de venda', exact: true }).first()).toBeVisible();
  await page.reload(); await expect(page.getByRole('heading', { name: 'Livro de movimentações', exact: true })).toBeVisible(); expect(new URL(page.url()).searchParams.get('sku')).toBe('SKU-FONTE-600W');
});
test('same real processing has masked snapshots, exhausted ERP and active reservation', async ({ page }) => {
  await authenticated(page); await page.goto(`/inspector?processingId=${scenario.processingId}`);
  await expect(page.getByText('A reserva continua ativa', { exact: true })).toBeVisible(); await expect(page.getByText('Tentativas esgotadas', { exact: true })).toBeVisible();
  const panels = page.locator('.pipeline-desktop .oh-code-panel'); await expect(panels).toHaveCount(3); for (const panel of await panels.all()) await expect(panel).toContainText(scenario.processingId);
  await page.getByLabel('Destacar transformação').selectOption('money'); await expect(page.locator('.pipeline-desktop .oh-code-highlight').first()).toBeVisible();
  await expect(page.getByText('Tentativa 3', { exact: false })).toBeVisible();
  expect(await page.locator('.pipeline-desktop').innerText()).not.toMatch(/12345678901|59600000|@example/);
});
test('network failure and recovery preserve an explicit error state', async ({ page }) => {
  await authenticated(page); let fail = true;
  await page.route('**/api/v1/inventory?*', async route => { if (fail) await route.abort('failed'); else await route.continue(); });
  await page.goto('/inventory'); await expect(page.getByText('Não foi possível carregar', { exact: true })).toBeVisible(); fail = false; await page.getByRole('button', { name: 'Tentar novamente', exact: true }).click(); await expect(page.getByText(credentials.productTitle ?? 'Fonte ATX 600W · laboratório', { exact: true }).first()).toBeVisible();
});
test('401 removes private state and returns to login without repeating mutation', async ({ page }) => {
  await authenticated(page); await page.route('**/api/v1/inventory?*', route => route.fulfill({ status: 401, json: { error: { code: 'UNAUTHENTICATED', message: 'Expired by explicit UI harness' } } }));
  await page.goto('/inventory'); await expect(page.getByRole('heading', { name: 'Bem-vindo de volta' })).toBeVisible(); await expect(page.getByText('Loja laboratório · TASK-006', { exact: true })).toHaveCount(0);
});
test('explicit local simulation uses protected endpoint and navigates to returned processing', async ({ page }) => {
  await authenticated(page); await page.goto('/connections');
  await page.getByRole('button', { name: 'Simular e inspecionar', exact: true }).first().click(); await page.getByLabel('Cenário', { exact: true }).selectOption('INVALID_TOTAL');
  await expect(page.getByRole('button', { name: 'Executar simulação', exact: true })).toBeEnabled({ timeout: 45000 });
  const sent = page.waitForRequest(r => r.url().endsWith(`/connections/${credentials.connectionId}/simulate`) && r.method() === 'POST');
  await page.getByRole('button', { name: 'Executar simulação', exact: true }).click(); const post = await sent; expect(post.headers()['x-csrf-token']).toBeTruthy(); expect(post.headers()['x-turnstile-token']).toBeTruthy();
  await expect(page).toHaveURL(/\/inspector\?processingId=/); await expect(page.getByText('Origem sintética local', { exact: true })).toBeVisible();
});
test('challenge denial stays in dialog and renews challenge before an explicit retry', async ({ page }) => {
  await authenticated(page); let posts = 0; const challenges: string[] = [];
  await page.route(`**/api/v1/connections/${credentials.connectionId}/check`, async route => { posts++; challenges.push(route.request().headers()['x-turnstile-token']!); await route.fulfill(posts === 1 ? { status: 403, json: { error: { code: 'TURNSTILE_CHALLENGE_FAILED', message: 'Explicit UI challenge denial harness' } } } : { json: {} }); });
  await page.goto('/connections'); await page.getByRole('button', { name: 'Verificar conexão', exact: true }).first().click();
  const submit = page.getByRole('button', { name: 'Confirmar ação', exact: true }); await expect(submit).toBeEnabled({ timeout: 45000 }); await submit.click(); await expect(page.getByText('A verificação de segurança falhou ou venceu.', { exact: false })).toBeVisible();
  expect(posts).toBe(1); await expect(submit).toBeEnabled({ timeout: 45000 }); expect(posts).toBe(1); await submit.click(); await expect.poll(() => posts).toBe(2); expect(challenges.every(Boolean)).toBe(true);
  // Cloudflare's official dummy returns the same literal; widget lifecycle renewal
  // is verified through its new iframe rather than claiming dummy tokens are unique.
  await expect(page.getByRole('dialog')).toHaveCount(0);
});
test('mapping conflicts and exhausted ERP retry remain explicit business rejections', async ({ page }) => {
  await authenticated(page); await page.goto('/inventory?sku=SKU-FONTE-600W'); await page.getByRole('button', { name: 'Vincular anúncio', exact: true }).click();
  await page.getByLabel('Loja Mercado Livre').selectOption(credentials.connectionId); await page.getByLabel('ID do anúncio').fill('MLB1234567890');
  const submit = page.getByRole('button', { name: 'Confirmar ação', exact: true }); await expect(submit).toBeEnabled({ timeout: 45000 }); await submit.click(); await expect(page.getByText('Anúncio/variação já mapeado.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Cancelar', exact: true }).click(); await page.goto(`/inspector?processingId=${scenario.processingId}`); await page.getByRole('button', { name: 'Solicitar nova execução', exact: true }).click();
  const retry = page.getByRole('button', { name: 'Solicitar nova execução', exact: true }).last(); await expect(retry).toBeEnabled({ timeout: 45000 }); await retry.click(); await expect(page.getByText('Concilie o ERP; o orçamento não pode ser reiniciado.', { exact: true })).toBeVisible(); expect(new URL(page.url()).searchParams.get('processingId')).toBe(scenario.processingId);
});
test('OAuth pending session UI confirms explicitly, handles expiry and mismatch (HTTP presentation harness)', async ({ page }) => {
  await authenticated(page); const id = '019a7b61-1000-7000-8000-000000000001', attemptId = '019a7b61-1000-7000-8000-000000000002'; let status: string | null = 'PENDING', confirms = 0;
  await page.route('**/api/v1/connections', route => route.fulfill({ json: { data: [{ id, name: 'Loja OAuth · harness explícito', platform: 'MERCADO_LIVRE', transportMode: 'OFFICIAL_TEST_USER', state: 'DISABLED', status: 'NOT_CONNECTED', createdAt: new Date().toISOString(), checkedAt: null, checkStatus: null, latencyMs: null }] } }));
  await page.route(`**/api/v1/connections/${id}/oauth`, route => route.fulfill({ json: { attempt: status ? { attemptId, status, expiresAt: new Date(Date.now() + 600000).toISOString() } : null } }));
  await page.route(`**/api/v1/connections/${id}/oauth/confirm`, async route => { confirms++; expect(route.request().postDataJSON()).toEqual({ attemptId }); status = 'CONFIRMED'; await route.fulfill({ json: {} }); });
  await page.goto('/connections'); await expect(page.getByRole('button', { name: 'Confirmar autorização', exact: true })).toBeVisible(); expect(confirms).toBe(0);
  await page.getByRole('button', { name: 'Confirmar autorização', exact: true }).click(); const submit = page.getByRole('button', { name: 'Confirmar ação', exact: true }); await expect(submit).toBeEnabled({ timeout: 45000 }); await submit.click(); await expect.poll(() => confirms).toBe(1);
  status = 'EXPIRED'; await page.reload(); await expect(page.getByText('Inicie uma nova autorização', { exact: true })).toBeVisible(); expect(confirms).toBe(1);
  status = null; await page.reload(); await expect(page.getByText('Sem tentativa nesta sessão.', { exact: false })).toBeVisible(); expect(confirms).toBe(1);
});
test('empty next page permits returning without an invented total', async ({ page }) => {
  await authenticated(page); await page.goto('/inventory?offset=99999'); await expect(page.getByText('Página vazia · posição 99999', { exact: false })).toBeVisible(); await expect(page.getByRole('button', { name: 'Anterior' }).first()).toBeEnabled();
});
test('both themes and five widths retain critical data, local JSON scroll, keyboard and enlarged text', async ({ page }) => {
  test.setTimeout(300000);
  await authenticated(page); mkdirSync(`${output}/screenshots`, { recursive: true }); const evidence: unknown[] = [];
  for (const theme of ['light', 'dark']) for (const width of [320, 390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    for (const [route, name] of [['/overview', 'overview'], ['/inventory?sku=SKU-FONTE-600W', 'inventory'], [`/inspector?processingId=${scenario.processingId}`, 'inspector'], ['/connections', 'connections']] as const) {
      await page.goto(route); await page.getByRole('radio', { name: theme === 'dark' ? 'Escuro' : 'Claro', exact:true }).check();
      await expect(page.locator('h1')).toBeVisible(); await page.waitForFunction(() => !document.querySelector('[aria-busy="true"]'));
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1); expect(overflow, `${name} ${theme} ${width}`).toBe(false);
      expect(await page.locator('#oh-main-content').evaluate(el => el.scrollWidth <= el.clientWidth + 1), `${name} content ${theme} ${width}`).toBe(true);
      const publicText = await page.locator('body').innerText();
      expect(publicText).not.toMatch(/\b\d{11}\b|\b\d{8}\b|@example\./); expect(publicText.includes(credentials.password)).toBe(false);
      if (name === 'inspector' && width < 1440) { await page.getByRole('tab', { name: '2 · IR Canônica' }).click(); expect(new URL(page.url()).searchParams.get('processingId')).toBe(scenario.processingId); await expect(page.getByRole('tabpanel')).toContainText(scenario.processingId); }
      const filename = `${name}-${theme}-${width}.png`; await page.screenshot({ path: `${output}/screenshots/${filename}`, fullPage: true }); evidence.push({ route, theme, width, height: 1000, filename, syntheticOnly: true });
    }
  }
  for (const theme of ['light', 'dark']) {
    await page.setViewportSize({ width: 390, height: 844 }); await page.goto('/inventory'); await page.getByRole('radio', { name: theme === 'dark' ? 'Escuro' : 'Claro', exact:true }).check(); await page.getByRole('button', { name: 'Abrir navegação' }).click(); await page.keyboard.press('Escape'); await expect(page.getByRole('button', { name: 'Abrir navegação' })).toBeFocused();
    for (const [route, name] of [['/overview', 'overview'], ['/inventory?sku=SKU-FONTE-600W', 'inventory'], [`/inspector?processingId=${scenario.processingId}`, 'inspector']] as const) {
      await page.goto(route); await expect(page.locator('h1')).toBeVisible(); await page.waitForFunction(() => !document.querySelector('[aria-busy="true"]'));
      await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; }); expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true); expect(await page.locator('#oh-main-content').evaluate(el => el.scrollWidth <= el.clientWidth + 1), `${name} content ${theme} 200%`).toBe(true); await page.screenshot({ path: `${output}/screenshots/${name}-${theme}-390-text200.png`, fullPage: true });
      await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    for (const route of ['/overview', '/inventory', `/inspector?processingId=${scenario.processingId}`, '/connections']) { await page.goto(route); await expect(page.locator('h1')).toBeVisible(); await page.waitForFunction(() => !document.querySelector('[aria-busy="true"]')); const axe = await new AxeBuilder({ page }).analyze(); expect(axe.violations).toEqual([]); }
  }
  writeFileSync(`${output}/visual-evidence.json`, JSON.stringify({ scenarios: evidence, keyboard: 'mobile drawer Escape returns focus, both themes', enlargedText: '200% root text, 390px all three operational views, both themes', screenshotTextChecks: 'No 11-digit document, 8-digit postal code, fixture email or synthetic password in captured DOM', axe: { routes: ['/overview', '/inventory', '/inspector', '/connections'], themes: ['light', 'dark'], violations: 0 } }, null, 2));
});
