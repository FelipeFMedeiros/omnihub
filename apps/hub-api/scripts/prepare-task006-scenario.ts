import { resolve } from 'node:path';
const root = resolve(import.meta.dir, '../../..');
if (!process.argv.includes('--task006-local-scenario') || resolve(process.cwd()) !== root || new URL(process.env.DATABASE_URL ?? '').pathname !== '/omnihub_task006_dev') throw new Error('Dedicated TASK006 local guard refused scenario.');
const account = await Bun.file(resolve(root, 'output/task-006/private/synthetic-account.json')).json() as { email: string; password: string; connectionId: string };
const challenge = 'XXXX.DUMMY.TOKEN.XXXX'; // Official Cloudflare test secret only; siteverify still runs.
if (process.env.CLOUDFLARE_TURNSTILE_SECRET_KEY !== '1x0000000000000000000000000000000AA') throw new Error('This local setup requires the official dummy secret.');
const login = await fetch('http://localhost:3000/api/auth/login', { method: 'POST', headers: { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' }, body: JSON.stringify({ email: account.email, password: account.password, turnstileToken: challenge }) });
if (!login.ok) throw new Error(`Local login failed: ${login.status}`);
const session = await login.json() as { csrfToken: string }, cookie = login.headers.get('set-cookie')!.split(';')[0]!;
const headers = { Origin: 'http://localhost:5173', Cookie: cookie, 'X-CSRF-Token': session.csrfToken, 'X-Turnstile-Token': challenge, 'Content-Type': 'application/json' };
async function api(path: string, body?: unknown) { const r = await fetch(`http://localhost:3000${path}`, { headers, ...(body !== undefined ? { method: 'POST', body: JSON.stringify(body) } : {}) }); if (!r.ok) throw new Error(`Scenario API ${r.status}`); return r; }
const reportFile = Bun.file(resolve(root, 'output/task-006/local-scenario.json'));
if (await reportFile.exists()) {
  const previous = await reportFile.json() as { processingId: string };
  const r = await api(`/api/v1/dashboard/processings/${previous.processingId}`);
  const t = await r.json() as { state: string; dispatchState: string; reservationState: string };
  if (t.state === 'FAILED' && t.dispatchState === 'EXHAUSTED' && t.reservationState === 'ACTIVE') { console.log(JSON.stringify({ ready: true, reused: true, processingId: previous.processingId })); process.exit(0); }
}
const chaos = await fetch('http://127.0.0.1:3002/api/v1/erp/chaos-config', { method: 'POST', headers: { Authorization: `Bearer ${process.env.MOCK_ERP_ADMIN_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ minMs: 250, maxMs: 600, failureRate: 0, sequence: [503, 503, 503] }) });
if (!chaos.ok) throw new Error(`ERP scenario configuration failed: ${chaos.status}`);
const simulated = await (await api(`/api/v1/connections/${account.connectionId}/simulate`, { scenario: 'PAID' })).json() as { processingId: string; origin: string; scenario: string };
let ready = false;
for (let i = 0; i < 40; i++) {
  const trace = await (await api(`/api/v1/dashboard/processings/${simulated.processingId}`)).json() as { state: string; dispatchState: string; reservationState: string; attempts: unknown[] };
  if (trace.state === 'FAILED') {
    if (trace.dispatchState !== 'EXHAUSTED' || trace.reservationState !== 'ACTIVE' || trace.attempts.length !== 3) throw new Error('Expected real exhausted dispatch and active reservation.');
    await Bun.write(reportFile, JSON.stringify({ ...simulated, state: trace.state, dispatchState: trace.dispatchState, reservationState: trace.reservationState, attempts: trace.attempts.length, preparedAt: new Date().toISOString(), url: `http://localhost:5173/inspector?processingId=${simulated.processingId}`, syntheticOnly: true }, null, 2)); ready = true; break;
  }
  await Bun.sleep(500);
}
await fetch('http://localhost:3000/api/auth/logout', { method: 'POST', headers });
if (!ready) throw new Error('Scenario did not finish within 20 seconds.');
console.log(JSON.stringify({ ready: true, processingId: simulated.processingId, syntheticOnly: true, callsOfficialMarketplace: false }));
