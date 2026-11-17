import { createDatabase, users, workspaces, connections, erpDestinations, products, spokeMappings } from '@omnihub/database';
import { and, eq } from 'drizzle-orm';
import { AuthService } from '../src/plugins/auth';
import { loadSecurityEnv } from '../src/config/security';

if (!process.argv.includes('--synthetic-demo') || new URL(process.env.DATABASE_URL ?? '').pathname !== '/omnihub_task015') throw new Error('Dedicated synthetic Docker database required.');
const file = '/run/provision/synthetic-account.json';
const account = await Bun.file(file).json() as { email: string; password: string; erpDestinationId: string; workspaceId?: string; connectionId?: string };
const { db, client } = createDatabase(process.env.DATABASE_URL!, 1);
try {
  const [owner] = await db.select().from(users).where(eq(users.email, account.email));
  if (!owner) await new AuthService(db, loadSecurityEnv()).register({ email: account.email, password: account.password, name: 'Demonstração sintética TASK-015' });
  const [user] = await db.select().from(users).where(eq(users.email, account.email));
  const [workspace] = await db.select().from(workspaces).where(eq(workspaces.ownerId, user!.id));
  if (!workspace || (account.workspaceId && account.workspaceId !== workspace.id)) throw new Error('Fixture workspace mismatch.');
  await db.insert(erpDestinations).values({ id: account.erpDestinationId, workspaceId: workspace.id, configKey: 'TASK015-MOCK', endpointOrigin: 'http://mock-erp:3002', state: 'ACTIVE' }).onConflictDoNothing();
  const [destination] = await db.select().from(erpDestinations).where(and(eq(erpDestinations.id, account.erpDestinationId), eq(erpDestinations.workspaceId, workspace.id), eq(erpDestinations.configKey, 'TASK015-MOCK'), eq(erpDestinations.endpointOrigin, 'http://mock-erp:3002')));
  if (!destination) throw new Error('Fixture destination mismatch.');
  let [shop] = await db.select().from(connections).where(and(eq(connections.workspaceId, workspace.id), eq(connections.name, 'Mercado Livre · Docker sintético')));
  if (!shop) { const id = Bun.randomUUIDv7(); [shop] = await db.insert(connections).values({ id, workspaceId: workspace.id, name: 'Mercado Livre · Docker sintético', platform: 'MERCADO_LIVRE', transportMode: 'LOCAL_FIXTURE', externalAccountId: `local:${id}`, state: 'ACTIVE', credentialState: 'CONNECTED' }).returning(); }
  for (const [sku, stock, price] of [['SKU-FONTE-600W',20,34990], ['SKU-SSD-NVME-1TB',30,45990], ['SKU-MEM-DDR5-16GB',40,27990]] as const) await db.insert(products).values({ workspaceId: workspace.id, sku, title: `${sku} · sintético`, currentStock: stock, safetyStock: 2, basePriceCents: price }).onConflictDoNothing();
  const [product] = await db.select().from(products).where(and(eq(products.workspaceId, workspace.id), eq(products.sku, 'SKU-FONTE-600W')));
  await db.insert(spokeMappings).values({ workspaceId: workspace.id, connectionId: shop!.id, productId: product!.id, marketplace: 'MERCADO_LIVRE', externalItemId: 'MLB1234567890', syncEnabled: 'Y' }).onConflictDoNothing();
  const targets = [{ workspaceId: workspace.id, erpDestinationId: destination.id, configKey: destination.configKey, url: 'http://mock-erp:3002', adminToken: process.env.MOCK_ERP_ADMIN_TOKEN, webhookSecret: process.env.ERP_WEBHOOK_SECRET }];
  const existing: unknown = await Bun.file('/run/provision/erp-targets.json').json();
  if (JSON.stringify(existing) !== '[]' && JSON.stringify(existing) !== JSON.stringify(targets)) throw new Error('Refusing to replace operator targets.');
  await Bun.write('/run/provision/erp-targets.json', JSON.stringify(targets));
  await Bun.write(file, JSON.stringify({ ...account, workspaceId: workspace.id, connectionId: shop!.id }, null, 2));
  console.log(JSON.stringify({ event: 'synthetic_fixture_ready', balancesPreserved: true, officialCredentialsRead: false, next: 'restart app to load operator targets' }));
} finally { await client.end(); }
