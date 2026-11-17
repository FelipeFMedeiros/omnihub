import { test, expect } from '@playwright/test';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
const profile = process.env.INTEGRATED_PROFILE ?? 'local';
if (!['local', 'https'].includes(profile)) throw new Error('INTEGRATED_PROFILE must be local or https');
const publicOrigin = process.env.PUBLIC_TUNNEL_ORIGIN ?? 'https://exports-laden-load-dodge.trycloudflare.com';
const evidence = process.env.INTEGRATED_SCREENSHOTS;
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
  expect(cookie?.secure).toBe(profile === 'https'); expect(cookie?.domain.startsWith('.')).toBe(false);
  expect(await page.evaluate(()=>document.cookie)).not.toContain('omnihub_session');
  await page.reload(); await expect(page.getByRole('heading',{name:'Visão geral',exact:true})).toBeVisible();
  const session = await page.request.get('/api/auth/session'); expect(session.status()).toBe(200);
  if(evidence){mkdirSync(evidence,{recursive:true});await page.screenshot({path:resolve(evidence,'overview.png'),fullPage:true});writeFileSync(resolve(evidence,'cookie-flags.json'),JSON.stringify({profile,httpOnly:cookie?.httpOnly,secure:cookie?.secure,sameSite:cookie?.sameSite,hostOnly:!cookie?.domain.startsWith('.'),sessionStatus:session.status()},null,2));}
  await page.getByRole('button',{name:'Verificar agora',exact:true}).click();
  await expect(page.getByRole('button',{name:'Verificar conexões',exact:true})).toBeEnabled({timeout:45000});
  const measured=page.waitForResponse(r=>r.url().endsWith('/dashboard/connections/check')&&r.request().method()==='POST');
  await page.getByRole('button',{name:'Verificar conexões',exact:true}).click();expect((await measured).status()).toBe(200);
  await expect(page.getByText('Verificação concluída em',{exact:false})).toBeVisible();
  await page.goto('/connections'); await page.getByRole('button',{name:'Verificar conexão',exact:true}).first().click();
  const dialog = page.getByRole('dialog'); await expect(dialog.getByRole('button',{name:'Confirmar ação',exact:true})).toBeEnabled({timeout:45000});
  const checked = page.waitForResponse(r=>r.url().endsWith('/check')&&r.request().method()==='POST');
  await dialog.getByRole('button',{name:'Confirmar ação',exact:true}).click();expect((await checked).status()).toBe(200); await expect(dialog).not.toBeVisible();
  if(evidence){await page.screenshot({path:resolve(evidence,'connections.png'),fullPage:true});}
  const loggedOut=page.waitForResponse(r=>r.url().endsWith('/api/auth/logout')); await page.getByRole('button',{name:'Sair',exact:true}).click();expect((await loggedOut).status()).toBe(204);await expect(page.getByRole('heading',{name:'Bem-vindo de volta'})).toBeVisible();expect(failures).toEqual([]);
});

test('integrated real challenge, responsive auth, shop dialog, diagnostics and mobile logout',async({page})=>{
  test.setTimeout(300000);
  for(const theme of ['light','dark']) for(const width of [320,390,768,1024,1440]) {
    await page.setViewportSize({width,height:1000});
    for(const route of ['/login','/register']) {
      await page.goto(route); await expect(page.getByRole('heading',{name:route==='/login'?'Bem-vindo de volta':'Crie sua conta',exact:true})).toBeVisible(); await page.getByRole('radio',{name:theme==='dark'?'Escuro':'Claro',exact:true}).check();
      await expect(page.getByRole('button',{name:route==='/login'?'Entrar':'Criar conta',exact:true})).toBeDisabled();
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
      if(evidence) await page.screenshot({path:resolve(evidence,`${route.slice(1)}-${theme}-${width}.png`),fullPage:true});
      await page.evaluate(()=>{document.documentElement.style.fontSize='200%';});
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
      await page.evaluate(()=>{document.documentElement.style.fontSize='';});
    }
  }
  await page.setViewportSize({width:1440,height:1000});await login(page);
  for(const theme of ['light','dark']) for(const width of [320,390,768,1024,1440]) {
    await page.setViewportSize({width,height:1000});await page.goto('/connections');await page.getByRole('radio',{name:theme==='dark'?'Escuro':'Claro',exact:true}).check();
    const trigger=page.getByRole('button',{name:'Adicionar loja',exact:true});await trigger.click();const dialog=page.getByRole('dialog');
    await expect(dialog.getByRole('radio',{name:/Simular uma loja/})).toBeChecked();
    if(evidence) await page.screenshot({path:resolve(evidence,`shop-${theme}-${width}.png`),fullPage:true});
    await dialog.getByRole('radio',{name:/Conectar vendedor de teste/}).check();
    await expect(dialog.getByRole('button',{name:'Preparar conexão de teste'})).toBeDisabled();
    await page.evaluate(()=>{document.documentElement.style.fontSize='200%';});
    await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
    await expect.poll(()=>dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
    await page.evaluate(()=>{document.documentElement.style.fontSize='';});
    await page.keyboard.press('Escape');await expect(trigger).toBeFocused();
    await page.goto('/overview');await page.getByText('Diagnóstico do período',{exact:true}).click();
    await expect(page.getByRole('table',{name:'Durações em milissegundos'})).toBeVisible();
    if(evidence) await page.screenshot({path:resolve(evidence,`diagnostics-${theme}-${width}.png`),fullPage:true});
  }
  await page.emulateMedia({reducedMotion:'reduce'});expect(await page.locator('.oh-theme-option > span').first().evaluate(el=>getComputedStyle(el).transitionDuration)).toBe('0s');
  await page.setViewportSize({width:390,height:844});await page.getByRole('button',{name:'Abrir navegação'}).click();
  const menu=page.getByRole('dialog');await expect(menu.locator('.account-context')).toBeVisible();
  if(evidence) await page.screenshot({path:resolve(evidence,'mobile-account-menu.png'),fullPage:true});
  const out=page.waitForResponse(r=>r.url().endsWith('/api/auth/logout'));await menu.getByRole('button',{name:'Sair',exact:true}).click();expect((await out).status()).toBe(204);
  await expect(page.getByRole('heading',{name:'Bem-vindo de volta'})).toBeVisible();
});
test('integrated direct entry, theme bootstrap and query reload preserve stock and trace',async({page})=>{
  await page.addInitScript(()=>localStorage.setItem('omnihub.theme','dark'));await login(page);
  for(const route of ['/overview','/connections','/inventory?sku=SKU-FONTE-600W',`/inspector?processingId=${report.failed.processingId}`]){
    await page.goto(route);await expect(page.locator('.oh-sidebar-footer').filter({visible:true})).toBeVisible();await page.reload();await expect(page.locator('.oh-sidebar-footer').filter({visible:true})).toBeVisible();expect(new URL(page.url()).pathname+new URL(page.url()).search).toBe(route);
  }
  await expect(page.getByText('A reserva continua ativa',{exact:true})).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.dataset.theme)).toBe('dark');
});
test('integrated ordinary browser registration starts empty',async({page})=>{
  await page.goto('/register');await page.getByLabel('Seu nome').fill('Conta sintética Docker');await page.getByLabel('E-mail').fill(`docker-browser-${Date.now()}@example.invalid`);await page.getByLabel('Senha').fill(crypto.randomUUID());
  await expect(page.getByRole('button',{name:'Criar conta',exact:true})).toBeEnabled({timeout:45000});await page.getByRole('button',{name:'Criar conta',exact:true}).click();
  await expect(page.getByText('Seu negócio está pronto para começar',{exact:true})).toBeVisible();await page.goto('/connections');await expect(page.getByText('Nenhuma loja conectada',{exact:true})).toBeVisible();await expect(page.getByText('Nenhum destino ERP permitido',{exact:true})).toBeVisible();
});
test('public tunnel follows opened origin and enforces the selected canonical access profile',async({page})=>{
  const origin=publicOrigin;const apiUrls:string[]=[];
  page.on('request',r=>{const url=new URL(r.url());if(url.pathname.startsWith('/api/'))apiUrls.push(url.origin);});
  await page.goto(origin+'/inventory?sku=SKU-FONTE-600W');
  if(profile==='local') await expect(page.getByText('Endereço de acesso não configurado',{exact:true})).toBeVisible();
  else await expect(page.getByRole('heading',{name:'Bem-vindo de volta'})).toBeVisible();
  expect(apiUrls.length).toBeGreaterThan(0);expect([...new Set(apiUrls)]).toEqual([origin]);
  const response=await page.request.get(origin+'/api/auth/session');expect(response.status()).toBe(profile==='local'?403:401);
});
