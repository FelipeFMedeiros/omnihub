import { test, expect, type Page } from '@playwright/test';
import type { Metrics } from '../src/api/contracts';
import AxeBuilder from '@axe-core/playwright';

// Presentation harness only. No injected token is ever sent to the real backend.
async function challengeHarness(page: Page) {
  await page.route('https://challenges.cloudflare.com/turnstile/v0/api.js*', route => route.fulfill({ contentType:'application/javascript', body:`window.turnstile={render(el,options){window.presentationChallenge=options;setTimeout(()=>options.callback('presentation-only-token'),0);return 'ui-test';},remove(){}};` }));
}
const account = { user:{id:'019a7b61-1000-7000-8000-000000000001',name:'Conta sintética UI',email:'ui@example.invalid'},workspace:{id:'019a7b61-1000-7000-8000-000000000002',name:'Negócio sintético UI'},csrfToken:'presentation-only-csrf',expiresAt:new Date(Date.now()+3600000).toISOString() };
const empty: Metrics = { from:'2026-11-16T00:00:00.000Z',to:'2026-11-17T00:00:00.000Z',collectedAt:'2026-11-17T00:00:01.000Z',windowBasis:'processing.createdAt',acceptedOrders:0,receivedNotifications:0,duplicateReceipts:0,duplicateOrders:0,stockRejections:0,failedProcessings:0,rejectedProcessings:0,technicalFailures:0,delivery:{confirmed:0,eligibleOrders:0,pendingOrFailed:0,rate:null},durations:[{stage:'parseMs',samples:0,averageMs:null},{stage:'reserveMs',samples:0,averageMs:null}],transportModes:{officialProcessings:0,localFixtureProcessings:0},units:{counts:'events_or_unique_orders_as_named',duration:'milliseconds',rate:'0_to_1'} };
async function signedInHarness(page: Page, metrics = empty) {
  await challengeHarness(page);
  await page.route('**/api/**', async route => {
    const path=new URL(route.request().url()).pathname;
    if(path==='/api/auth/session') return route.fulfill({json:account});
    if(path==='/api/v1/dashboard/metrics') return route.fulfill({json:metrics});
    return route.fulfill({json:{data:[]}});
  });
}
test('UI harness: login validates on blur and correction, accepts short existing password, renews expired challenge', async ({page}) => {
  await challengeHarness(page);let posts=0;
  await page.route('**/api/auth/session',r=>r.fulfill({status:401,json:{error:{code:'UNAUTHENTICATED',message:'absent'}}}));
  await page.route('**/api/auth/login',r=>{posts++;return r.fulfill({status:401,json:{error:{code:'INVALID_CREDENTIALS',message:'E-mail ou senha inválidos.'}}});});
  await page.goto('/login');const submit=page.getByRole('button',{name:'Entrar',exact:true});await expect(submit).toBeDisabled();
  const email=page.getByLabel('E-mail'), password=page.getByLabel('Senha');await email.fill('invalid');await password.focus();await expect(email).toHaveAttribute('aria-invalid','true');
  await expect(page.getByText('Informe um e-mail válido.')).toBeVisible();
  await password.fill('x');await email.fill('ui@example.invalid');await expect(email).not.toHaveAttribute('aria-invalid','true');await expect(submit).toBeEnabled();
  await password.press('Enter');await expect(page.getByText('E-mail ou senha inválidos. Confira os dados e tente novamente.')).toBeVisible();await expect(password).toHaveValue('x');await expect(submit).toBeEnabled();expect(posts).toBe(1);
  await page.evaluate(()=>{const callbacks=(window as unknown as {presentationChallenge:Record<string,()=>void>}).presentationChallenge;callbacks['expired-callback']!();});
  await expect(submit).toBeDisabled();await page.getByRole('button',{name:'Renovar verificação'}).click();await expect(submit).toBeEnabled();expect(posts).toBe(1);
});
test('UI harness: registration validates whitespace name and minimum password while autofill events update submit', async ({page})=>{
  await challengeHarness(page);await page.route('**/api/auth/session',r=>r.fulfill({status:401,json:{error:{code:'UNAUTHENTICATED',message:'absent'}}}));
  await page.setViewportSize({width:1366,height:768});
  await page.goto('/register');const submit=page.getByRole('button',{name:'Criar conta',exact:true});
  await expect(page.getByText('Use de 12 a 128 caracteres.')).toBeVisible();
  await page.getByLabel('Seu nome').fill('   ');await page.getByLabel('E-mail').focus();await expect(page.getByLabel('Seu nome')).toHaveAttribute('aria-invalid','true');
  await expect(page.getByText('Informe seu nome.')).toBeVisible();
  await page.getByLabel('Senha').fill('short');await page.getByLabel('E-mail').focus();await expect(page.getByLabel('Senha')).toHaveAttribute('aria-invalid','true');
  await expect(page.getByText('Use pelo menos 12 caracteres.')).toBeVisible();
  await expect(page.getByText('Use de 12 a 128 caracteres.')).toHaveCount(0);
  await expect(page.getByText('Informe seu e-mail.')).toBeVisible();
  expect(await page.evaluate(()=>({docScroll:document.documentElement.scrollHeight<=document.documentElement.clientHeight,paneScroll:(() => { const p=document.querySelector('.auth-pane')!; return p.scrollHeight<=p.clientHeight+1; })()}))).toEqual({docScroll:true,paneScroll:true});
  await page.setViewportSize({width:1280,height:580});
  expect(await page.evaluate(()=>({docScroll:document.documentElement.scrollHeight<=document.documentElement.clientHeight,introH:Math.round(document.querySelector('.auth-intro')!.getBoundingClientRect().height)}))).toEqual({docScroll:true,introH:580});
  expect((await new AxeBuilder({page}).analyze()).violations).toEqual([]);
  await page.setViewportSize({width:1366,height:768});
  await page.getByLabel('Seu nome').fill('Conta sintética');await page.getByLabel('E-mail').fill('ui@example.invalid');await expect(submit).toBeDisabled();
  await page.getByLabel('Senha').evaluate((input:HTMLInputElement)=>{input.value='synthetic-pass-12';input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new Event('change',{bubbles:true}));});await expect(submit).toBeEnabled();
  await expect(page.getByText('Use de 12 a 128 caracteres.')).toBeVisible();
  expect((await new AxeBuilder({page}).analyze()).violations).toEqual([]);
});
test('UI harness: shop radio cards, validation, pending, failure preservation, focus trap and return',async({page})=>{
  await signedInHarness(page);let posts=0,release:()=>void=()=>{};
  await page.route('**/api/v1/connections',async route=>{
    if(route.request().method()==='GET') return route.fulfill({json:{data:[]}});
    posts++;expect(route.request().postDataJSON()).toEqual({name:'Loja sintética',platform:'MERCADO_LIVRE',transportMode:'OFFICIAL_TEST_USER'});
    expect(route.request().headers()['x-csrf-token']).toBe('presentation-only-csrf');
    await new Promise<void>(resolve=>{release=resolve;});await route.fulfill({status:403,json:{error:{code:'TURNSTILE_CHALLENGE_FAILED',message:'UI-only denial'}}});
  });
  await page.goto('/connections');const trigger=page.getByRole('button',{name:'Adicionar loja',exact:true});await trigger.click();const dialog=page.getByRole('dialog');
  const name=dialog.getByLabel('Nome da loja');await name.fill('  ');await dialog.getByRole('radio',{name:/Simular uma loja/}).focus();await expect(name).toHaveAttribute('aria-invalid','true');
  await name.fill('Loja sintética');await dialog.getByRole('radio',{name:/Simular uma loja/}).focus();await page.keyboard.press('ArrowRight');await expect(dialog.getByRole('radio',{name:/Conectar vendedor de teste/})).toBeChecked();await expect(dialog.getByText('Depois de criar a conexão, autorize o vendedor', {exact:false})).toBeVisible();
  const submit=dialog.getByRole('button',{name:'Preparar conexão de teste'});await expect(submit).toBeEnabled();await submit.click();await expect(submit).toBeDisabled();await expect(submit).toHaveAttribute('aria-busy','true');expect(posts).toBe(1);release();
  await expect(dialog.getByText('A verificação de segurança falhou ou venceu.',{exact:false})).toBeVisible();await expect(name).toHaveValue('Loja sintética');await expect(dialog.getByRole('radio',{name:/Conectar vendedor de teste/})).toBeChecked();await expect(submit).toBeEnabled();expect(posts).toBe(1);
  for(let i=0;i<12;i++) await page.keyboard.press('Tab');expect(await page.evaluate(()=>Boolean(document.activeElement?.closest('[role="dialog"]')))).toBe(true);
  await page.keyboard.press('Escape');await expect(dialog).not.toBeVisible();await expect(trigger).toBeFocused();
});
test('UI harness: metrics distinguish zero and no samples and expose honest diagnostics',async({page})=>{
  await signedInHarness(page);await page.goto('/overview');await expect(page.getByText('Seu negócio está pronto para começar',{exact:true})).toBeVisible();
  await expect(page.locator('.metric-value').filter({hasText:'Sem amostras'})).toHaveCount(2);await expect(page.locator('.metric-value').filter({hasText:/^0$/})).toHaveCount(2);
  await expect(page.getByText('Reentregas exatas',{exact:true})).not.toBeVisible();await page.getByText('Diagnóstico do período',{exact:true}).click();await expect(page.getByText('Reentregas exatas',{exact:true})).toBeVisible();await expect(page.getByRole('table',{name:'Durações em milissegundos'})).toContainText('Sem amostras');await expect(page.getByRole('progressbar')).toHaveCount(0);
  await page.getByRole('button',{name:'Verificar agora',exact:true}).click();await page.getByRole('button',{name:'Verificar conexões',exact:true}).click();await expect(page.getByText('Verificação concluída em',{exact:false})).toBeVisible();
  expect((await new AxeBuilder({page}).analyze()).violations).toEqual([]);
});
test('UI harness: mobile footer keeps logout pending and errors available',async({page})=>{
  await page.setViewportSize({width:320,height:844});await signedInHarness(page);let release:()=>void=()=>{};
  await page.route('**/api/auth/logout',async route=>{await new Promise<void>(resolve=>{release=resolve;});await route.fulfill({status:503,json:{error:{code:'TEMPORARY_FAILURE',message:'Tente novamente em instantes.'}}});});
  await page.goto('/inventory');await page.getByRole('button',{name:'Abrir navegação'}).click();const dialog=page.getByRole('dialog');await expect(dialog).toContainText('Negócio sintético UI');await dialog.getByRole('button',{name:'Sair',exact:true}).click();await expect(dialog.getByRole('button',{name:'Saindo…'})).toBeDisabled();release();await expect(dialog.getByText('Saída não concluída',{exact:true})).toBeVisible();await expect(dialog.getByRole('button',{name:'Sair',exact:true})).toBeEnabled();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});
for(const [code,status,title] of [['AUTH_HTTPS_REQUIRED',403,'Endereço de acesso não configurado'],['FORBIDDEN',403,'Acesso não autorizado'],['CSRF_INVALID',403,'Proteção da sessão'],['RATE_LIMITED',429,'Aguarde para tentar novamente']] as const){
  test(`UI harness: session ${code} keeps its HTTP meaning`,async({page})=>{await page.route('**/api/auth/session',r=>r.fulfill({status,json:{error:{code,message:'synthetic error'}}}));await page.goto('/login');await expect(page.getByRole('heading',{name:title})).toBeVisible();await expect(page.getByText('Hub indisponível',{exact:true})).not.toBeVisible();});
}
