import { readFile } from 'node:fs/promises';
import { createDatabase, erpDestinations, products, workspaces } from '@omnihub/database';
import { and, asc, eq } from 'drizzle-orm';
import { approvedErpOrigin } from '../src/config/erp-target';
import type { ErpTargetBinding } from '../src/config/runtime';
import { HubError } from '../src/errors';
import { executeFencedErpReconciliation, inspectHubErpCoherence } from '../src/services/business-provisioning.service';

const args = process.argv.slice(2);
function flag(name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) throw new HubError(422, 'ERP_OPS_INVALID_ARGUMENT', `Valor obrigatório para ${name}.`);
  return value;
}
function required(name: string): string {
  const value = flag(name);
  if (!value) throw new HubError(422, 'ERP_OPS_MISSING_ARGUMENT', `Argumento obrigatório: ${name}.`);
  return value;
}

async function loadAllowedTarget(workspaceId: string, destinationId?: string): Promise<ErpTargetBinding> {
  const targetsPath = flag('--targets-file') ?? process.env.ERP_TARGETS_FILE ?? '';
  if (!targetsPath) throw new HubError(503, 'ERP_TARGETS_NOT_CONFIGURED', 'ERP_TARGETS_FILE não configurado no ambiente.');
  const raw: unknown = JSON.parse(await readFile(targetsPath, 'utf8'));
  if (!Array.isArray(raw)) throw new HubError(503, 'ERP_TARGETS_INVALID', 'ERP_TARGETS_FILE inválido.');
  const matches = (raw as ErpTargetBinding[]).filter(t => t.workspaceId === workspaceId && (!destinationId || t.erpDestinationId === destinationId));
  if (matches.length !== 1) {
    throw new HubError(404, 'ERP_TARGET_NOT_FOUND', 'Nenhum destino ERP inequívoco encontrado para o workspace informado.');
  }
  const target = matches[0]!;
  approvedErpOrigin(target.url);
  return target;
}

async function erpRequest<T>(target: ErpTargetBinding, path: string, body?: unknown, auth = true): Promise<T> {
  const response = await fetch(`${approvedErpOrigin(target.url)}${path}`, {
    method: body !== undefined ? 'POST' : 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
    headers: {
      Accept: 'application/json',
      ...(auth ? { Authorization: `Bearer ${target.adminToken}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) {
    let remoteCode = 'ERP_HTTP_ERROR';
    let remoteMessage = `Mock ERP respondeu HTTP ${response.status} em ${path}.`;
    try {
      const text = await response.text();
      if (text.length <= 4096) {
        const parsed = JSON.parse(text) as { error?: { code?: unknown; message?: unknown } };
        if (parsed?.error && typeof parsed.error.code === 'string' && /^[A-Z0-9_]{3,80}$/.test(parsed.error.code)) {
          remoteCode = parsed.error.code;
        }
        if (parsed?.error && typeof parsed.error.message === 'string' && parsed.error.message.length <= 300) {
          remoteMessage = parsed.error.message;
        }
      }
    } catch { /* Mantém código e mensagem genéricos sem ecoar corpo bruto. */ }
    const status = response.status === 409 ? 409 : response.status === 422 ? 422 : 503;
    throw new HubError(status, remoteCode, remoteMessage);
  }
  return await response.json() as T;
}

const action = required('--action');
const workspaceId = required('--workspace');
const destinationFilter = flag('--destination');

const { db, client } = createDatabase(process.env.DATABASE_URL, 2);
try {
  const [workspace] = await db.select().from(workspaces).where(and(eq(workspaces.id, workspaceId), eq(workspaces.kind, 'ACCOUNT')));
  if (!workspace) throw new HubError(404, 'WORKSPACE_NOT_FOUND', 'Workspace ACCOUNT não encontrado.');

  const [activeDest] = await db.select().from(erpDestinations).where(and(
    eq(erpDestinations.workspaceId, workspaceId),
    destinationFilter ? eq(erpDestinations.id, destinationFilter) : eq(erpDestinations.state, 'ACTIVE'),
  ));
  if (!activeDest) throw new HubError(404, 'ERP_DESTINATION_NOT_FOUND', 'Destino ERP ativo não encontrado no banco para este workspace.');

  const target = await loadAllowedTarget(workspaceId, activeDest.id);
  if (target.configKey !== activeDest.configKey || approvedErpOrigin(target.url) !== activeDest.endpointOrigin) {
    throw new HubError(409, 'ERP_DESTINATION_CONFIG_MISMATCH', 'Registro privado diverge do destino ERP persistido.');
  }

  if (action === 'inventory') {
    const [health, inv, catalog] = await Promise.all([
      erpRequest<{ status: string; mode: string; processedOrders: number }>(target, '/health', undefined, false),
      erpRequest<{ warehouse: Record<string, number> }>(target, '/api/v1/erp/inventory'),
      db.select().from(products).where(eq(products.workspaceId, workspaceId)).orderBy(asc(products.sku)),
    ]);
    console.log(JSON.stringify({
      workspaceId,
      erpDestinationId: target.erpDestinationId,
      configKey: target.configKey,
      endpointOrigin: activeDest.endpointOrigin,
      health,
      erpWarehouse: inv.warehouse,
      canonicalCatalog: catalog.map(p => ({
        id: p.id,
        sku: p.sku,
        currentStock: p.currentStock,
        reservedStock: p.reservedStock,
        safetyStock: p.safetyStock,
        availableStock: Math.max(0, p.currentStock - p.reservedStock - p.safetyStock),
      })),
    }, null, 2));
  } else if (action === 'orders') {
    const orders = await erpRequest<{
      data: { codigoPedido: string; protocoloErp: string; origemCanal: string; ufEntrega: string; valorTotal: number; itens: unknown[]; confirmedAt: string }[];
      adjustments: unknown[];
      chaos: unknown;
    }>(target, '/api/v1/erp/orders');
    console.log(JSON.stringify({
      workspaceId,
      erpDestinationId: target.erpDestinationId,
      configKey: target.configKey,
      processedOrders: orders.data.length,
      receipts: orders.data,
      adjustments: orders.adjustments,
      chaos: orders.chaos,
    }, null, 2));
  } else if (action === 'adjust') {
    const sku = required('--sku');
    const delta = Number(required('--delta'));
    if (!Number.isInteger(delta) || delta < 1 || delta > 2_147_483_647) {
      throw new HubError(422, 'INVALID_STOCK_QUANTITY', '--delta deve ser inteiro positivo.');
    }
    const movementId = flag('--movement-id') ?? crypto.randomUUID();
    const result = await erpRequest<Record<string, unknown>>(target, '/api/v1/erp/stock/adjust', { movementId, sku, delta });
    console.log(JSON.stringify({
      workspaceId,
      erpDestinationId: target.erpDestinationId,
      configKey: target.configKey,
      adjustment: result,
    }, null, 2));
  } else if (action === 'reconcile-check') {
    const [inv, orders] = await Promise.all([
      erpRequest<{ warehouse: Record<string, number> }>(target, '/api/v1/erp/inventory'),
      erpRequest<{ data: { codigoPedido: string; protocoloErp: string }[] }>(target, '/api/v1/erp/orders'),
    ]);
    const coherence = await inspectHubErpCoherence(db, workspaceId, target.erpDestinationId, inv.warehouse, orders.data);
    const { reconciliationPayload: _omit, ...publicReport } = coherence;
    console.log(JSON.stringify({ ...publicReport, configKey: target.configKey }, null, 2));
  } else if (action === 'reconcile') {
    if (!args.includes('--confirm-reconcile')) {
      throw new HubError(422, 'CONFIRMATION_REQUIRED', 'Passe --confirm-reconcile para alinhar o simulador em memória ao estado confirmado do Hub.');
    }
    const { result } = await executeFencedErpReconciliation(
      db,
      workspaceId,
      target.erpDestinationId,
      async (payload) => {
        const [inv, orders] = await Promise.all([
          erpRequest<{ warehouse: Record<string, number> }>(target, '/api/v1/erp/inventory'),
          erpRequest<{ data: { codigoPedido: string; protocoloErp: string }[] }>(target, '/api/v1/erp/orders'),
        ]);
        const before = await inspectHubErpCoherence(db, workspaceId, target.erpDestinationId, inv.warehouse, orders.data);
        const applied = await erpRequest<Record<string, unknown>>(target, '/api/v1/erp/reconcile', payload);
        return { previousCoherent: before.coherent, reconcileResult: applied };
      },
    );
    console.log(JSON.stringify({
      workspaceId,
      erpDestinationId: target.erpDestinationId,
      configKey: target.configKey,
      previousCoherent: result.previousCoherent,
      reconcileResult: result.reconcileResult,
    }, null, 2));
  } else {
    throw new HubError(422, 'ERP_OPS_UNKNOWN_ACTION', 'Ações suportadas: inventory, orders, adjust, reconcile-check, reconcile.');
  }
} catch (error) {
  const code = error instanceof HubError ? error.code : 'ERP_OPS_FAILED';
  const message = error instanceof HubError ? error.message : 'Falha ao executar operação no Mock ERP dedicado.';
  console.error(JSON.stringify({ error: { code, message } }));
  process.exitCode = 1;
} finally {
  await client.end();
}
