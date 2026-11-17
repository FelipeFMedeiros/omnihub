import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
const root = new URL('../../../output/task-015/',import.meta.url);
const account = JSON.parse(readFileSync(new URL('private/synthetic-account.json',root),'utf8')) as {email:string;password:string};
const report = JSON.parse(readFileSync(new URL('dev/http-flow.json',root),'utf8')) as {failed:{processingId:string}};

async function login(page: import('@playwright/test').Page) {
  await page.goto('/login'); await page.getByLabel('E-mail').fill(account.email);await page.getByLabel('Senha').fill(account.password);
  await expect(page.getByRole('button',{name:'Entrar',exact:true})).toBeEnabled({timeout:45000});await page.getByRole('button',{name:'Entrar',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Visão geral',exact:true})).toBeVisible();
}
test('integrated real Turnstile login and HttpOnly logout',async({page})=>{
  const failures:string[]=[];page.on('pageerror',e=>failures.push(e.message));
  await login(page);const cookie=(await page.context().cookies()).find(c=>c.name==='omnihub_session');expect(cookie?.httpOnly).toBe(true);expect(cookie?.sameSite).toBe('Lax');
  expect(await page.evaluate(()=>document.cookie)).not.toContain('omnihub_session');
  await page.getByRole('button',{name:'Sair',exact:true}).click();await expect(page.getByRole('heading',{name:'Bem-vindo de volta'})).toBeVisible();expect(failures).toEqual([]);
});
test('integrated direct entry, theme bootstrap and query reload preserve stock and trace',async({page})=>{
  await page.addInitScript(()=>localStorage.setItem('omnihub.theme','dark'));await login(page);
  for(const route of ['/overview','/connections','/inventory?sku=SKU-FONTE-600W',`/inspector?processingId=${report.failed.processingId}`]){
    await page.goto(route);await expect(page.locator('.account-bar')).toBeVisible();await page.reload();await expect(page.locator('.account-bar')).toBeVisible();expect(new URL(page.url()).pathname+new URL(page.url()).search).toBe(route);
  }
  await expect(page.getByText('A reserva continua ativa',{exact:true})).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.dataset.theme)).toBe('dark');
});
test('integrated ordinary browser registration starts empty',async({page})=>{
  await page.goto('/register');await page.getByLabel('Seu nome').fill('Conta sintética Docker');await page.getByLabel('E-mail').fill(`docker-browser-${Date.now()}@example.invalid`);await page.getByLabel('Senha').fill(crypto.randomUUID());
  await expect(page.getByRole('button',{name:'Criar conta',exact:true})).toBeEnabled({timeout:45000});await page.getByRole('button',{name:'Criar conta',exact:true}).click();
  await expect(page.getByText('Seu negócio está pronto para começar',{exact:true})).toBeVisible();await page.goto('/connections');await expect(page.getByText('Nenhuma loja conectada',{exact:true})).toBeVisible();await expect(page.getByText('Nenhum destino ERP permitido',{exact:true})).toBeVisible();
});
test('public tunnel build follows the opened origin, local demo refuses remote authentication',async({page})=>{
  const origin='https://exports-laden-load-dodge.trycloudflare.com';const apiUrls:string[]=[];
  page.on('request',r=>{const url=new URL(r.url());if(url.pathname.startsWith('/api/'))apiUrls.push(url.origin);});
  await page.goto(origin+'/inventory?sku=SKU-FONTE-600W');
  await expect(page.getByText('Hub indisponível',{exact:true})).toBeVisible();
  expect(apiUrls.length).toBeGreaterThan(0);expect([...new Set(apiUrls)]).toEqual([origin]);
  const response=await page.request.get(origin+'/api/auth/session');expect(response.status()).toBe(403);
});
