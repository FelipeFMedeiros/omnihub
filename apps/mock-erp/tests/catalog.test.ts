import { describe, expect, test } from 'bun:test';
import { createMockErp } from '../src/app';

const adminToken = 'mock-erp-catalog-admin-token-min-32-chars!!';
const webhookSecret = 'mock-erp-catalog-webhook-secret-min-32-chars';

describe('TASK-020 — API de catálogo mínimo do Mock ERP', () => {
  test('lista e cadastra itens de catálogo em memória sem disparar ERP_SYNC automático', async () => {
    const webhookCalls: string[] = [];
    const app = createMockErp({
      adminToken,
      webhookSecret,
      hubWebhookUrl: 'http://hub.internal/api/webhooks/erp-stock/dest-1',
      warehouse: new Map(),
      catalog: [],
      chaos: { minMs: 0, maxMs: 0, failureRate: 0, sequence: [] },
      transport: async (input) => {
        webhookCalls.push(String(input));
        return Response.json({ accepted: true });
      },
    });

    const health = await (await app.handle(new Request('http://mock.local/health'))).json() as {
      status: string;
      mode: string;
      instanceStartedAt: string;
      catalogCount: number;
    };
    expect(health.status).toBe('ok');
    expect(health.mode).toBe('in_memory_simulator');
    expect(health.catalogCount).toBe(0);
    expect(typeof health.instanceStartedAt).toBe('string');

    const createRes = await app.handle(new Request('http://mock.local/api/v1/erp/catalog', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sku: 'SKU-ERP-TEST-01',
        title: 'Teclado Mecânico ERP',
        basePriceCents: 29990,
        warehouseStock: 15,
        variantGroup: 'Switch',
        variantLabel: 'Marrom',
      }),
    }));
    expect(createRes.status).toBe(201);
    const created = await createRes.json() as { sku: string; revision: number; warehouseStock: number };
    expect(created.sku).toBe('SKU-ERP-TEST-01');
    expect(created.revision).toBe(1);
    expect(created.warehouseStock).toBe(15);

    // Atualiza mesmo SKU -> 200 e revision++
    const updateRes = await app.handle(new Request('http://mock.local/api/v1/erp/catalog', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sku: 'SKU-ERP-TEST-01',
        title: 'Teclado Mecânico ERP v2',
        basePriceCents: 31990,
        warehouseStock: 20,
      }),
    }));
    expect(updateRes.status).toBe(200);
    const updated = await updateRes.json() as { revision: number; warehouseStock: number };
    expect(updated.revision).toBe(2);
    expect(updated.warehouseStock).toBe(20);

    // Nenhum webhook ERP_SYNC deve ter sido disparado ao cadastrar catálogo
    expect(webhookCalls.length).toBe(0);

    // Paginação e busca
    const listRes = await app.handle(new Request('http://mock.local/api/v1/erp/catalog?limit=10&offset=0&q=mecanico', {
      headers: { Authorization: `Bearer ${adminToken}` },
    }));
    expect(listRes.status).toBe(200);
    const list = await listRes.json() as { data: unknown[]; paging: { total: number; hasMore: boolean } };
    expect(list.paging.total).toBe(0); // 'mecanico' sem acento não casa 'Mecânico'

    const listMatch = await (await app.handle(new Request('http://mock.local/api/v1/erp/catalog?limit=10&offset=0&q=SKU-ERP', {
      headers: { Authorization: `Bearer ${adminToken}` },
    }))).json() as { data: Array<{ sku: string; warehouseStock: number }>; paging: { total: number } };
    expect(listMatch.paging.total).toBe(1);
    expect(listMatch.data[0]?.warehouseStock).toBe(20);
  });
});
