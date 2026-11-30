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

  test('TASK-021: PUT /api/v1/erp/catalog/:sku é separado de pedidos/estoque físico, idempotente, monotônico e detecta conflito sem emitir ERP_SYNC', async () => {
    const webhookCalls: string[] = [];
    const app = createMockErp({
      adminToken,
      webhookSecret,
      hubWebhookUrl: 'http://hub.internal/api/webhooks/erp-stock/dest-21',
      warehouse: new Map([['SKU-PUB-21', 12]]),
      catalog: [],
      chaos: { minMs: 0, maxMs: 0, failureRate: 0, sequence: [] },
      transport: async (input) => {
        webhookCalls.push(String(input));
        return Response.json({ accepted: true });
      },
    });

    // 1) Criação idempotente de cadastro via PUT dedicado (não altera warehouse=12 nem emite webhook ERP_SYNC)
    const put1 = await app.handle(new Request('http://mock.local/api/v1/erp/catalog/SKU-PUB-21', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        idempotencyKey: 'idem-erp-pub-001',
        hubRevision: 2,
        title: 'Monitor 27 4K',
        basePriceCents: 189900,
        availableStockMirror: 10,
      }),
    }));
    expect(put1.status).toBe(201);
    const created = await put1.json() as { id: string; revision: number; remoteRevision: string; warehouseStock: number; hubAvailableMirror: number; idempotent: boolean };
    expect(created.id).toBe('ERP-SKU-PUB-21');
    expect(created.warehouseStock).toBe(12); // Estoque físico preservado!
    expect(created.hubAvailableMirror).toBe(10);
    expect(created.idempotent).toBe(false);
    expect(webhookCalls.length).toBe(0);

    // 2) Reenvio com mesma idempotencyKey retorna 200 idempotent=true sem incrementar revisão
    const putDup = await app.handle(new Request('http://mock.local/api/v1/erp/catalog/SKU-PUB-21', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        idempotencyKey: 'idem-erp-pub-001',
        hubRevision: 2,
        title: 'Monitor 27 4K',
        basePriceCents: 189900,
      }),
    }));
    expect(putDup.status).toBe(200);
    const dupBody = await putDup.json() as { revision: number; idempotent: boolean };
    expect(dupBody.revision).toBe(created.revision);
    expect(dupBody.idempotent).toBe(true);

    // 3) Revisão antiga do Hub (hubRevision=1 < 2) é rejeitada com 409 STALE_HUB_REVISION
    const putStale = await app.handle(new Request('http://mock.local/api/v1/erp/catalog/SKU-PUB-21', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        idempotencyKey: 'idem-erp-pub-stale',
        hubRevision: 1,
        title: 'Revisão Obsoleta',
        basePriceCents: 10000,
      }),
    }));
    expect(putStale.status).toBe(409);
    expect((await putStale.json() as { error: { code: string } }).error.code).toBe('STALE_HUB_REVISION');

    // 4) Alteração externa direta no ERP gera 409 ERP_REMOTE_CONFLICT quando expectedRemoteRevision diverge
    await app.handle(new Request('http://mock.local/api/v1/erp/catalog', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sku: 'SKU-PUB-21',
        title: 'Monitor Editado Externamente no ERP',
        basePriceCents: 199900,
      }),
    }));
    const putConflict = await app.handle(new Request('http://mock.local/api/v1/erp/catalog/SKU-PUB-21', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        idempotencyKey: 'idem-erp-pub-conflict',
        hubRevision: 3,
        expectedRemoteRevision: created.remoteRevision,
        title: 'Monitor 27 4K v3',
        basePriceCents: 185000,
      }),
    }));
    expect(putConflict.status).toBe(409);
    expect((await putConflict.json() as { error: { code: string } }).error.code).toBe('ERP_REMOTE_CONFLICT');
    expect(webhookCalls.length).toBe(0);
  });
});
