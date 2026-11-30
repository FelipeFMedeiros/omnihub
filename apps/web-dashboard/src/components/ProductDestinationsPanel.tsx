import { useState } from 'react';
import { Alert, Button, Checkbox, EmptyState, Field, Input, Textarea } from '@omnihub/ui';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  History,
  Link2,
  RefreshCw,
  RotateCcw,
  SearchCheck,
  Send,
  Server,
  SlidersHorizontal,
  Store,
} from 'lucide-react';
import { api } from '../api/client';
import { useQuery } from '../api/useQuery';
import type {
  Product,
  ProductDestinationBinding,
  ProductDestinationsResponse,
} from '../api/contracts';
import { formatCentsForInput, parseBrlToCents } from './ProductFormDialog';
import { PublishDestinationDialog } from './PublishDestinationDialog';
import { Badge, currency, dateTime, label, modeLabel, MutationDialog, QueryState, Refresh, type Mutation } from './shared';

export function ProductDestinationsPanel({
  product,
  publishOpen,
  onPublishOpenChange,
  onChanged,
}: {
  product: Product;
  publishOpen: boolean;
  onPublishOpenChange: (open: boolean) => void;
  onChanged: () => void;
}) {
  const destinationsQuery = useQuery<ProductDestinationsResponse>(
    `/api/v1/catalog-sync/products/${product.id}/destinations`,
    30000,
  );
  const [initialTargetKey, setInitialTargetKey] = useState<string | null>(null);
  const [mutation, setMutation] = useState<Mutation | null>(null);

  const data = destinationsQuery.data;
  const destinations = data?.destinations ?? [];
  const operations = data?.recentOperations ?? [];

  const reloadAll = () => {
    destinationsQuery.reload();
    onChanged();
  };

  const openPublishFor = (targetKey: string | null) => {
    setInitialTargetKey(targetKey);
    onPublishOpenChange(true);
  };

  const openConfigDialog = (dest: ProductDestinationBinding) => {
    setMutation({
      title: `Overrides e política · ${dest.destinationName}`,
      description: 'Ajusta valores exclusivos deste destino e regras de propagação sem alterar o produto canônico no Hub.',
      submitLabel: 'Salvar configurações',
      fields: (
        <>
          <Field label="Título específico neste canal" hint="Deixe vazio para usar o título canônico do Hub.">
            <Input name="overrideTitle" defaultValue={dest.overrides.title ?? ''} placeholder={product.title} maxLength={500} />
          </Field>
          <Field label="Preço específico neste canal (R$)" hint={`Deixe vazio para usar ${currency(product.basePriceCents)}.`}>
            <Input
              name="overridePrice"
              defaultValue={dest.overrides.priceCents != null ? formatCentsForInput(dest.overrides.priceCents) : ''}
              placeholder={formatCentsForInput(product.basePriceCents)}
            />
          </Field>
          <Field label="Descrição específica neste canal">
            <Textarea name="overrideDescription" rows={2} defaultValue={dest.overrides.description ?? ''} maxLength={4000} />
          </Field>
          <Checkbox
            name="autoSyncCatalog"
            value="true"
            defaultChecked={dest.autoSyncCatalog}
            label="Propagar edições de catálogo automaticamente"
            description="Mantém overrides preenchidos acima protegidos contra sobrescrita."
          />
          {dest.capabilities.canSyncStock && (
            <Checkbox
              name="autoSyncStock"
              value="true"
              defaultChecked={dest.autoSyncStock}
              disabled={product.status !== 'ACTIVE'}
              label="Sincronizar saldo disponível automaticamente"
              description={product.status !== 'ACTIVE' ? 'Ative o produto no Hub para habilitar sync de estoque.' : undefined}
            />
          )}
        </>
      ),
      run: (token, formData) => {
        const rawTitle = String(formData.get('overrideTitle') ?? '').trim();
        const rawPrice = String(formData.get('overridePrice') ?? '').trim();
        const rawDesc = String(formData.get('overrideDescription') ?? '').trim();
        let priceCents: number | null = null;
        if (rawPrice) {
          const parsed = parseBrlToCents(rawPrice);
          if (parsed === null || parsed <= 0) {
            return Promise.reject(new Error('Preço específico inválido. Use formato ex.: 149,90.'));
          }
          priceCents = parsed;
        }
        return api.patch(
          `/api/v1/catalog-sync/products/${product.id}/destinations/${dest.destinationKind}/${dest.destinationId}/config`,
          {
            autoSyncCatalog: formData.get('autoSyncCatalog') === 'true',
            ...(dest.capabilities.canSyncStock ? { autoSyncStock: formData.get('autoSyncStock') === 'true' } : {}),
            overrides: {
              title: rawTitle || null,
              priceCents,
              description: rawDesc || null,
            },
          },
          token,
        );
      },
      done: reloadAll,
    });
  };

  const openReconcileDialog = (dest: ProductDestinationBinding) => {
    if (!dest.lastOperationId) return;
    setMutation({
      title: `Verificar na origem · ${dest.destinationName}`,
      description: 'Consulta o destino pelo SKU para confirmar se o anúncio já foi criado, sem jamais enviar um segundo POST. Se existir, vincula automaticamente.',
      submitLabel: 'Verificar agora',
      run: token => api.post(`/api/v1/catalog-sync/operations/${dest.lastOperationId}/reconcile`, {}, token),
      done: reloadAll,
    });
  };

  const openRetryDialog = (dest: ProductDestinationBinding, forceConflict: boolean) => {
    if (!dest.lastOperationId) return;
    setMutation({
      title: forceConflict
        ? `Aplicar versão do Hub · ${dest.destinationName}`
        : `Retentar sincronização · ${dest.destinationName}`,
      description: forceConflict
        ? 'O item foi modificado fora do Hub desde a última sincronização. Confirme apenas se deseja sobrescrever a divergência remota mantendo seus overrides locais.'
        : 'Reenvia a sincronização para este destino com a revisão atual do produto no Hub.',
      submitLabel: forceConflict ? 'Confirmar sobrescrita' : 'Tentar novamente',
      run: token =>
        api.post(
          `/api/v1/catalog-sync/operations/${dest.lastOperationId}/retry`,
          forceConflict ? { forceOverwriteConflict: true } : {},
          token,
        ),
      done: reloadAll,
    });
  };

  const openQuickSync = (dest: ProductDestinationBinding, action: 'UPDATE_CATALOG' | 'SYNC_STOCK') => {
    setMutation({
      title: `${action === 'SYNC_STOCK' ? 'Sincronizar saldo' : 'Atualizar cadastro'} · ${dest.destinationName}`,
      description: action === 'SYNC_STOCK'
        ? `Publica o saldo disponível autorizado (${product.availableStock} un.) em ${dest.externalItemId}, sem criar ERP_SYNC ou loop.`
        : `Envia os campos suportados da revisão ${product.revision} preservando overrides configurados neste destino.`,
      submitLabel: action === 'SYNC_STOCK' ? 'Enviar saldo agora' : 'Atualizar destino',
      run: token =>
        api.post(
          `/api/v1/catalog-sync/products/${product.id}/publish`,
          {
            idempotencyKey: `quick-${action.toLowerCase()}-${crypto.randomUUID()}`,
            consentConfirmed: true,
            targets: [{ destinationKind: dest.destinationKind, destinationId: dest.destinationId, action }],
          },
          token,
        ),
      done: reloadAll,
    });
  };

  return (
    <div className="destinations-workspace stack">
      <div className="detail-ledger-header">
        <div>
          <h3>Destinos e sincronização</h3>
          <p className="oh-hint">
            Capacidades reais por canal, overrides preservados e resultado independente por destino.
          </p>
        </div>
        <div className="actions">
          {product.status !== 'ARCHIVED' && (
            <Button size="sm" onClick={() => openPublishFor(null)}>
              <Send size={14} aria-hidden="true" />Publicar em…
            </Button>
          )}
          <Refresh query={destinationsQuery} />
        </div>
      </div>

      <QueryState query={destinationsQuery}>
        {destinations.length === 0 ? (
          <EmptyState
            headingLevel={3}
            title="Nenhum destino conectado"
            description="Conecte uma loja Mercado Livre ou provisione o Mock ERP em Conexões para distribuir este produto."
          />
        ) : (
          <div className="destinations-grid">
            {destinations.map(dest => {
              const supported = dest.capabilities.canPublishNew || dest.capabilities.canLinkExisting || dest.capabilities.canUpdateFields;
              const overrideTags = [
                dest.overrides.title ? 'Título' : null,
                dest.overrides.priceCents != null ? `Preço (${currency(dest.overrides.priceCents)})` : null,
                dest.overrides.description ? 'Descrição' : null,
              ].filter((v): v is string => Boolean(v));

              return (
                <article
                  key={`${dest.destinationKind}:${dest.destinationId}`}
                  className={`destination-card${!supported ? ' destination-card--unsupported' : ''}`}
                >
                  <div className="destination-card-header">
                    <div className="destination-card-title">
                      {dest.destinationKind === 'ERP' ? <Server size={16} aria-hidden="true" /> : <Store size={16} aria-hidden="true" />}
                      <strong>{dest.destinationName}</strong>
                    </div>
                    <div className="actions">
                      <Badge value={dest.lastOperationStatus ?? (dest.linked ? 'LINKED' : supported ? 'UNLINKED' : 'UNSUPPORTED')} />
                      {dest.externalStatus && (
                        <Badge value={dest.externalStatus}>
                          No canal: {label(dest.externalStatus)}
                        </Badge>
                      )}
                    </div>
                  </div>

                  <div className="destination-card-meta">
                    <span className="environment">
                      {dest.destinationKind === 'ERP'
                        ? label(dest.capabilities.modeLabel)
                        : dest.platform === 'MERCADO_LIVRE'
                          ? modeLabel(dest.transportMode ?? '')
                          : label(dest.capabilities.modeLabel)}
                    </span>
                    {dest.externalItemId && (
                      <span>
                        <Link2 size={12} aria-hidden="true" /> <code>{dest.externalItemId}</code>
                        {dest.externalVariantId ? `:${dest.externalVariantId}` : ''}
                      </span>
                    )}
                    {dest.lastPublishedProductRevision != null && (
                      <span>Rev. aplicada: <strong>{dest.lastPublishedProductRevision}</strong></span>
                    )}
                    {dest.outOfDate && (
                      <Badge value="PENDING" tone="warning">Desatualizado (Hub rev. {product.revision})</Badge>
                    )}
                  </div>

                  {supported && (
                    <div className="destination-policy-line">
                      <span>Auto-sync catálogo: <strong>{dest.autoSyncCatalog ? 'Ativo' : 'Manual'}</strong></span>
                      {dest.capabilities.canSyncStock ? (
                        <span>Auto-sync saldo: <strong>{dest.autoSyncStock ? 'Ativo' : 'Desativado'}</strong></span>
                      ) : (
                        <span>Saldo: <strong>Separado (ERP)</strong></span>
                      )}
                      {overrideTags.length > 0 && (
                        <span>Overrides: <strong>{overrideTags.join(', ')}</strong></span>
                      )}
                    </div>
                  )}

                  {dest.lastErrorMessage && (
                    <p className={dest.lastOperationStatus === 'UNSUPPORTED' ? 'oh-hint' : 'import-conflict-text'}>
                      {dest.lastOperationStatus !== 'UNSUPPORTED' && <AlertTriangle size={13} aria-hidden="true" />}{' '}
                      {dest.lastErrorMessage}
                    </p>
                  )}

                  {dest.lastSyncedAt && (
                    <p className="oh-hint">Última sincronização: {dateTime(dest.lastSyncedAt)}</p>
                  )}

                  {supported && product.status !== 'ARCHIVED' && (
                    <div className="actions destination-card-actions">
                      {!dest.linked && dest.lastOperationStatus !== 'UNCERTAIN' && (
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => openPublishFor(`${dest.destinationKind}:${dest.destinationId}`)}
                        >
                          <Send size={13} aria-hidden="true" />
                          {dest.lastOperationStatus === 'REQUIRES_DATA' ? 'Completar dados e publicar' : 'Publicar / Vincular'}
                        </Button>
                      )}
                      {dest.lastSafeAction === 'RECONCILE' && dest.lastOperationId && (
                        <Button variant="primary" size="sm" onClick={() => openReconcileDialog(dest)}>
                          <SearchCheck size={13} aria-hidden="true" />Verificar na origem
                        </Button>
                      )}
                      {dest.lastOperationStatus === 'CONFLICT' && dest.lastOperationId && (
                        <Button variant="secondary" size="sm" onClick={() => openRetryDialog(dest, true)}>
                          <AlertTriangle size={13} aria-hidden="true" />Aplicar versão do Hub
                        </Button>
                      )}
                      {dest.lastSafeAction === 'RETRY' && dest.lastOperationId && dest.lastOperationStatus !== 'CONFLICT' && (
                        <Button variant="secondary" size="sm" onClick={() => openRetryDialog(dest, false)}>
                          <RotateCcw size={13} aria-hidden="true" />Tentar novamente
                        </Button>
                      )}
                      {dest.linked && dest.lastOperationStatus !== 'CONFLICT' && (
                        <>
                          <Button variant="secondary" size="sm" onClick={() => openQuickSync(dest, 'UPDATE_CATALOG')}>
                            <RefreshCw size={13} aria-hidden="true" />Atualizar destino
                          </Button>
                          {dest.capabilities.canSyncStock && product.status === 'ACTIVE' && (
                            <Button variant="ghost" size="sm" onClick={() => openQuickSync(dest, 'SYNC_STOCK')}>
                              <CheckCircle2 size={13} aria-hidden="true" />Enviar saldo
                            </Button>
                          )}
                        </>
                      )}
                      <Button variant="ghost" size="sm" onClick={() => openConfigDialog(dest)}>
                        <SlidersHorizontal size={13} aria-hidden="true" />Overrides e política
                      </Button>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}

        {operations.length > 0 && (
          <details className="diagnostics">
            <summary>
              <div className="actions">
                <History size={15} aria-hidden="true" />
                <strong>Histórico de operações de saída</strong>
                <span className="oh-hint">({operations.length} recente(s))</span>
              </div>
              <ChevronDown size={16} aria-hidden="true" />
            </summary>
            <div className="diagnostics-body">
              <ul className="audit-list">
                {operations.map(op => (
                  <li key={op.id}>
                    <div className="actions">
                      <strong>{op.destinationName}</strong>
                      <Badge value={op.operationType} />
                      <Badge value={op.status} />
                      <span className="oh-hint">Rev. {op.productRevision} · {dateTime(op.createdAt)}</span>
                    </div>
                    {op.externalItemId && (
                      <p className="oh-hint">Referência externa: <code>{op.externalItemId}</code></p>
                    )}
                    {op.errorMessage && <p className="import-conflict-text">{op.errorMessage}</p>}
                  </li>
                ))}
              </ul>
            </div>
          </details>
        )}
      </QueryState>

      {product.status !== 'ARCHIVED' && (
        <PublishDestinationDialog
          open={publishOpen}
          onOpenChange={next => {
            if (!next) setInitialTargetKey(null);
            onPublishOpenChange(next);
          }}
          product={product}
          destinations={destinations}
          initialTargetKey={initialTargetKey}
          onCompleted={reloadAll}
        />
      )}

      <MutationDialog key={mutation?.title ?? 'closed'} mutation={mutation} close={() => setMutation(null)} />
    </div>
  );
}
