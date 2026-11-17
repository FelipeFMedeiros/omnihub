import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createDatabase, connections, erpDestinations, products, spokeMappings, users, workspaces } from '@omnihub/database';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { and, eq } from 'drizzle-orm';
import { AuthService } from '../src/plugins/auth';
import { loadSecurityEnv } from '../src/config/security';

// Explicit, repeatable local provisioning. This script never imports a seller grant,
// seeds a real account or uses the application's default database name.
if (!process.argv.includes('--task006-local-setup')) throw new Error('Use --task006-local-setup explicitly.');
const root = resolve(import.meta.dir, '../../..');
if (resolve(process.cwd()) !== root) throw new Error('Execute na raiz da worktree.');
const privateDir = resolve(root, 'output/task-006/private');
await mkdir(privateDir, { recursive: true });
const envFile = Bun.file(resolve(root, '.env'));
function parse(text: string) { return Object.fromEntries(text.split(/\r?\n/).filter(line => /^[A-Z_]+=/.test(line)).map(line => { const i = line.indexOf('='); return [line.slice(0, i), line.slice(i + 1).trim()]; })); }
let env: Record<string, string>;
if (await envFile.exists()) env = parse(await envFile.text());
else {
  // Read only DATABASE_URL from the existing local configuration; never echo it.
  const mainConfig = await readFile('C:/Users/Felipe/Documents/Codes/Repositories/omnihub/.env', 'utf8');
  const match = /^DATABASE_URL=(.*)$/m.exec(mainConfig);
  if (!match?.[1]) throw new Error('Local PostgreSQL configuration unavailable.');
  const url = new URL(match[1].trim());
  if (!['127.0.0.1', 'localhost'].includes(url.hostname) || url.port !== '55432') throw new Error('Expected existing loopback PostgreSQL:55432.');
  url.pathname = '/omnihub_task006_dev';
  const testUrl = new URL(url); testUrl.pathname = '/omnihub_task006_test_db';
  env = parse(await readFile(resolve(root, '.env.example'), 'utf8'));
  Object.assign(env, { DATABASE_URL: url.toString(), TEST_DATABASE_URL: testUrl.toString(), POSTGRES_DB: 'omnihub_task006_dev', CONNECTIONS_ENABLED: 'true', HUB_HOST: 'localhost', MOCK_ERP_URL: 'http://127.0.0.1:3002', ERP_TARGETS_FILE: resolve(privateDir, 'erp-targets.json').replaceAll('\\', '/') });
  for (const key of ['JWT_SECRET', 'HUB_ADMIN_TOKEN', 'MOCK_ERP_ADMIN_TOKEN', 'ERP_WEBHOOK_SECRET']) env[key] = randomBytes(32).toString('base64url');
  for (const key of Object.keys(env)) if (/^MELI_|^CONNECTION_KEYS_FILE$/.test(key)) env[key] = '';
  await writeFile(resolve(root, '.env'), `${Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n')}\n`, { flag: 'wx' });
}
const dev = new URL(env.DATABASE_URL!), test = new URL(env.TEST_DATABASE_URL!);
if (dev.pathname !== '/omnihub_task006_dev' || test.pathname !== '/omnihub_task006_test_db' || dev.toString() === test.toString() || dev.hostname !== '127.0.0.1' || dev.port !== '55432' || test.host !== dev.host) throw new Error('Dedicated database guard refused setup.');
const adminUrl = new URL(dev); adminUrl.pathname = '/postgres';
const { client: admin } = createDatabase(adminUrl.toString(), 1);
try {
  for (const name of ['omnihub_task006_dev', 'omnihub_task006_test_db']) {
    const exists = await admin`SELECT datname FROM pg_database WHERE datname = ${name}`;
    if (!exists.length) await admin.unsafe(`CREATE DATABASE "${name}"`); // exact allowlist above
  }
} finally { await admin.end(); }
for (const databaseUrl of [dev.toString(), test.toString()]) {
  const c = createDatabase(databaseUrl);
  try { await migrate(c.db, { migrationsFolder: resolve(root, 'packages/database/drizzle') }); } finally { await c.client.end(); }
}
const { db, client } = createDatabase(dev.toString());
try {
  const accountFile = Bun.file(resolve(privateDir, 'synthetic-account.json'));
  const account = await accountFile.exists() ? await accountFile.json() as { email: string; password: string } : { email: 'task006@example.invalid', password: randomBytes(24).toString('base64url') };
  const auth = new AuthService(db, loadSecurityEnv(env));
  const [existing] = await db.select().from(users).where(eq(users.email, account.email));
  if (!existing) await auth.register({ ...account, name: 'Operação de demonstração' });
  const [owner] = await db.select().from(users).where(eq(users.email, account.email));
  const [workspace] = await db.select().from(workspaces).where(eq(workspaces.ownerId, owner!.id));
  if (!workspace) throw new Error('Synthetic workspace unavailable.');
  await db.update(workspaces).set({ name: 'Loja laboratório · TASK-006' }).where(eq(workspaces.id, workspace.id));
  const [destination] = await db.insert(erpDestinations).values({ workspaceId: workspace.id, configKey: 'TASK006-MOCK-ERP', endpointOrigin: 'http://127.0.0.1:3002', state: 'ACTIVE' }).onConflictDoNothing().returning();
  const target = destination ?? (await db.select().from(erpDestinations).where(and(eq(erpDestinations.workspaceId, workspace.id), eq(erpDestinations.configKey, 'TASK006-MOCK-ERP'))))[0];
  if (!target) throw new Error('Synthetic ERP not owned by this workspace.');
  let [shop] = await db.select().from(connections).where(and(eq(connections.workspaceId, workspace.id), eq(connections.name, 'Mercado Livre · laboratório')));
  if (!shop) {
    const id = Bun.randomUUIDv7();
    [shop] = await db.insert(connections).values({ id, workspaceId: workspace.id, name: 'Mercado Livre · laboratório', platform: 'MERCADO_LIVRE', transportMode: 'LOCAL_FIXTURE', externalAccountId: `local:${id}`, state: 'ACTIVE', credentialState: 'CONNECTED' }).returning();
  }
  for (const [sku, title, stock, price] of [['SKU-FONTE-600W', 'Fonte ATX 600W · laboratório', 20, 34990], ['SKU-SSD-NVME-1TB', 'SSD NVMe 1TB · laboratório', 30, 45990], ['SKU-MEM-DDR5-16GB', 'Memória DDR5 16GB · laboratório', 40, 27990]] as const) {
    await db.insert(products).values({ workspaceId: workspace.id, sku, title, currentStock: stock, safetyStock: 2, basePriceCents: price }).onConflictDoNothing();
  }
  const [product] = await db.select().from(products).where(and(eq(products.workspaceId, workspace.id), eq(products.sku, 'SKU-FONTE-600W')));
  await db.insert(spokeMappings).values({ workspaceId: workspace.id, connectionId: shop!.id, productId: product!.id, marketplace: 'MERCADO_LIVRE', externalItemId: 'MLB1234567890', syncEnabled: 'Y' }).onConflictDoNothing();
  await writeFile(resolve(privateDir, 'erp-targets.json'), JSON.stringify([{ workspaceId: workspace.id, erpDestinationId: target.id, configKey: target.configKey, url: 'http://127.0.0.1:3002', adminToken: env.MOCK_ERP_ADMIN_TOKEN, webhookSecret: env.ERP_WEBHOOK_SECRET }], null, 2));
  await writeFile(resolve(privateDir, 'synthetic-account.json'), JSON.stringify({ ...account, workspaceId: workspace.id, connectionId: shop!.id, erpDestinationId: target.id }, null, 2));
  const webEnv = Bun.file(resolve(root, 'apps/web-dashboard/.env'));
  if (!await webEnv.exists()) await writeFile(resolve(root, 'apps/web-dashboard/.env'), await readFile(resolve(root, 'apps/web-dashboard/.env.example'), 'utf8'), { flag: 'wx' });
  console.log(JSON.stringify({ configured: true, databases: ['omnihub_task006_dev', 'omnihub_task006_test_db'], syntheticOnly: true, credentialsFile: 'output/task-006/private/synthetic-account.json', existingBalancesPreserved: true, officialCredentialsRead: false }));
} finally { await client.end(); }
