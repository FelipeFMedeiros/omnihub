import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { UI_ROUTES } from '../src/static-site';

// Runs against the real image's HTTP endpoints; only synthetic local credentials are read.
if (!process.argv.includes('--synthetic-demo')) throw new Error('Explicit synthetic demonstration required.');
const root = resolve(import.meta.dir, '../../..'), privateDir = resolve(root, 'output/task-015/private');
const origin = 'http://localhost:3000', output = resolve(root,'output/task-015/dev');
await mkdir(output,{recursive:true});
const account = await Bun.file(`${privateDir}/synthetic-account.json`).json() as { email:string; password:string; connectionId:string; erpDestinationId:string };
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }
const challenge = 'XXXX.DUMMY.TOKEN.XXXX';
async function login(email=account.email,password=account.password) {
  const r=await fetch(`${origin}/api/auth/login`,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({email,password,turnstileToken:challenge})});
  check(r.status===200,`Real siteverify login: ${r.status}`);
  const cookie=r.headers.get('set-cookie')!;
  check(cookie.includes('HttpOnly')&&cookie.includes('SameSite=Lax')&&!cookie.includes('Secure'),'Local cookie attributes');
  const data=await r.json() as {csrfToken:string};
  return {cookie:cookie.split(';')[0]!,csrf:data.csrfToken};
}
const session = await login();
async function api(path:string,body?:unknown,auth=session) {
  return fetch(`${origin}${path}`,{headers:{Origin:origin,Cookie:auth.cookie,'Content-Type':'application/json','X-CSRF-Token':auth.csrf,'X-Turnstile-Token':challenge},...(body!==undefined?{method:'POST',body:JSON.stringify(body)}:{})});
}
async function json(path:string,body?:unknown) { const r=await api(path,body);check(r.ok,`${path} returned ${r.status}`);return r.json(); }
async function mock(path:string,body:unknown) {
  // No credentials in argv or logs. Mock reads only its own runtime env inside Compose.
  const code=`const r=await fetch('http://127.0.0.1:3002${path}',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+process.env.MOCK_ERP_ADMIN_TOKEN},body:JSON.stringify(${JSON.stringify(body)})});console.log(JSON.stringify({status:r.status,data:await r.json()}));`;
  const child=Bun.spawn(['docker','compose','--env-file','docker/.env.docker','-f','docker/compose.integrated.yml','exec','-T','mock-erp','bun','-e',code],{cwd:root,stdout:'pipe',stderr:'pipe'});
  const [text,err,exit]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
  check(exit===0,`Mock HTTP command failed (${exit}); ${err.slice(0,80)}`);
  const result=JSON.parse(text) as {status:number;data:Record<string,unknown>};check(result.status===200,'Mock HTTP response');return result.data;
}
type Trace={processingId:string;state:string;dispatchState:string;reservationState:string;attempts:unknown[]};
async function simulate() { const r=await json(`/api/v1/connections/${account.connectionId}/simulate`,{scenario:'PAID'}) as {processingId:string};return r.processingId; }
async function terminal(id:string) {
  for(let i=0;i<100;i++){const trace=await json(`/api/v1/dashboard/processings/${id}`) as Trace;if(['SUCCEEDED','FAILED'].includes(trace.state))return trace;await Bun.sleep(200);}
  throw new Error('Pipeline did not finish');
}
if (process.argv.includes('--offline-erp')) {
  const failed=await terminal(await simulate());
  check(failed.attempts.length===3&&failed.dispatchState==='EXHAUSTED'&&failed.reservationState==='ACTIVE','Offline ERP retry budget/reservation');
  await Bun.write(`${output}/offline-erp.json`,JSON.stringify({passed:true,failed},null,2));
  const before=await Bun.file(`${output}/http-flow.json`).json() as Record<string,unknown>;
  before.stock=await json('/api/v1/inventory?limit=100&offset=0');
  await Bun.write(`${output}/http-flow.json`,JSON.stringify(before,null,2));
  console.log('Unavailable ERP uses three attempts and retains reservation');
} else if (process.argv.includes('--persistence')) {
  const before=await Bun.file(`${output}/http-flow.json`).json() as {failed:Trace; stock:unknown};
  const after=await json('/api/v1/inventory?limit=100&offset=0');
  check(JSON.stringify(after)===JSON.stringify(before.stock),'Stock changed across restart/recreate or repeated fixture');
  const trace=await json(`/api/v1/dashboard/processings/${before.failed.processingId}`) as Trace;
  check(trace.attempts.length===3&&trace.dispatchState==='EXHAUSTED'&&trace.reservationState==='ACTIVE','Retry budget/reservation changed across recreation');
  await Bun.write(`${output}/persistence-http.json`,JSON.stringify({passed:true,stockPreserved:true,attempts:3,reservationState:trace.reservationState},null,2));
  console.log('Persistence HTTP verification passed');
} else {
  const routes:unknown[]=[];
  for (const path of UI_ROUTES) for(const method of ['GET','HEAD']) {
    const r=await fetch(`${origin}${path}?sku=SKU-FONTE-600W&processingId=test`,{method});
    check(r.status===200&&r.headers.get('content-type')?.includes('text/html')&&r.headers.get('cache-control')==='private, no-store',`${method} ${path}`);
    if(method==='HEAD') check((await r.text())==='','HEAD body');
    routes.push({path,method,status:r.status});
  }
  const shell=await (await fetch(`${origin}/login`)).text();
  check(shell.indexOf('omnihub.theme')<shell.indexOf('rel="stylesheet"'),'Theme bootstrap before CSS');
  const assets=[...shell.matchAll(/(?:src|href)="(\/assets\/[^"?]+)"/g)].map(m=>m[1]!);
  check(assets.some(a=>a.endsWith('.js'))&&assets.some(a=>a.endsWith('.css')),'Compiled JS/CSS present');
  for(const asset of assets){const r=await fetch(origin+asset);check(r.status===200&&r.headers.get('cache-control')?.includes('immutable'),'Immutable hashed asset');check(!r.headers.get('content-type')?.includes('text/html'),'Asset MIME');}
  for(const path of ['/missing','/assets/missing.js','/api/unknown','/.env','/src/App.tsx','/assets/no.js.map','/index.html','/packages/database/src/schema.ts']){const r=await fetch(origin+path);check(r.status===404&&!r.headers.get('content-type')?.includes('text/html'),`True 404 ${path}`);}
  check((await fetch(origin+'/login',{method:'POST'})).status===404,'POST UI is not fallback');
  check((await fetch(origin+'/health')).status===200,'Health');check((await fetch(origin+'/docs')).status===200,'Docs');
  check((await api('/api/v1/connections',{url:'http://evil'})).status===422,'Browser cannot set ERP URL');
  const noCsrf=await fetch(origin+'/api/v1/connections',{method:'POST',headers:{Origin:origin,Cookie:session.cookie,'Content-Type':'application/json'},body:JSON.stringify({})});check(noCsrf.status===403,'CSRF required');
  const foreign=await fetch(origin+'/api/auth/login',{method:'POST',headers:{Origin:'https://evil.invalid','Content-Type':'application/json'},body:JSON.stringify({})});check(foreign.status===403,'Origin required');
  await mock('/api/v1/erp/chaos-config',{failureRate:0,sequence:[]});
  const success=await terminal(await simulate());check(success.state==='SUCCEEDED'&&success.dispatchState==='CONFIRMED'&&success.reservationState==='CONSUMED','Real HTTP ERP dispatch and fulfillment');
  const beforeCallback=await json('/api/v1/inventory?limit=100&offset=0') as {data:{sku:string;currentStock:number}[]};
  const callback=await mock('/api/v1/erp/stock/adjust',{movementId:crypto.randomUUID(),sku:'SKU-FONTE-600W',delta:2});check(callback.notificationDelivered===true,'Real HMAC callback in Compose');
  const afterCallback=await json('/api/v1/inventory?limit=100&offset=0') as typeof beforeCallback;
  check(afterCallback.data.find(p=>p.sku==='SKU-FONTE-600W')!.currentStock===beforeCallback.data.find(p=>p.sku==='SKU-FONTE-600W')!.currentStock+2,'HMAC callback adjusted canonical stock');
  const bad=await fetch(`${origin}/api/webhooks/erp-stock/${account.erpDestinationId}`,{method:'POST',headers:{'Content-Type':'application/json','x-erp-signature':'invalid'},body:'{}'});check(bad.status===403,'Invalid HMAC rejected');
  await mock('/api/v1/erp/chaos-config',{failureRate:0,sequence:[503,503,503]});
  const failed=await terminal(await simulate());check(failed.state==='FAILED'&&failed.attempts.length===3&&failed.dispatchState==='EXHAUSTED'&&failed.reservationState==='ACTIVE','Three persistent attempts, reservation retained');
  const email=`task015-verify-${Date.now()}@example.invalid`,password=crypto.randomUUID();
  const registered=await fetch(origin+'/api/auth/register',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({name:'Conta sintética isolada',email,password,turnstileToken:challenge})});check(registered.status===201,'Registration');
  const other=await login(email,password);
  for(const path of ['/api/v1/inventory?limit=100&offset=0','/api/v1/connections','/api/v1/erp-destinations']){const r=await api(path,undefined,other);const value=await r.json() as {data:unknown[]};check(r.ok&&value.data.length===0,'Normal account has empty isolated domain');}
  check((await api(`/api/v1/dashboard/processings/${success.processingId}`,undefined,other)).status===404,'Cross workspace trace isolated');
  const stock=await json('/api/v1/inventory?limit=100&offset=0');
  await Bun.write(`${output}/http-flow.json`,JSON.stringify({passed:true,siteverify:'real official endpoint, dummy local keys',routes,assets,success,failed,stock,callbackHmac:true,emptyRegistration:true,isolation:true},null,2));
  console.log('Integrated HTTP, real siteverify, Compose ERP/HMAC, isolation and retry verification passed');
}
