import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

const accountFile = process.env.TASK018_BROWSER_ACCOUNT_FILE;
if (!accountFile) throw new Error('TASK018_BROWSER_ACCOUNT_FILE is required for isolated synthetic browser verification.');
const account = JSON.parse(readFileSync(accountFile, 'utf8')) as {
  email: string;
  password: string;
  expectedSku: string;
  expectedErpConfigKey: string;
};

test('TASK-018: navegador real exibe produto provisionado, ledger auditável e destino ERP dedicado sem erros', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(err.message));

  await page.goto('/login');
  await page.getByLabel('E-mail').fill(account.email);
  await page.getByLabel('Senha').fill(account.password);
  await expect(page.getByRole('button', { name: 'Entrar', exact: true })).toBeEnabled({ timeout: 45_000 });
  await page.getByRole('button', { name: 'Entrar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Visão geral', exact: true })).toBeVisible();

  await page.goto('/connections');
  await expect(page.getByRole('heading', { name: account.expectedErpConfigKey, exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Destino selecionado', exact: true })).toBeDisabled();

  await page.goto(`/inventory?sku=${encodeURIComponent(account.expectedSku)}`);
  await expect(page.getByText('Item de Teste Omnihub - Não Ofertar').first()).toBeVisible();
  await expect(page.getByText('Ajuste manual').first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Vincular anúncio', exact: true })).toBeVisible();

  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  expect(pageErrors).toEqual([]);
});
