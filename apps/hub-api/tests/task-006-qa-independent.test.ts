import { describe, expect, test } from 'bun:test';
import { canonicalOrders, erpDispatches, pipelineJobs } from '@omnihub/database';
import { inspectTransformations } from '@omnihub/marketplace-adapters';
import { eq } from 'drizzle-orm';
import { OperationsService } from '../src/services/operations.service';
import { InventoryService } from '../src/services/inventory.service';
import { jsonValue } from '../src/pipeline/compiler-pipeline';
import { databaseFixture, testDatabaseUrl } from './helpers';

describe.skipIf(!testDatabaseUrl)('QA Independente TASK-006 — Invariantes de Trace, Estoque e Isolamento', () => {
  const f = databaseFixture();

  test('[QA-006-01] Trace semântico: reservationState segue o ciclo de vida do pedido (NONE -> ACTIVE -> CONSUMED / RELEASED)', async () => {
    const p = await f.product(10, 2);
    const order = await f.storedOrder(p.sku);
    await f.db.update(canonicalOrders).set({ source: 'MERCADO_LIVRE', connectionId: f.workerContext.connectionId }).where(eq(canonicalOrders.id, order.id));
    const jobId = Bun.randomUUIDv7();
    f.trackProcessing(jobId);

    // 1. Sem pedido ligado -> reservationState: NONE, dispatchState: NOT_STARTED
    await f.db.insert(pipelineJobs).values({
      ...f.workerContext,
      id: jobId,
      externalOrderId: 'ext-unlinked',
      fingerprint: jobId,
      orderId: null,
      state: 'FAILED',
      rawSnapshot: { raw: true },
      canonicalSnapshot: null,
      erpSnapshot: null,
    });

    const ops = new OperationsService(f.db, f.context);
    const traceNone = await ops.trace(jobId);
    expect(traceNone.reservationState).toBe('NONE');
    expect(traceNone.dispatchState).toBe('NOT_STARTED');
    expect(traceNone.transformations).toEqual([]);

    // 2. Com pedido PAID e reserva ativa -> reservationState: ACTIVE
    await f.db.insert(erpDispatches).values({
      ...f.dispatchValues(order),
      state: 'EXHAUSTED',
      attempts: 3,
    });

    await f.db.update(pipelineJobs).set({
      orderId: order.id,
      canonicalSnapshot: jsonValue(order),
      erpSnapshot: f.dispatchValues(order).payload,
    }).where(eq(pipelineJobs.id, jobId));

    const traceActive = await ops.trace(jobId);
    expect(traceActive.reservationState).toBe('ACTIVE');
    expect(traceActive.dispatchState).toBe('EXHAUSTED');
    expect(traceActive.transformations.length).toBeGreaterThan(0);

    // 3. Faturamento/entrega -> reservationState: CONSUMED
    await f.db.update(canonicalOrders).set({ status: 'DELIVERED' }).where(eq(canonicalOrders.id, order.id));
    const traceConsumed = await ops.trace(jobId);
    expect(traceConsumed.reservationState).toBe('CONSUMED');

    // 4. Cancelamento -> reservationState: RELEASED
    await f.db.update(canonicalOrders).set({ status: 'CANCELLED' }).where(eq(canonicalOrders.id, order.id));
    const traceReleased = await ops.trace(jobId);
    expect(traceReleased.reservationState).toBe('RELEASED');
  });

  test('[QA-006-02] Isolamento de Estoque e Operações: outro workspace não acessa dados ou trace de terceiros', async () => {
    const foreignWorkspaceId = Bun.randomUUIDv7();
    const foreignContext = { workspaceId: foreignWorkspaceId, connectionId: null, erpDestinationId: null };
    const foreignOps = new OperationsService(f.db, foreignContext);
    const foreignInv = new InventoryService(f.db, foreignContext);

    // Produto no workspace do fixture
    await f.product(25, 5);

    // Tentativa de leitura do produto por outro workspace requer workspace válido no banco
    await expect(foreignInv.listInventory()).rejects.toThrow();

    // Tentativa de leitura de trace por outro workspace lança erro 404
    const jobId = Bun.randomUUIDv7();
    f.trackProcessing(jobId);
    await f.db.insert(pipelineJobs).values({
      ...f.workerContext,
      id: jobId,
      externalOrderId: 'foreign-test',
      fingerprint: jobId,
      state: 'COMPLETED',
      rawSnapshot: {},
      canonicalSnapshot: null,
      erpSnapshot: null,
    });

    await expect(foreignOps.trace(jobId)).rejects.toThrow();
  });

  test('[QA-006-03] Fidelidade de saldos: availableStock no servidor deduz segurança; availableAfter no ledger NÃO deduz', async () => {
    const inv = new InventoryService(f.db, f.context);
    const p = await f.product(50, 10); // current=50, safety=10, reserved=0 -> availableStock=40

    const initial = await inv.listInventory();
    const item = initial.data.find(i => i.sku === p.sku);
    expect(item).toBeDefined();
    expect(item!.currentStock).toBe(50);
    expect(item!.safetyStock).toBe(10);
    expect(item!.reservedStock).toBe(0);
    expect(item!.availableStock).toBe(40); // 50 - 0 - 10 = 40

    // Cria pedido válido e reserva 5 unidades
    const order = await f.storedOrder(p.sku);
    await inv.reserveStock(p.id, 5, order.id);

    const updated = await inv.listInventory();
    const updatedItem = updated.data.find(i => i.sku === p.sku);
    expect(updatedItem!.currentStock).toBe(50);
    expect(updatedItem!.reservedStock).toBe(5);
    expect(updatedItem!.availableStock).toBe(35); // 50 - 5 - 10 = 35

    // Ledger registra availableAfter: current_stock - reserved_stock = 50 - 5 = 45 (SEM descontar safety=10)
    const ledger = await inv.getLedger(p.sku);
    expect(ledger.data.length).toBeGreaterThan(0);
    const saleEntry = ledger.data.find(e => e.reason === 'SALE');
    expect(saleEntry).toBeDefined();
    expect(saleEntry!.delta).toBe(-5);
    expect(saleEntry!.availableAfter).toBe(45); // 45 != 35 (demonstra fidelidade semântica)
  });

  test('[QA-006-04] Transformações léxicas e mascaramento: descritores apontam somente para caminhos mascarados', () => {
    const canonical = {
      items: [{ sku: 'SKU-TEST', unitPriceCents: 1050 }],
      customer: { documentNumber: '12345678901' },
      shippingAddress: { postalCode: '59600000', state: 'RN' },
    };
    const erp = {
      itens_pedido: [{ codigo_sku: 'SKU-TEST', preco_unitario: 10.5 }],
      documento_cliente: '[redacted]',
      cep_entrega: '[redacted]',
      uf_entrega: '[redacted]',
    };

    const transformations = inspectTransformations('MERCADO_LIVRE', canonical, erp);
    expect(transformations.length).toBe(5); // money, document, postal, state, sku

    // Nenhum dado pessoal bruto aparece nos descritores
    for (const t of transformations) {
      expect(JSON.stringify(t)).not.toContain('12345678901');
      expect(JSON.stringify(t)).not.toContain('59600000');
    }

    // Pointers de ERP apontam para as chaves mascaradas
    const docTrans = transformations.find(t => t.id === 'document')!;
    expect(docTrans.paths.erp).toContain('/documento_cliente');

    const postalTrans = transformations.find(t => t.id === 'postal')!;
    expect(postalTrans.paths.erp).toContain('/cep_entrega');

    const stateTrans = transformations.find(t => t.id === 'state')!;
    expect(stateTrans.paths.erp).toContain('/uf_entrega');
  });
});
