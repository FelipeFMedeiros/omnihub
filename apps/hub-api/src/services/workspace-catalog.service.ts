import type { PrimaryReferenceKind, StockAuthorityPolicy } from '@omnihub/canonical-ir';
import {
  canonicalOrders,
  connections,
  erpDestinations,
  erpDispatches,
  pipelineJobs,
  products,
  workspaceCatalogSettings,
  workspacePreferenceEvents,
  workspaces,
  type Database,
  type WorkspacePreferenceEventType,
} from '@omnihub/database';
import { and, desc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { HubError } from '../errors';
import { requireWorkspace, type WorkspaceContext } from './context';
import { inTransaction, type Transaction } from './transaction';

export type AuthorityBlockReason =
  | 'ACTIVE_RESERVATIONS'
  | 'OPEN_ORDERS'
  | 'PENDING_JOBS'
  | 'PENDING_DISPATCHES'
  | 'ACTIVE_RECONCILIATION';

export interface PrimarySourceView {
  readonly kind: PrimaryReferenceKind;
  readonly id: string;
  readonly name: string;
  readonly state: 'ACTIVE' | 'DISABLED';
  readonly platform?: string;
  readonly transportMode?: string;
  readonly contract?: string;
}

export interface PreferenceAuditEventView {
  readonly id: string;
  readonly eventType: WorkspacePreferenceEventType;
  readonly previousPrimaryKind: PrimaryReferenceKind | null;
  readonly previousPrimaryId: string | null;
  readonly nextPrimaryKind: PrimaryReferenceKind | null;
  readonly nextPrimaryId: string | null;
  readonly previousStockAuthority: StockAuthorityPolicy | null;
  readonly nextStockAuthority: StockAuthorityPolicy | null;
  readonly reason: string | null;
  readonly createdAt: string;
}

export interface WorkspaceCatalogSettingsView {
  readonly primarySource: PrimarySourceView | null;
  readonly primarySelectionPending: boolean;
  readonly primaryPendingReason: string | null;
  readonly stockAuthority: StockAuthorityPolicy;
  readonly revision: number;
  readonly updatedAt: string;
  readonly authorityChangeBlocked: boolean;
  readonly authorityBlockReasons: AuthorityBlockReason[];
  readonly activeErpAvailable: boolean;
  readonly recentAudit: PreferenceAuditEventView[];
}

export interface SetPrimaryReferenceInput {
  readonly expectedRevision: number;
  readonly primary: { readonly kind: PrimaryReferenceKind; readonly id: string } | null;
  readonly reason?: string | null;
}

export interface SetStockAuthorityInput {
  readonly expectedRevision: number;
  readonly stockAuthority: StockAuthorityPolicy;
  readonly reason?: string | null;
}

function normalizeReason(reason?: string | null): string | null {
  if (reason == null) return null;
  const trimmed = reason.trim();
  if (!trimmed) return null;
  if (trimmed.length > 200) {
    throw new HubError(422, 'INVALID_AUDIT_REASON', 'O motivo deve ter no máximo 200 caracteres.');
  }
  return trimmed;
}

function assertExpectedRevision(revision: number) {
  if (!Number.isInteger(revision) || revision < 1 || revision > 2_147_483_647) {
    throw new HubError(422, 'INVALID_REVISION', 'Informe uma revisão inteira positiva.');
  }
}

async function ensureSettingsRow(tx: Transaction, workspaceId: string) {
  await tx.insert(workspaceCatalogSettings).values({ workspaceId }).onConflictDoNothing();
  const [row] = await tx.select().from(workspaceCatalogSettings)
    .where(eq(workspaceCatalogSettings.workspaceId, workspaceId))
    .for('update');
  if (!row) throw new Error('Falha ao inicializar preferências de catálogo do negócio.');
  return row;
}

async function inspectAuthorityBlockReasons(
  dbOrTx: Database | Transaction,
  workspaceId: string,
): Promise<AuthorityBlockReason[]> {
  const reasons: AuthorityBlockReason[] = [];

  const [activeReservation] = await dbOrTx.select({ id: products.id })
    .from(products)
    .where(and(eq(products.workspaceId, workspaceId), gt(products.reservedStock, 0)))
    .limit(1);
  if (activeReservation) reasons.push('ACTIVE_RESERVATIONS');

  const [openOrder] = await dbOrTx.select({ id: canonicalOrders.id })
    .from(canonicalOrders)
    .where(and(eq(canonicalOrders.workspaceId, workspaceId), inArray(canonicalOrders.status, ['PENDING', 'PAID'])))
    .limit(1);
  if (openOrder) reasons.push('OPEN_ORDERS');

  const [pendingJob] = await dbOrTx.select({ id: pipelineJobs.id })
    .from(pipelineJobs)
    .where(and(eq(pipelineJobs.workspaceId, workspaceId), inArray(pipelineJobs.state, ['QUEUED', 'PROCESSING', 'FAILED'])))
    .limit(1);
  if (pendingJob) reasons.push('PENDING_JOBS');

  const [pendingDispatch] = await dbOrTx.select({ orderId: erpDispatches.orderId })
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
    ))
    .limit(1);
  if (pendingDispatch) reasons.push('PENDING_DISPATCHES');

  const [reconciling] = await dbOrTx.select({ id: erpDestinations.id })
    .from(erpDestinations)
    .where(and(
      eq(erpDestinations.workspaceId, workspaceId),
      sql`${erpDestinations.reconcileLeaseUntil} IS NOT NULL AND ${erpDestinations.reconcileLeaseUntil} > now()`,
    ))
    .limit(1);
  if (reconciling) reasons.push('ACTIVE_RECONCILIATION');

  return reasons;
}

/**
 * Invalida a preferência de referência principal quando a loja ou ERP apontado é desabilitado,
 * sem escolher outra fonte silenciosamente. Deve rodar na mesma transação da desativação.
 */
export async function invalidatePrimaryIfMatches(
  tx: Transaction,
  workspaceId: string,
  kind: PrimaryReferenceKind,
  disabledIds: readonly string[],
  reason: string,
  actorUserId: string | null = null,
): Promise<boolean> {
  if (disabledIds.length === 0) return false;
  const [settings] = await tx.select().from(workspaceCatalogSettings)
    .where(eq(workspaceCatalogSettings.workspaceId, workspaceId))
    .for('update');
  if (!settings || settings.primarySourceKind !== kind) return false;

  const currentId = kind === 'CONNECTION' ? settings.primaryConnectionId : settings.primaryErpDestinationId;
  if (!currentId || !disabledIds.includes(currentId)) return false;

  await tx.update(workspaceCatalogSettings).set({
    primarySourceKind: null,
    primaryConnectionId: null,
    primaryErpDestinationId: null,
    primarySelectionPending: 'Y',
    primaryPendingReason: reason,
    revision: settings.revision + 1,
    updatedAt: sql`now()`,
    updatedByUserId: actorUserId,
  }).where(eq(workspaceCatalogSettings.workspaceId, workspaceId));

  await tx.insert(workspacePreferenceEvents).values({
    workspaceId,
    eventType: 'PRIMARY_INVALIDATED',
    actorUserId,
    previousPrimaryKind: kind,
    previousPrimaryId: currentId,
    nextPrimaryKind: null,
    nextPrimaryId: null,
    previousStockAuthority: settings.stockAuthority,
    nextStockAuthority: settings.stockAuthority,
    reason,
  });

  return true;
}

export class WorkspaceCatalogService {
  constructor(private readonly db: Database) {}

  async getSettings(context: WorkspaceContext): Promise<WorkspaceCatalogSettingsView> {
    await requireWorkspace(this.db, context);
    const [workspace] = await this.db.select({ createdAt: workspaces.createdAt })
      .from(workspaces)
      .where(eq(workspaces.id, context.workspaceId));
    if (!workspace) throw new HubError(403, 'WORKSPACE_CLOSED', 'Negócio indisponível para operação.');

    const [row] = await this.db.select().from(workspaceCatalogSettings)
      .where(eq(workspaceCatalogSettings.workspaceId, context.workspaceId));

    let primarySource: PrimarySourceView | null = null;
    if (row?.primarySourceKind === 'CONNECTION' && row.primaryConnectionId) {
      const [conn] = await this.db.select().from(connections)
        .where(and(eq(connections.workspaceId, context.workspaceId), eq(connections.id, row.primaryConnectionId)));
      if (conn) {
        primarySource = {
          kind: 'CONNECTION',
          id: conn.id,
          name: conn.name,
          state: conn.state,
          platform: conn.platform,
          transportMode: conn.transportMode,
        };
      }
    } else if (row?.primarySourceKind === 'ERP' && row.primaryErpDestinationId) {
      const [erp] = await this.db.select().from(erpDestinations)
        .where(and(eq(erpDestinations.workspaceId, context.workspaceId), eq(erpDestinations.id, row.primaryErpDestinationId)));
      if (erp) {
        primarySource = {
          kind: 'ERP',
          id: erp.id,
          name: erp.configKey,
          state: erp.state,
          contract: 'MOCK_ERP_V1',
        };
      }
    }

    const [activeErp] = await this.db.select({ id: erpDestinations.id })
      .from(erpDestinations)
      .where(and(eq(erpDestinations.workspaceId, context.workspaceId), eq(erpDestinations.state, 'ACTIVE')))
      .limit(1);

    const authorityBlockReasons = await inspectAuthorityBlockReasons(this.db, context.workspaceId);

    const auditRows = await this.db.select().from(workspacePreferenceEvents)
      .where(eq(workspacePreferenceEvents.workspaceId, context.workspaceId))
      .orderBy(desc(workspacePreferenceEvents.createdAt), desc(workspacePreferenceEvents.id))
      .limit(10);

    return {
      primarySource,
      primarySelectionPending: row?.primarySelectionPending === 'Y',
      primaryPendingReason: row?.primaryPendingReason ?? null,
      stockAuthority: row?.stockAuthority ?? 'HUB',
      revision: row?.revision ?? 1,
      updatedAt: (row?.updatedAt ?? workspace.createdAt).toISOString(),
      authorityChangeBlocked: authorityBlockReasons.length > 0,
      authorityBlockReasons,
      activeErpAvailable: Boolean(activeErp),
      recentAudit: auditRows.map(event => ({
        id: event.id,
        eventType: event.eventType,
        previousPrimaryKind: event.previousPrimaryKind,
        previousPrimaryId: event.previousPrimaryId,
        nextPrimaryKind: event.nextPrimaryKind,
        nextPrimaryId: event.nextPrimaryId,
        previousStockAuthority: event.previousStockAuthority,
        nextStockAuthority: event.nextStockAuthority,
        reason: event.reason,
        createdAt: event.createdAt.toISOString(),
      })),
    };
  }

  async setPrimaryReference(
    context: WorkspaceContext,
    actorUserId: string | null,
    input: SetPrimaryReferenceInput,
  ): Promise<WorkspaceCatalogSettingsView> {
    assertExpectedRevision(input.expectedRevision);
    const reason = normalizeReason(input.reason);

    await inTransaction(this.db, async tx => {
      await requireWorkspace(tx, context);
      await tx.select({ id: workspaces.id }).from(workspaces)
        .where(eq(workspaces.id, context.workspaceId))
        .for('update');
      const current = await ensureSettingsRow(tx, context.workspaceId);
      if (current.revision !== input.expectedRevision) {
        throw new HubError(409, 'SETTINGS_REVISION_CONFLICT', 'As preferências do negócio foram alteradas por outra operação. Atualize antes de tentar novamente.');
      }

      let nextKind: PrimaryReferenceKind | null = null;
      let nextConnectionId: string | null = null;
      let nextErpId: string | null = null;

      if (input.primary !== null) {
        if (input.primary.kind === 'CONNECTION') {
          const [conn] = await tx.select().from(connections)
            .where(and(eq(connections.workspaceId, context.workspaceId), eq(connections.id, input.primary.id)))
            .for('share');
          if (!conn) {
            throw new HubError(404, 'CONNECTION_NOT_FOUND', 'Conexão não encontrada neste negócio.');
          }
          if (conn.platform !== 'MERCADO_LIVRE') {
            throw new HubError(409, 'PRIMARY_SOURCE_UNSUPPORTED', 'Este canal ainda não está implementado para servir como referência principal.');
          }
          if (conn.state !== 'ACTIVE' || conn.credentialState !== 'CONNECTED') {
            throw new HubError(409, 'PRIMARY_SOURCE_INACTIVE', 'Selecione uma conexão ativa e autorizada como referência principal.');
          }
          nextKind = 'CONNECTION';
          nextConnectionId = conn.id;
        } else {
          const [erp] = await tx.select().from(erpDestinations)
            .where(and(eq(erpDestinations.workspaceId, context.workspaceId), eq(erpDestinations.id, input.primary.id)))
            .for('share');
          if (!erp) {
            throw new HubError(404, 'ERP_DESTINATION_NOT_FOUND', 'Destino ERP não encontrado neste negócio.');
          }
          if (erp.state !== 'ACTIVE') {
            throw new HubError(409, 'PRIMARY_SOURCE_INACTIVE', 'Selecione um destino ERP ativo como referência principal.');
          }
          nextKind = 'ERP';
          nextErpId = erp.id;
        }
      }

      const previousId = current.primarySourceKind === 'CONNECTION'
        ? current.primaryConnectionId
        : current.primarySourceKind === 'ERP'
          ? current.primaryErpDestinationId
          : null;
      const nextId = nextConnectionId ?? nextErpId;

      if (current.primarySourceKind === nextKind && previousId === nextId && current.primarySelectionPending === 'N') {
        return;
      }

      await tx.update(workspaceCatalogSettings).set({
        primarySourceKind: nextKind,
        primaryConnectionId: nextConnectionId,
        primaryErpDestinationId: nextErpId,
        primarySelectionPending: 'N',
        primaryPendingReason: null,
        revision: current.revision + 1,
        updatedAt: sql`now()`,
        updatedByUserId: actorUserId,
      }).where(eq(workspaceCatalogSettings.workspaceId, context.workspaceId));

      await tx.insert(workspacePreferenceEvents).values({
        workspaceId: context.workspaceId,
        eventType: nextKind ? 'PRIMARY_SET' : 'PRIMARY_CLEARED',
        actorUserId,
        previousPrimaryKind: current.primarySourceKind,
        previousPrimaryId: previousId,
        nextPrimaryKind: nextKind,
        nextPrimaryId: nextId,
        previousStockAuthority: current.stockAuthority,
        nextStockAuthority: current.stockAuthority,
        reason,
      });
    });

    return this.getSettings(context);
  }

  async setStockAuthority(
    context: WorkspaceContext,
    actorUserId: string | null,
    input: SetStockAuthorityInput,
  ): Promise<WorkspaceCatalogSettingsView> {
    assertExpectedRevision(input.expectedRevision);
    const reason = normalizeReason(input.reason);

    await inTransaction(this.db, async tx => {
      await requireWorkspace(tx, context);
      await tx.select({ id: workspaces.id }).from(workspaces)
        .where(eq(workspaces.id, context.workspaceId))
        .for('update');
      const current = await ensureSettingsRow(tx, context.workspaceId);
      if (current.revision !== input.expectedRevision) {
        throw new HubError(409, 'SETTINGS_REVISION_CONFLICT', 'As preferências do negócio foram alteradas por outra operação. Atualize antes de tentar novamente.');
      }
      if (current.stockAuthority === input.stockAuthority) return;

      // Bloqueia produtos e destinos ERP do negócio para garantir quiescência atômica durante a troca.
      await tx.select({ id: products.id }).from(products)
        .where(eq(products.workspaceId, context.workspaceId))
        .for('update');
      const destinations = await tx.select().from(erpDestinations)
        .where(eq(erpDestinations.workspaceId, context.workspaceId))
        .for('update');

      if (input.stockAuthority === 'ERP' && !destinations.some(d => d.state === 'ACTIVE')) {
        throw new HubError(409, 'ACTIVE_ERP_REQUIRED', 'Selecione um destino ERP ativo antes de definir o ERP como origem do estoque físico.');
      }

      const blockReasons = await inspectAuthorityBlockReasons(tx, context.workspaceId);
      if (blockReasons.length > 0) {
        throw new HubError(
          409,
          'STOCK_AUTHORITY_CHANGE_BLOCKED',
          'A origem do estoque físico não pode ser alterada enquanto houver reservas ativas, pedidos em aberto, processamentos pendentes ou reconciliação em curso.',
        );
      }

      const currentPrimaryId = current.primarySourceKind === 'CONNECTION'
        ? current.primaryConnectionId
        : current.primarySourceKind === 'ERP'
          ? current.primaryErpDestinationId
          : null;

      await tx.update(workspaceCatalogSettings).set({
        stockAuthority: input.stockAuthority,
        revision: current.revision + 1,
        updatedAt: sql`now()`,
        updatedByUserId: actorUserId,
      }).where(eq(workspaceCatalogSettings.workspaceId, context.workspaceId));

      await tx.insert(workspacePreferenceEvents).values({
        workspaceId: context.workspaceId,
        eventType: 'STOCK_AUTHORITY_CHANGED',
        actorUserId,
        previousPrimaryKind: current.primarySourceKind,
        previousPrimaryId: currentPrimaryId,
        nextPrimaryKind: current.primarySourceKind,
        nextPrimaryId: currentPrimaryId,
        previousStockAuthority: current.stockAuthority,
        nextStockAuthority: input.stockAuthority,
        reason,
      });
    });

    return this.getSettings(context);
  }
}
