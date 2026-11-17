import { describe, expect, test } from 'bun:test';
import { canonicalOrders, erpDispatches, pipelineJobs } from '@omnihub/database';
import { inspectTransformations } from '@omnihub/marketplace-adapters';
import { eq } from 'drizzle-orm';
import { OperationsService } from '../src/services/operations.service';
import { jsonValue } from '../src/pipeline/compiler-pipeline';
import { createApp } from '../src/app';
import { loadSecurityEnv } from '../src/config/security';
import { databaseFixture, testDatabaseUrl } from './helpers';

test('transformation metadata belongs to the adapter; absent canonical snapshots publish no claims', () => {
  expect(inspectTransformations('MERCADO_LIVRE', null, null)).toEqual([]);
  expect(inspectTransformations('AMAZON', { items: [] }, null)).toEqual([]);
  const metadata = inspectTransformations('MERCADO_LIVRE', { items: [{ sku: 'CANONICAL' }] }, null);
  expect(metadata.map(m => m.id)).toEqual(['money', 'document', 'postal', 'state', 'sku']);
  expect(metadata.every(m => m.paths.erp.length === 0)).toBe(true);
  expect(metadata.find(m => m.id === 'sku')!.paths.canonical).toEqual(['/items/0/sku']);
});
describe.skipIf(!testDatabaseUrl)('TASK-006 trace reservation semantics', () => {
  const f = databaseFixture();
  test('browser can read Retry-After from cross-origin rate-limit responses', async () => {
    const origin = 'http://localhost:5173';
    const app = createApp({ db: f.db, corsOrigins: [origin], security: loadSecurityEnv({ PUBLIC_HUB_URL: 'http://localhost', CORS_ORIGINS: origin, JWT_SECRET: 'task006-private-test-secret-'.repeat(3), CLOUDFLARE_TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA' }) });
    let response: Response | undefined;
    for (let i = 0; i < 11; i++) response = await app.handle(new Request('http://localhost/api/auth/login', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: '{}' }));
    expect(response!.status).toBe(429); expect(Number(response!.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(response!.headers.get('Access-Control-Expose-Headers')?.toLowerCase()).toContain('retry-after');
  });
  test('exhausted ERP keeps ACTIVE reservation; trace snapshots stay historical after fulfillment', async () => {
    const p = await f.product(), order = { ...await f.storedOrder(p.sku), source: 'MERCADO_LIVRE' as const }, id = Bun.randomUUIDv7(); f.trackProcessing(id);
    await f.db.update(canonicalOrders).set({ source: order.source, connectionId: f.workerContext.connectionId }).where(eq(canonicalOrders.id, order.id));
    await f.db.insert(erpDispatches).values({ ...f.dispatchValues(order), state: 'EXHAUSTED', attempts: 3 });
    await f.db.insert(pipelineJobs).values({ ...f.workerContext, id, externalOrderId: order.externalOrderId, fingerprint: id, orderId: order.id, state: 'FAILED', rawSnapshot: { order: { id: order.externalOrderId } }, canonicalSnapshot: jsonValue(order), erpSnapshot: f.dispatchValues(order).payload });
    const ops = new OperationsService(f.db, f.context), before = await ops.trace(id);
    expect(before.reservationState).toBe('ACTIVE'); expect(before.dispatchState).toBe('EXHAUSTED'); expect(before.transformations).toHaveLength(5);
    expect(JSON.stringify(before.snapshots)).not.toContain(order.customer.documentNumber);
    await f.db.update(canonicalOrders).set({ status: 'INVOICED' }).where(eq(canonicalOrders.id, order.id));
    const after = await ops.trace(id);
    expect(after.reservationState).toBe('CONSUMED'); expect(after.snapshots).toEqual(before.snapshots);
  });
});
