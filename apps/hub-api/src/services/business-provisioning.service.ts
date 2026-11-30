import {
  canonicalOrders,
  connectionCredentials,
  connections,
  erpDestinations,
  erpDispatches,
  inventoryLedger,
  pipelineJobs,
  products,
  users,
  workspaces,
  type Database,
} from '@omnihub/database';
import { decodeLegacyErpOrder, hashLegacyErpOrder } from '@omnihub/marketplace-adapters';
import { and, asc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { approvedErpOrigin } from '../config/erp-target';
import { validateTargetBindings, type ErpTargetBinding } from '../config/runtime';
import { HubError } from '../errors';
import { inTransaction, type Transaction } from './transaction';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_INTEGER = 2_147_483_647;

export const DEFAULT_TASK018_SCENARIO = {
  product: {
    sku: 'SKU-MELI-TESTE-01',
    title: 'Item de Teste Omnihub - Não Ofertar',
    basePriceCents: 1000,
    initialStock: 5,
    safetyStock: 0,
  },
  erp: {
    configKey: 'MELI-DEDICATED-MOCK',
    endpointOrigin: 'http://mock-erp-meli:3002',
    chaos: { minMs: 0, maxMs: 0, failureRate: 0 },
  },
} as const;

export interface BusinessProductSpec {
  readonly sku: string;
  readonly title: string;
  readonly basePriceCents: number;
  readonly initialStock: number;
  readonly safetyStock: number;
}

export interface BusinessProvisionInput {
  readonly workspaceId: string;
  readonly verifiedOwnerId: string;
  readonly connectionId: string;
  readonly expectedSellerId: string;
  readonly erpDestinationId: string;
  readonly erpConfigKey?: string;
  readonly erpEndpointOrigin?: string;
  readonly allowedErpOrigins?: string;
  readonly product?: Partial<BusinessProductSpec>;
  /** Exclusivo para testes sintéticos isolados sem grant externo. Padrão: false. */
  readonly allowLocalFixtureForTesting?: boolean;
}

export interface SanitizedProvisionSummary {
  readonly mode: 'DRY_RUN' | 'APPLY';
  readonly workspaceId: string;
  readonly verifiedOwnerId: string;
  readonly connectionId: string;
  readonly transportMode: 'OFFICIAL_TEST_USER' | 'LOCAL_FIXTURE';
  readonly credentialCustodyVerified: boolean;
  readonly productAction: 'CREATE' | 'PRESERVE_EXISTING';
  readonly erpAction: 'CREATE' | 'PRESERVE_EXISTING';
  readonly balancesPreserved: boolean;
  readonly product: {
    readonly id: string | null;
    readonly sku: string;
    readonly title: string;
    readonly basePriceCents: number;
    readonly currentStock: number;
    readonly reservedStock: number;
    readonly safetyStock: number;
    readonly availableStock: number;
    readonly ledgerEntriesCount: number;
  };
  readonly erpDestination: {
    readonly id: string;
    readonly configKey: string;
    readonly endpointOrigin: string;
    readonly state: 'ACTIVE';
    readonly expectedInitialWarehouse: Readonly<Record<string, number>>;
    readonly chaosProfile: { readonly minMs: number; readonly maxMs: number; readonly failureRate: number };
  };
}

function assertUuid(value: string, label: string) {
  if (!UUID_PATTERN.test(value)) {
    throw new HubError(422, 'PROVISION_INVALID_IDENTIFIER', `Identificador UUID inválido para ${label}.`);
  }
}

function normalizeSpec(input: BusinessProvisionInput) {
  assertUuid(input.workspaceId, 'workspaceId');
  assertUuid(input.verifiedOwnerId, 'verifiedOwnerId');
  assertUuid(input.connectionId, 'connectionId');
  assertUuid(input.erpDestinationId, 'erpDestinationId');

  const product: BusinessProductSpec = {
    sku: input.product?.sku ?? DEFAULT_TASK018_SCENARIO.product.sku,
    title: input.product?.title ?? DEFAULT_TASK018_SCENARIO.product.title,
    basePriceCents: input.product?.basePriceCents ?? DEFAULT_TASK018_SCENARIO.product.basePriceCents,
    initialStock: input.product?.initialStock ?? DEFAULT_TASK018_SCENARIO.product.initialStock,
    safetyStock: input.product?.safetyStock ?? DEFAULT_TASK018_SCENARIO.product.safetyStock,
  };

  if (!product.sku.trim() || product.sku !== product.sku.trim() || product.sku.length > 100) {
    throw new HubError(422, 'PROVISION_INVALID_PRODUCT', 'SKU canônico deve ter entre 1 e 100 caracteres, sem espaços laterais.');
  }
  if (!product.title.trim() || product.title !== product.title.trim() || product.title.length > 500) {
    throw new HubError(422, 'PROVISION_INVALID_PRODUCT', 'Título canônico inválido.');
  }
  if (!Number.isInteger(product.basePriceCents) || product.basePriceCents <= 0 || product.basePriceCents > MAX_INTEGER) {
    throw new HubError(422, 'PROVISION_INVALID_PRODUCT', 'Preço base deve ser inteiro positivo em centavos.');
  }
  if (!Number.isInteger(product.initialStock) || product.initialStock < 1 || product.initialStock > MAX_INTEGER) {
    throw new HubError(422, 'PROVISION_INVALID_PRODUCT', 'Estoque físico inicial deve ser inteiro positivo.');
  }
  if (!Number.isInteger(product.safetyStock) || product.safetyStock < 0 || product.safetyStock >= product.initialStock) {
    throw new HubError(422, 'PROVISION_INVALID_PRODUCT', 'Estoque de segurança deve ser inteiro não negativo menor que o saldo inicial.');
  }

  const rawConfigKey = input.erpConfigKey ?? DEFAULT_TASK018_SCENARIO.erp.configKey;
  if (!rawConfigKey.trim() || rawConfigKey !== rawConfigKey.trim() || rawConfigKey.length < 3 || rawConfigKey.length > 120) {
    throw new HubError(422, 'PROVISION_INVALID_ERP', 'configKey do ERP dedicado inválida.');
  }
  const rawOrigin = input.erpEndpointOrigin ?? DEFAULT_TASK018_SCENARIO.erp.endpointOrigin;
  let endpointOrigin: string;
  try {
    endpointOrigin = approvedErpOrigin(rawOrigin, input.allowedErpOrigins);
  } catch {
    throw new HubError(422, 'PROVISION_INVALID_ERP', 'Origem do ERP dedicado não está autorizada pela configuração do operador.');
  }
  // Bloqueio estrutural contra compartilhamento do Mock ERP da demonstração sintética.
  if (rawConfigKey === 'TASK015-MOCK' || endpointOrigin === 'http://mock-erp:3002') {
    throw new HubError(409, 'PROVISION_DEMO_ERP_FORBIDDEN', 'Proibido compartilhar o Mock ERP da demonstração sintética com outro negócio.');
  }
  if (!input.expectedSellerId.trim()) {
    throw new HubError(422, 'PROVISION_INVALID_IDENTIFIER', 'expectedSellerId explícito é obrigatório.');
  }
  if (!input.allowLocalFixtureForTesting && !/^[1-9][0-9]*$/.test(input.expectedSellerId)) {
    throw new HubError(422, 'PROVISION_INVALID_IDENTIFIER', 'expectedSellerId oficial deve ser numérico positivo.');
  }

  return { product, erpConfigKey: rawConfigKey, endpointOrigin };
}

async function executeProvisioning(db: Database, input: BusinessProvisionInput, apply: boolean): Promise<SanitizedProvisionSummary> {
  const { product: spec, erpConfigKey, endpointOrigin } = normalizeSpec(input);

  return inTransaction(db, async (tx): Promise<SanitizedProvisionSummary> => {
    const [workspace] = await tx.select().from(workspaces).where(eq(workspaces.id, input.workspaceId)).for(apply ? 'update' : 'share');
    if (!workspace) throw new HubError(404, 'PROVISION_WORKSPACE_NOT_FOUND', 'Workspace alvo não encontrado.');
    if (workspace.kind !== 'ACCOUNT' || !workspace.ownerId) {
      throw new HubError(409, 'PROVISION_LEGACY_FORBIDDEN', 'Proibido provisionar ou reivindicar workspace legado fechado.');
    }
    if (workspace.ownerId !== input.verifiedOwnerId) {
      throw new HubError(409, 'PROVISION_OWNER_MISMATCH', 'Proprietário do workspace diverge do usuário verificado.');
    }
    const [owner] = await tx.select({ id: users.id }).from(users).where(eq(users.id, input.verifiedOwnerId));
    if (!owner) throw new HubError(404, 'PROVISION_OWNER_NOT_FOUND', 'Usuário proprietário não encontrado.');

    const [connection] = await tx.select().from(connections)
      .where(and(eq(connections.workspaceId, input.workspaceId), eq(connections.id, input.connectionId)))
      .for(apply ? 'update' : 'share');
    if (!connection) throw new HubError(404, 'PROVISION_CONNECTION_NOT_FOUND', 'Conexão não pertence ao workspace informado.');
    if (connection.platform !== 'MERCADO_LIVRE' || connection.state !== 'ACTIVE' || connection.credentialState !== 'CONNECTED') {
      throw new HubError(409, 'PROVISION_CONNECTION_INACTIVE', 'A conexão Mercado Livre precisa estar ACTIVE e CONNECTED.');
    }
    if (!input.allowLocalFixtureForTesting && connection.transportMode !== 'OFFICIAL_TEST_USER') {
      throw new HubError(409, 'PROVISION_TRANSPORT_MISMATCH', 'Provisionamento oficial exige conexão OFFICIAL_TEST_USER.');
    }
    if (connection.externalAccountId !== input.expectedSellerId) {
      throw new HubError(409, 'PROVISION_SELLER_MISMATCH', 'Identidade externa da conexão diverge do vendedor esperado.');
    }

    let credentialCustodyVerified = false;
    if (connection.transportMode === 'OFFICIAL_TEST_USER') {
      // Verifica somente metadados da custódia criptografada, sem abrir envelope nem rotacionar token.
      const [stored] = await tx.select({
        connectionId: connectionCredentials.connectionId,
        phase: connectionCredentials.phase,
      }).from(connectionCredentials).where(and(
        eq(connectionCredentials.workspaceId, input.workspaceId),
        eq(connectionCredentials.connectionId, input.connectionId),
      ));
      if (!stored || stored.phase !== 'READY') {
        throw new HubError(409, 'PROVISION_CREDENTIALS_MISSING', 'Custódia criptografada READY não encontrada para a conexão oficial.');
      }
      credentialCustodyVerified = true;
    }

    const conflictingDestinations = await tx.select().from(erpDestinations).where(or(
      eq(erpDestinations.id, input.erpDestinationId),
      eq(erpDestinations.configKey, erpConfigKey),
      eq(erpDestinations.endpointOrigin, endpointOrigin),
    ));
    if (conflictingDestinations.some(d => d.workspaceId !== input.workspaceId)) {
      throw new HubError(409, 'PROVISION_ERP_CONFLICT', 'Identidade, configKey ou endpoint do ERP já pertence a outro negócio.');
    }

    const workspaceDestinations = await tx.select().from(erpDestinations).where(eq(erpDestinations.workspaceId, input.workspaceId));
    let erpAction: 'CREATE' | 'PRESERVE_EXISTING' = 'CREATE';
    if (workspaceDestinations.length > 0) {
      if (
        workspaceDestinations.length !== 1 ||
        workspaceDestinations[0]!.id !== input.erpDestinationId ||
        workspaceDestinations[0]!.configKey !== erpConfigKey ||
        workspaceDestinations[0]!.endpointOrigin !== endpointOrigin ||
        workspaceDestinations[0]!.state !== 'ACTIVE'
      ) {
        throw new HubError(409, 'PROVISION_ERP_CONFLICT', 'O negócio já possui destino ERP divergente configurado.');
      }
      erpAction = 'PRESERVE_EXISTING';
    }

    const workspaceProducts = await tx.select().from(products).where(eq(products.workspaceId, input.workspaceId)).orderBy(asc(products.sku));
    if (workspaceProducts.some(p => p.sku !== spec.sku)) {
      throw new HubError(409, 'PROVISION_CATALOG_CONFLICT', 'O negócio já possui produtos diferentes do cenário esperado.');
    }

    const existingProduct = workspaceProducts.find(p => p.sku === spec.sku);
    let productAction: 'CREATE' | 'PRESERVE_EXISTING' = 'CREATE';
    let finalProductId: string | null = existingProduct?.id ?? null;
    let currentStock: number = spec.initialStock;
    let reservedStock = 0;
    let safetyStock: number = spec.safetyStock;
    let ledgerEntriesCount = 1;

    if (existingProduct) {
      if (
        existingProduct.title !== spec.title ||
        existingProduct.basePriceCents !== spec.basePriceCents ||
        existingProduct.safetyStock !== spec.safetyStock
      ) {
        throw new HubError(409, 'PROVISION_PRODUCT_CONFIG_MISMATCH', 'Produto existente possui título, preço base ou estoque de segurança divergentes.');
      }
      const ledgerRows = await tx.select({ id: inventoryLedger.id }).from(inventoryLedger)
        .where(and(eq(inventoryLedger.workspaceId, input.workspaceId), eq(inventoryLedger.productId, existingProduct.id)));
      if (ledgerRows.length === 0) {
        throw new HubError(409, 'PROVISION_AUDIT_LEDGER_MISSING', 'Produto existente sem trilha de auditoria no inventory_ledger.');
      }
      productAction = 'PRESERVE_EXISTING';
      currentStock = existingProduct.currentStock;
      reservedStock = existingProduct.reservedStock;
      safetyStock = existingProduct.safetyStock;
      ledgerEntriesCount = ledgerRows.length;
    }

    if (apply) {
      if (erpAction === 'CREATE') {
        await tx.insert(erpDestinations).values({
          id: input.erpDestinationId,
          workspaceId: input.workspaceId,
          configKey: erpConfigKey,
          endpointOrigin,
          state: 'ACTIVE',
        });
      }
      if (productAction === 'CREATE') {
        const [inserted] = await tx.insert(products).values({
          workspaceId: input.workspaceId,
          sku: spec.sku,
          title: spec.title,
          basePriceCents: spec.basePriceCents,
          currentStock: spec.initialStock,
          reservedStock: 0,
          safetyStock: spec.safetyStock,
        }).returning();
        if (!inserted) throw new Error('Falha ao inserir produto canônico.');
        finalProductId = inserted.id;
        await tx.insert(inventoryLedger).values({
          workspaceId: input.workspaceId,
          erpDestinationId: input.erpDestinationId,
          productId: inserted.id,
          orderId: null,
          delta: spec.initialStock,
          reason: 'MANUAL_ADJUST',
          availableAfter: spec.initialStock,
        });
      }
    }

    return {
      mode: apply ? 'APPLY' : 'DRY_RUN',
      workspaceId: input.workspaceId,
      verifiedOwnerId: input.verifiedOwnerId,
      connectionId: input.connectionId,
      transportMode: connection.transportMode,
      credentialCustodyVerified,
      productAction,
      erpAction,
      balancesPreserved: productAction === 'PRESERVE_EXISTING',
      product: {
        id: finalProductId,
        sku: spec.sku,
        title: spec.title,
        basePriceCents: spec.basePriceCents,
        currentStock,
        reservedStock,
        safetyStock,
        availableStock: Math.max(0, currentStock - reservedStock - safetyStock),
        ledgerEntriesCount,
      },
      erpDestination: {
        id: input.erpDestinationId,
        configKey: erpConfigKey,
        endpointOrigin,
        state: 'ACTIVE',
        expectedInitialWarehouse: { [spec.sku]: spec.initialStock },
        chaosProfile: DEFAULT_TASK018_SCENARIO.erp.chaos,
      },
    };
  });
}

export function planBusinessProvisioning(db: Database, input: BusinessProvisionInput): Promise<SanitizedProvisionSummary> {
  return executeProvisioning(db, input, false);
}

export function applyBusinessProvisioning(db: Database, input: BusinessProvisionInput): Promise<SanitizedProvisionSummary> {
  return executeProvisioning(db, input, true);
}

function parseExistingTargets(raw: unknown): ErpTargetBinding[] {
  if (!Array.isArray(raw)) throw new HubError(422, 'ERP_TARGETS_INVALID', 'ERP_TARGETS_FILE deve conter um array JSON.');
  const fields = ['workspaceId', 'erpDestinationId', 'configKey', 'url', 'adminToken', 'webhookSecret'] as const;
  return raw.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new HubError(422, 'ERP_TARGETS_INVALID', 'Entrada inválida em ERP_TARGETS_FILE.');
    }
    const record = entry as Record<string, unknown>;
    for (const key of fields) {
      if (typeof record[key] !== 'string' || !(record[key] as string).trim()) {
        throw new HubError(422, 'ERP_TARGETS_INVALID', `Campo obrigatório ausente em ERP_TARGETS_FILE: ${key}.`);
      }
    }
    return {
      workspaceId: record.workspaceId as string,
      erpDestinationId: record.erpDestinationId as string,
      configKey: record.configKey as string,
      url: record.url as string,
      adminToken: record.adminToken as string,
      webhookSecret: record.webhookSecret as string,
    };
  });
}

export function mergeAllowedOriginsSetting(currentValue: string | undefined, requiredOrigin: string): { changed: boolean; value: string } {
  const existing = (currentValue ?? '').split(',').map(item => item.trim()).filter(Boolean);
  const candidate = approvedErpOrigin(requiredOrigin, [...existing, requiredOrigin].join(','));
  if (existing.includes(candidate)) {
    return { changed: false, value: existing.join(',') };
  }
  return { changed: true, value: [...existing, candidate].join(',') };
}

/** Inclui destino dedicado preservando integralmente os destinos existentes de outros negócios. */
export function mergeErpTargetRegistry(
  existingRaw: unknown,
  candidate: ErpTargetBinding,
  allowedOrigins: string,
): { changed: boolean; targets: ErpTargetBinding[]; preservedOtherCount: number } {
  if (candidate.configKey === 'TASK015-MOCK' || candidate.url === 'http://mock-erp:3002') {
    throw new HubError(409, 'PROVISION_DEMO_ERP_FORBIDDEN', 'Proibido reutilizar o destino da demonstração sintética.');
  }
  const existing = parseExistingTargets(existingRaw);
  const candidateOrigin = approvedErpOrigin(candidate.url, allowedOrigins);
  const normalizedCandidate: ErpTargetBinding = { ...candidate, url: candidateOrigin };

  const colliding = existing.filter((item) => {
    const itemOrigin = approvedErpOrigin(item.url, allowedOrigins);
    return (
      item.workspaceId === normalizedCandidate.workspaceId ||
      item.erpDestinationId === normalizedCandidate.erpDestinationId ||
      item.configKey === normalizedCandidate.configKey ||
      itemOrigin === candidateOrigin ||
      item.webhookSecret === normalizedCandidate.webhookSecret ||
      item.adminToken === normalizedCandidate.adminToken
    );
  });

  if (colliding.length > 1) {
    throw new HubError(409, 'ERP_TARGETS_CONFLICT', 'Múltiplas entradas conflitantes em ERP_TARGETS_FILE.');
  }
  if (colliding.length === 1) {
    const match = colliding[0]!;
    const matchOrigin = approvedErpOrigin(match.url, allowedOrigins);
    if (
      match.workspaceId !== normalizedCandidate.workspaceId ||
      match.erpDestinationId !== normalizedCandidate.erpDestinationId ||
      match.configKey !== normalizedCandidate.configKey ||
      matchOrigin !== candidateOrigin ||
      match.adminToken !== normalizedCandidate.adminToken ||
      match.webhookSecret !== normalizedCandidate.webhookSecret
    ) {
      throw new HubError(409, 'ERP_TARGETS_CONFLICT', 'Destino existente em ERP_TARGETS_FILE diverge da configuração esperada.');
    }
    validateTargetBindings(existing, allowedOrigins);
    return { changed: false, targets: existing, preservedOtherCount: existing.length - 1 };
  }

  const merged = [...existing, normalizedCandidate];
  try {
    validateTargetBindings(merged, allowedOrigins);
  } catch {
    throw new HubError(409, 'ERP_TARGETS_CONFLICT', 'Validação de exclusividade de endpoints/segredos falhou em ERP_TARGETS_FILE.');
  }
  return { changed: true, targets: merged, preservedOtherCount: existing.length };
}

export interface ErpReconciliationReceipt {
  readonly codigoPedido: string;
  readonly digest: string;
  readonly protocoloErp: string;
  readonly origemCanal: string;
  readonly ufEntrega: string | null;
  readonly valorTotal: number;
  readonly itens: readonly { codigo_sku: string; quantidade: number; preco_unitario: number }[];
  readonly confirmedAt: string;
}

export interface ErpReconciliationAdjustment {
  readonly movementId: string;
  readonly sku: string;
  readonly delta: number;
  readonly balance: number;
}

export interface ErpReconciliationFencing {
  readonly token: string;
  readonly epoch: number;
  readonly expiresAt: string;
}

export interface ErpReconciliationPayload {
  readonly warehouse: Readonly<Record<string, number>>;
  readonly receipts: readonly ErpReconciliationReceipt[];
  readonly adjustments: readonly ErpReconciliationAdjustment[];
  readonly fencing?: ErpReconciliationFencing;
}

export interface WorkspaceReconcileActivity {
  readonly reservedUnits: number;
  readonly openOrdersCount: number;
  readonly activeJobsCount: number;
  readonly pendingOrUnfinalizedDispatchesCount: number;
  readonly activeReconcileLease: boolean;
}

export interface HubErpCoherenceReport {
  readonly coherent: boolean;
  readonly quiescent: boolean;
  readonly activeWork: WorkspaceReconcileActivity;
  readonly workspaceId: string;
  readonly erpDestinationId: string;
  readonly products: readonly {
    readonly sku: string;
    readonly hubPhysicalStock: number;
    readonly hubReservedStock: number;
    readonly hubSafetyStock: number;
    readonly hubAvailableStock: number;
    readonly erpWarehouseStock: number | null;
    readonly matches: boolean;
  }[];
  readonly unexpectedWarehouseSkus: readonly string[];
  readonly confirmedDispatchesCount: number;
  readonly missingErpReceiptsCount: number;
  readonly unexpectedErpReceiptsCount: number;
  readonly erpSyncAdjustmentsCount: number;
  readonly reconciliationPayload: ErpReconciliationPayload;
}

async function readAuthoritativeReconcileSnapshot(
  dbOrTx: Database | Transaction,
  workspaceId: string,
  erpDestinationId: string,
  lockProductsForUpdate = false,
): Promise<{
  catalog: (typeof products.$inferSelect)[];
  activity: WorkspaceReconcileActivity;
  quiescent: boolean;
  payload: ErpReconciliationPayload;
}> {
  const lockedProducts = lockProductsForUpdate
    ? await dbOrTx.select().from(products).where(eq(products.workspaceId, workspaceId)).orderBy(asc(products.id)).for('update')
    : await dbOrTx.select().from(products).where(eq(products.workspaceId, workspaceId)).orderBy(asc(products.sku));
  const catalog = [...lockedProducts].sort((a, b) => a.sku.localeCompare(b.sku));

  const [destRow] = await dbOrTx.select({
    reconciling: sql<boolean>`${erpDestinations.reconcileLeaseUntil} IS NOT NULL AND ${erpDestinations.reconcileLeaseUntil} > now()`,
  }).from(erpDestinations).where(and(eq(erpDestinations.workspaceId, workspaceId), eq(erpDestinations.id, erpDestinationId)));

  const openOrders = await dbOrTx.select({ id: canonicalOrders.id }).from(canonicalOrders).where(and(
    eq(canonicalOrders.workspaceId, workspaceId),
    inArray(canonicalOrders.status, ['PENDING', 'PAID']),
  ));

  const activeJobs = await dbOrTx.select({ id: pipelineJobs.id }).from(pipelineJobs).where(and(
    eq(pipelineJobs.workspaceId, workspaceId),
    inArray(pipelineJobs.state, ['QUEUED', 'PROCESSING']),
  ));

  const pendingOrUnfinalized = await dbOrTx.select({ orderId: erpDispatches.orderId })
    .from(erpDispatches)
    .innerJoin(canonicalOrders, and(
      eq(canonicalOrders.workspaceId, erpDispatches.workspaceId),
      eq(canonicalOrders.id, erpDispatches.orderId),
    ))
    .where(and(
      eq(erpDispatches.workspaceId, workspaceId),
      or(
        inArray(erpDispatches.state, ['PENDING', 'PROCESSING', 'FAILED', 'EXHAUSTED']),
        isNull(erpDispatches.protocol),
        inArray(canonicalOrders.status, ['PENDING', 'PAID']),
      ),
    ));

  const reservedUnits = catalog.reduce((sum, p) => sum + p.reservedStock, 0);
  const activity: WorkspaceReconcileActivity = {
    reservedUnits,
    openOrdersCount: openOrders.length,
    activeJobsCount: activeJobs.length,
    pendingOrUnfinalizedDispatchesCount: pendingOrUnfinalized.length,
    activeReconcileLease: Boolean(destRow?.reconciling),
  };
  const quiescent =
    activity.reservedUnits === 0 &&
    activity.openOrdersCount === 0 &&
    activity.activeJobsCount === 0 &&
    activity.pendingOrUnfinalizedDispatchesCount === 0 &&
    !activity.activeReconcileLease;

  const confirmed = await dbOrTx.select().from(erpDispatches).where(and(
    eq(erpDispatches.workspaceId, workspaceId),
    eq(erpDispatches.erpDestinationId, erpDestinationId),
    eq(erpDispatches.state, 'CONFIRMED'),
  )).orderBy(asc(erpDispatches.createdAt), asc(erpDispatches.orderId));

  const expectedReceipts: ErpReconciliationReceipt[] = confirmed.map((dispatch) => {
    if (!dispatch.protocol) throw new HubError(409, 'ERP_CONFIRMATION_MISSING', 'Despacho confirmado sem protocolo ERP.');
    const decoded = decodeLegacyErpOrder(dispatch.payload);
    const digest = hashLegacyErpOrder(decoded);
    return {
      codigoPedido: decoded.codigo_pedido,
      digest,
      protocoloErp: dispatch.protocol,
      origemCanal: decoded.origem_canal,
      ufEntrega: decoded.uf_entrega,
      valorTotal: decoded.valor_total,
      itens: decoded.itens_pedido.map(i => ({ codigo_sku: i.codigo_sku, quantidade: i.quantidade, preco_unitario: i.preco_unitario })),
      confirmedAt: (dispatch.confirmedAt ?? dispatch.createdAt).toISOString(),
    };
  });

  const syncMovements = await dbOrTx.select({
    movementId: inventoryLedger.id,
    sku: products.sku,
    delta: inventoryLedger.delta,
    availableAfter: inventoryLedger.availableAfter,
  }).from(inventoryLedger)
    .innerJoin(products, and(eq(products.workspaceId, inventoryLedger.workspaceId), eq(products.id, inventoryLedger.productId)))
    .where(and(
      eq(inventoryLedger.workspaceId, workspaceId),
      eq(inventoryLedger.erpDestinationId, erpDestinationId),
      eq(inventoryLedger.reason, 'ERP_SYNC'),
    ))
    .orderBy(asc(inventoryLedger.timestamp), asc(inventoryLedger.id));

  const expectedAdjustments: ErpReconciliationAdjustment[] = syncMovements.map(row => ({
    movementId: row.movementId,
    sku: row.sku,
    delta: row.delta,
    balance: row.availableAfter,
  }));

  const authoritativeWarehouse: Record<string, number> = {};
  for (const p of catalog) authoritativeWarehouse[p.sku] = p.currentStock;

  return {
    catalog,
    activity,
    quiescent,
    payload: {
      warehouse: authoritativeWarehouse,
      receipts: expectedReceipts,
      adjustments: expectedAdjustments,
    },
  };
}

export async function inspectHubErpCoherence(
  db: Database,
  workspaceId: string,
  erpDestinationId: string,
  erpWarehouse: Readonly<Record<string, number>>,
  erpReceipts: readonly { readonly codigoPedido: string; readonly protocoloErp: string }[],
): Promise<HubErpCoherenceReport> {
  assertUuid(workspaceId, 'workspaceId');
  assertUuid(erpDestinationId, 'erpDestinationId');

  const { catalog, activity, quiescent, payload } = await readAuthoritativeReconcileSnapshot(db, workspaceId, erpDestinationId, false);

  const productComparison = catalog.map((p) => {
    const erpStock = Object.hasOwn(erpWarehouse, p.sku) ? erpWarehouse[p.sku]! : null;
    return {
      sku: p.sku,
      hubPhysicalStock: p.currentStock,
      hubReservedStock: p.reservedStock,
      hubSafetyStock: p.safetyStock,
      hubAvailableStock: Math.max(0, p.currentStock - p.reservedStock - p.safetyStock),
      erpWarehouseStock: erpStock,
      matches: erpStock === p.currentStock,
    };
  });

  const knownSkus = new Set(catalog.map(p => p.sku));
  const unexpectedWarehouseSkus = Object.keys(erpWarehouse).filter(sku => !knownSkus.has(sku));

  const erpReceiptMap = new Map(erpReceipts.map(r => [r.codigoPedido, r.protocoloErp]));
  const expectedReceiptMap = new Map(payload.receipts.map(r => [r.codigoPedido, r.protocoloErp]));
  const missingErpReceiptsCount = payload.receipts.filter(r => erpReceiptMap.get(r.codigoPedido) !== r.protocoloErp).length;
  const unexpectedErpReceiptsCount = erpReceipts.filter(r => expectedReceiptMap.get(r.codigoPedido) !== r.protocoloErp).length;

  return {
    coherent:
      productComparison.every(p => p.matches) &&
      unexpectedWarehouseSkus.length === 0 &&
      missingErpReceiptsCount === 0 &&
      unexpectedErpReceiptsCount === 0,
    quiescent,
    activeWork: activity,
    workspaceId,
    erpDestinationId,
    products: productComparison,
    unexpectedWarehouseSkus,
    confirmedDispatchesCount: payload.receipts.length,
    missingErpReceiptsCount,
    unexpectedErpReceiptsCount,
    erpSyncAdjustmentsCount: payload.adjustments.length,
    reconciliationPayload: payload,
  };
}

/**
 * Executa reconciliação com fence durável de TTL curto em `erp_destinations`, em 3 fases sem HTTP dentro de transação SQL:
 * 1) Transação curta (`FOR UPDATE` em workspace, erp_destinations e products): valida quiescência estrita e grava lease;
 * 2) Fora do SQL: executa `applyRemoteReconcile(payload)` contra o Mock ERP dedicado enquanto workers/reservas/webhooks são bloqueados pelo lease;
 * 3) `finally`: libera o lease pelo token exclusivo.
 */
export async function executeFencedErpReconciliation<T>(
  db: Database,
  workspaceId: string,
  erpDestinationId: string,
  applyRemoteReconcile: (payload: ErpReconciliationPayload) => Promise<T>,
  options?: { readonly leaseTtlMs?: number },
): Promise<{ readonly payload: ErpReconciliationPayload; readonly result: T }> {
  assertUuid(workspaceId, 'workspaceId');
  assertUuid(erpDestinationId, 'erpDestinationId');
  const leaseTtlMs = options?.leaseTtlMs ?? 30_000;
  if (!Number.isInteger(leaseTtlMs) || leaseTtlMs < 1_000 || leaseTtlMs > 120_000) {
    throw new HubError(422, 'INVALID_RECONCILE_LEASE_TTL', 'TTL do lease de reconciliação deve estar entre 1000 ms e 120000 ms.');
  }

  const leaseToken = crypto.randomUUID();
  const payload = await inTransaction(db, async (tx): Promise<ErpReconciliationPayload> => {
    const [workspace] = await tx.select({ id: workspaces.id }).from(workspaces)
      .where(and(eq(workspaces.id, workspaceId), eq(workspaces.kind, 'ACCOUNT')))
      .for('update');
    if (!workspace) throw new HubError(404, 'WORKSPACE_NOT_FOUND', 'Workspace ACCOUNT não encontrado.');

    const [dest] = await tx.select({
      destination: erpDestinations,
      reconciling: sql<boolean>`${erpDestinations.reconcileLeaseUntil} IS NOT NULL AND ${erpDestinations.reconcileLeaseUntil} > now()`,
    }).from(erpDestinations)
      .where(and(eq(erpDestinations.workspaceId, workspaceId), eq(erpDestinations.id, erpDestinationId), eq(erpDestinations.state, 'ACTIVE')))
      .for('update');
    if (!dest) throw new HubError(404, 'ERP_DESTINATION_NOT_FOUND', 'Destino ERP ativo não encontrado para este negócio.');
    if (dest.reconciling) {
      throw new HubError(409, 'ERP_WORK_IN_PROGRESS', 'Destino ERP já possui reconciliação em andamento.');
    }

    const snapshot = await readAuthoritativeReconcileSnapshot(tx, workspaceId, erpDestinationId, true);
    if (!snapshot.quiescent) {
      throw new HubError(
        409,
        'ERP_WORK_IN_PROGRESS',
        'Reconciliação bloqueada: há reservas ativas, jobs em curso ou despachos ERP pendentes/não finalizados neste negócio.',
      );
    }

    const [updatedLease] = await tx.update(erpDestinations).set({
      reconcileLeaseToken: leaseToken,
      reconcileLeaseUntil: sql`now() + (${leaseTtlMs} * interval '1 millisecond')`,
      reconcileEpoch: sql`${erpDestinations.reconcileEpoch} + 1`,
    }).where(and(eq(erpDestinations.workspaceId, workspaceId), eq(erpDestinations.id, erpDestinationId))).returning({
      reconcileLeaseUntil: erpDestinations.reconcileLeaseUntil,
      reconcileEpoch: erpDestinations.reconcileEpoch,
    });
    if (!updatedLease?.reconcileLeaseUntil) throw new Error('Falha ao gravar lease de reconciliação.');

    return {
      ...snapshot.payload,
      fencing: {
        token: leaseToken,
        epoch: updatedLease.reconcileEpoch,
        expiresAt: updatedLease.reconcileLeaseUntil.toISOString(),
      },
    };
  });

  try {
    const result = await applyRemoteReconcile(payload);
    const [released] = await db.update(erpDestinations).set({
      reconcileLeaseToken: null,
      reconcileLeaseUntil: null,
    }).where(and(
      eq(erpDestinations.workspaceId, workspaceId),
      eq(erpDestinations.id, erpDestinationId),
      eq(erpDestinations.reconcileLeaseToken, leaseToken),
      gt(erpDestinations.reconcileLeaseUntil, sql`now()`),
    )).returning({ id: erpDestinations.id });
    if (!released) {
      throw new HubError(409, 'ERP_RECONCILIATION_LEASE_EXPIRED', 'Lease de reconciliação expirou antes da conclusão.');
    }
    return { payload, result };
  } finally {
    await db.update(erpDestinations).set({
      reconcileLeaseToken: null,
      reconcileLeaseUntil: null,
    }).where(and(
      eq(erpDestinations.workspaceId, workspaceId),
      eq(erpDestinations.id, erpDestinationId),
      eq(erpDestinations.reconcileLeaseToken, leaseToken),
    ));
  }
}
