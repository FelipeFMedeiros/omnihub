import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Alert, Button, Checkbox, EmptyState, Field, Input, Select } from '@omnihub/ui';
import {
  AlertTriangle,
  Boxes,
  CheckCircle2,
  ChevronDown,
  Coins,
  Download,
  Filter,
  History,
  Link2,
  PackageCheck,
  PlusCircle,
  RefreshCw,
  RotateCcw,
  Search,
  Star,
  Store,
  Tag,
  X,
} from 'lucide-react';
import { api } from '../api/client';
import type {
  CatalogImportBrowseResponse,
  CatalogImportJob,
  CatalogImportSource,
  EvaluatedCatalogItem,
  ExternalCatalogSourceKind,
} from '../api/contracts';
import { useQuery } from '../api/useQuery';
import { Badge, currency, dateTime, label, MutationDialog, number, QueryState, Refresh, type Mutation } from './shared';

interface SourcesResponse {
  primaryReference: { kind: ExternalCatalogSourceKind; id: string } | null;
  sources: CatalogImportSource[];
}

function isSourcesResponse(value: unknown): value is SourcesResponse {
  return Boolean(value && typeof value === 'object' && 'sources' in value && Array.isArray((value as SourcesResponse).sources));
}

function isBrowseResponse(value: unknown): value is CatalogImportBrowseResponse {
  return Boolean(value && typeof value === 'object' && 'items' in value && Array.isArray((value as CatalogImportBrowseResponse).items));
}

function isJobsResponse(value: unknown): value is { data: CatalogImportJob[] } {
  return Boolean(value && typeof value === 'object' && 'data' in value && Array.isArray((value as { data: unknown }).data));
}

function encodeSourceKey(kind: ExternalCatalogSourceKind, id: string): string {
  return `${kind}:${id}`;
}

function itemKey(item: EvaluatedCatalogItem): string {
  return `${item.item.externalItemId}::${item.item.externalVariantId}`;
}

function isAlreadyInHub(entry: EvaluatedCatalogItem): boolean {
  return entry.plan === 'SKIP_IDENTICAL';
}

export function CatalogImportPanel({
  initialSourceKey,
  onImported,
  onClose,
}: {
  initialSourceKey?: string | null;
  onImported: () => void;
  onClose: () => void;
}) {
  const sourcesQuery = useQuery<SourcesResponse>('/api/v1/catalog-import/sources');
  const jobsQuery = useQuery<{ data: CatalogImportJob[] }>('/api/v1/catalog-import/jobs?limit=15', 30000);

  const sourcesData = isSourcesResponse(sourcesQuery.data) ? sourcesQuery.data : null;
  const sources = sourcesData?.sources ?? [];
  const jobs = isJobsResponse(jobsQuery.data) ? jobsQuery.data.data : [];

  const [selectedSourceKey, setSelectedSourceKey] = useState<string>(initialSourceKey ?? '');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'ACTIVE' | 'PAUSED' | 'CLOSED'>('ALL');
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [applyInitialStock, setApplyInitialStock] = useState(false);
  const [pageOffset, setPageOffset] = useState(0);
  const [cursorStack, setCursorStack] = useState<string[]>([]);
  const [activeCursor, setActiveCursor] = useState<string | null>(null);

  const [selectedMap, setSelectedMap] = useState<Record<string, EvaluatedCatalogItem>>({});
  const [skuOverrides, setSkuOverrides] = useState<Record<string, string>>({});
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [mutation, setMutation] = useState<Mutation | null>(null);

  useEffect(() => {
    if (initialSourceKey) {
      setSelectedSourceKey(initialSourceKey);
      return;
    }
    if (selectedSourceKey || sources.length === 0) return;
    if (sourcesData?.primaryReference) {
      const primaryKey = encodeSourceKey(sourcesData.primaryReference.kind, sourcesData.primaryReference.id);
      if (sources.some(s => encodeSourceKey(s.kind, s.id) === primaryKey)) {
        setSelectedSourceKey(primaryKey);
        return;
      }
    }
    const firstSupported = sources.find(s => s.supported);
    if (firstSupported) {
      setSelectedSourceKey(encodeSourceKey(firstSupported.kind, firstSupported.id));
    } else if (sources[0]) {
      setSelectedSourceKey(encodeSourceKey(sources[0].kind, sources[0].id));
    }
  }, [initialSourceKey, selectedSourceKey, sources, sourcesData]);

  const activeSource = useMemo(
    () => sources.find(s => encodeSourceKey(s.kind, s.id) === selectedSourceKey) ?? null,
    [sources, selectedSourceKey],
  );

  const browseUrl = useMemo(() => {
    if (!activeSource || !activeSource.supported) return null;
    const qs = new URLSearchParams({
      limit: '10',
      offset: String(pageOffset),
      status: statusFilter,
      applyInitialStock: applyInitialStock ? 'true' : 'false',
    });
    if (activeCursor) qs.set('cursor', activeCursor);
    if (appliedSearch.trim()) qs.set('q', appliedSearch.trim());
    return `/api/v1/catalog-import/sources/${activeSource.kind}/${activeSource.id}/items?${qs.toString()}`;
  }, [activeSource, pageOffset, activeCursor, statusFilter, appliedSearch, applyInitialStock]);

  const browseQuery = useQuery<CatalogImportBrowseResponse>(browseUrl);
  const browseData = isBrowseResponse(browseQuery.data) ? browseQuery.data : null;

  const jobDetailQuery = useQuery<CatalogImportJob>(activeJobId ? `/api/v1/catalog-import/jobs/${activeJobId}` : null);
  const activeJobDetail = jobDetailQuery.data && typeof jobDetailQuery.data === 'object' && 'id' in jobDetailQuery.data
    ? jobDetailQuery.data
    : null;

  // Remove da seleção qualquer item que já passou para SKIP_IDENTICAL (já no Hub)
  useEffect(() => {
    if (!browseData) return;
    setSelectedMap(prev => {
      let changed = false;
      const next = { ...prev };
      for (const entry of browseData.items) {
        const key = itemKey(entry);
        if (isAlreadyInHub(entry) && next[key]) {
          delete next[key];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [browseData]);

  const resetPagingAndSelection = () => {
    setPageOffset(0);
    setActiveCursor(null);
    setCursorStack([]);
    setSelectedMap({});
  };

  const handleSourceChange = (nextKey: string) => {
    setSelectedSourceKey(nextKey);
    resetPagingAndSelection();
    setSkuOverrides({});
  };

  const toggleItem = (entry: EvaluatedCatalogItem, checked: boolean) => {
    if (isAlreadyInHub(entry)) return;
    const key = itemKey(entry);
    setSelectedMap(prev => {
      const next = { ...prev };
      if (checked) next[key] = entry;
      else delete next[key];
      return next;
    });
  };

  const selectableOnPage = useMemo(
    () => (browseData?.items ?? []).filter(entry => !isAlreadyInHub(entry)),
    [browseData],
  );

  const toggleAllOnPage = (checked: boolean) => {
    if (!browseData) return;
    setSelectedMap(prev => {
      const next = { ...prev };
      for (const entry of selectableOnPage) {
        const key = itemKey(entry);
        if (checked) next[key] = entry;
        else delete next[key];
      }
      return next;
    });
  };

  const selectedList = Object.values(selectedMap);
  const allSelectableOnPageSelected = Boolean(
    selectableOnPage.length > 0 && selectableOnPage.every(entry => Boolean(selectedMap[itemKey(entry)])),
  );

  const confirmSelectedImport = () => {
    if (!activeSource || !activeSource.supported || selectedList.length === 0) return;
    const idempotencyKey = `imp-sel-${crypto.randomUUID()}`;
    const payload = {
      idempotencyKey,
      sourceKind: activeSource.kind,
      sourceId: activeSource.id,
      mode: 'SELECTED' as const,
      applyInitialStock,
      statusFilter,
      selectedItems: selectedList.map(entry => {
        const key = itemKey(entry);
        const override = skuOverrides[key]?.trim();
        return {
          externalItemId: entry.item.externalItemId,
          ...(entry.item.externalVariantId ? { externalVariantId: entry.item.externalVariantId } : {}),
          expectedRemoteRevision: entry.item.remoteRevision,
          ...(override ? { skuOverride: override } : {}),
        };
      }),
    };
    setMutation({
      title: `Importar ${selectedList.length} item(ns) · ${activeSource.name}`,
      description: applyInitialStock
        ? 'Confirma a importação dos itens selecionados aplicando o saldo inicial declarado somente para produtos novos (auditado como linha de base inicial). Não gera vendas, faturamentos, ERP_SYNC nem publica remotamente.'
        : 'Confirma a importação dos itens selecionados com estoque inicial 0 para produtos novos. Produtos com edições locais ou reservas ativas serão preservados.',
      submitLabel: 'Confirmar importação',
      run: async token => {
        const job = await api.post<CatalogImportJob>('/api/v1/catalog-import/jobs', payload, token);
        setActiveJobId(job.id);
        setSelectedMap({});
      },
      done: () => {
        browseQuery.reload();
        jobsQuery.reload();
        onImported();
      },
    });
  };

  const confirmAllImport = () => {
    if (!activeSource || !activeSource.supported) return;
    const idempotencyKey = `imp-all-${crypto.randomUUID()}`;
    const payload = {
      idempotencyKey,
      sourceKind: activeSource.kind,
      sourceId: activeSource.id,
      mode: 'ALL' as const,
      applyInitialStock,
      statusFilter,
      pageSize: 20,
      maxItems: 500,
    };
    setMutation({
      title: `Importar catálogo completo · ${activeSource.name}`,
      description:
        'Percorrerá as páginas disponíveis na origem em lotes de até 500 itens por etapa, com progresso persistido e retomável caso a origem seja maior ou ocorra falha parcial. Itens sem SKU ou com edições locais/reservas entram como conflito sem sobrescrever nada.',
      submitLabel: 'Iniciar importação completa',
      run: async token => {
        const job = await api.post<CatalogImportJob>('/api/v1/catalog-import/jobs', payload, token);
        setActiveJobId(job.id);
        setSelectedMap({});
      },
      done: () => {
        browseQuery.reload();
        jobsQuery.reload();
        onImported();
      },
    });
  };

  const resumeFailedJob = (job: CatalogImportJob) => {
    setMutation({
      title: `Retomar importação · ${job.sourceName}`,
      description:
        'Reprocessa eventuais itens pendentes ou com falha e continua do último cursor/página salvo, mantendo os filtros originais sem duplicar produtos ou reaplicar saldo inicial.',
      submitLabel: 'Retomar agora',
      run: async token => {
        const updated = await api.post<CatalogImportJob>(`/api/v1/catalog-import/jobs/${job.id}/resume`, {}, token);
        setActiveJobId(updated.id);
      },
      done: () => {
        browseQuery.reload();
        jobsQuery.reload();
        jobDetailQuery.reload();
        onImported();
      },
    });
  };

  return (
    <section className="import-workspace" aria-label="Assistente de importação de catálogo">
      <header className="import-workspace-header">
        <div className="import-workspace-title">
          <div className="workspace-badge-icon" aria-hidden="true">
            <Download size={20} />
          </div>
          <div>
            <span className="oh-overline">Assistente de importação · prévia somente leitura</span>
            <h2>Importar catálogo de origem conectada</h2>
            <p className="oh-hint">
              Visualize itens remotos do Mercado Livre ou do Mock ERP, resolva conflitos e confirme o que entra no catálogo canônico.
            </p>
          </div>
        </div>
        <div className="actions">
          <Button variant="ghost" onClick={onClose} aria-label="Fechar painel de importação">
            <X size={16} aria-hidden="true" />Fechar assistente
          </Button>
        </div>
      </header>

      <div className="import-workspace-body stack">
        <QueryState query={sourcesQuery}>
          {sources.length === 0 ? (
            <EmptyState
              headingLevel={3}
              title="Nenhuma origem conectada"
              description="Conecte uma loja Mercado Livre ou prepare um Mock ERP de teste na tela de Conexões para importar seu catálogo."
              action={<Link className="oh-button oh-button--primary" to="/connections">Ir para Conexões</Link>}
            />
          ) : (
            <>
              <div className="import-controls-bar">
                <div className="import-control-col">
                  <div className="field-icon-label">
                    <Store size={15} aria-hidden="true" />
                    <span>Passo 1 · Origem</span>
                  </div>
                  <Field
                    label="Origem do catálogo"
                    hint={activeSource?.isPrimaryReference ? 'Pré-selecionada como referência principal.' : 'Escolha qualquer loja ou ERP ativo.'}
                  >
                    <Select value={selectedSourceKey} onChange={e => handleSourceChange(e.target.value)}>
                      {sources.map(source => {
                        const key = encodeSourceKey(source.kind, source.id);
                        const tag = source.isPrimaryReference ? ' ★ Principal' : '';
                        const stateTag = source.supported ? '' : ' (indisponível)';
                        return (
                          <option key={key} value={key}>
                            {source.kind === 'CONNECTION' ? 'Loja' : 'ERP'} · {source.name}{tag}{stateTag}
                          </option>
                        );
                      })}
                    </Select>
                  </Field>
                </div>

                <div className="import-control-col">
                  <div className="field-icon-label">
                    <Filter size={15} aria-hidden="true" />
                    <span>Passo 2 · Situação</span>
                  </div>
                  <Field
                    label="Situação na origem"
                    hint="Anúncios inativos ou em revisão entram como rascunho."
                  >
                    <Select
                      value={statusFilter}
                      onChange={e => {
                        setStatusFilter(e.target.value as 'ALL' | 'ACTIVE' | 'PAUSED' | 'CLOSED');
                        resetPagingAndSelection();
                      }}
                    >
                      <option value="ALL">Todos (inclui pausados, em revisão e encerrados)</option>
                      <option value="ACTIVE">Somente ativos</option>
                      <option value="PAUSED">Pausados / inativos</option>
                      <option value="CLOSED">Encerrados</option>
                    </Select>
                  </Field>
                </div>

                <form
                  className="import-control-col"
                  onSubmit={event => {
                    event.preventDefault();
                    setAppliedSearch(searchInput);
                    resetPagingAndSelection();
                  }}
                >
                  <div className="field-icon-label">
                    <Search size={15} aria-hidden="true" />
                    <span>Passo 3 · Busca rápida</span>
                  </div>
                  <Field
                    label="Filtrar na página"
                    hint="Filtra por título, SKU ou ID externo."
                  >
                    <div className="input-with-action">
                      <Input
                        type="search"
                        value={searchInput}
                        onChange={e => setSearchInput(e.target.value)}
                        placeholder="Título, SKU ou ID externo"
                      />
                      <Button type="submit" variant="secondary">
                        <Search size={15} aria-hidden="true" />Filtrar
                      </Button>
                    </div>
                  </Field>
                </form>
              </div>

              {activeSource && (
                <div className="import-meta-strip">
                  <div className="actions">
                    <Badge value={activeSource.state} />
                    {activeSource.isPrimaryReference && (
                      <Badge value="PRIMARY" tone="success">
                        <Star size={12} aria-hidden="true" /> Referência principal
                      </Badge>
                    )}
                    <Badge value={activeSource.stockSemantics} tone="neutral" />
                  </div>
                  {activeSource.supported && (
                    <span className="oh-hint">{activeSource.stockSemanticsNotice}</span>
                  )}
                </div>
              )}

              {activeSource && !activeSource.supported && (
                <Alert title="Origem indisponível para importação" tone="warning">
                  {activeSource.unsupportedReason}{' '}
                  <Link to="/connections">Gerenciar em Conexões</Link>
                </Alert>
              )}

              {activeSource?.supported && (
                <div className="stack">
                  <div className="import-optin-bar">
                    <Checkbox
                      checked={applyInitialStock}
                      onChange={e => setApplyInitialStock(e.target.checked)}
                      label="Aplicar saldo inicial declarado somente para produtos novos"
                      description="Desmarcado por padrão. Cria linha de base auditada (INITIAL_BASELINE) apenas para SKUs novos, sem alterar reservas, sem gerar vendas e sem substituir reconciliação de ERP."
                    />
                  </div>

                  <div className="import-action-toolbar">
                    <div className="actions">
                      <Checkbox
                        checked={allSelectableOnPageSelected}
                        disabled={selectableOnPage.length === 0}
                        onChange={e => toggleAllOnPage(e.target.checked)}
                        label={
                          selectableOnPage.length === 0
                            ? 'Todos os itens desta página já estão no Hub'
                            : 'Selecionar página'
                        }
                      />
                      {browseData && (
                        <span className="oh-hint">
                          · {browseData.paging.total != null
                            ? `${number(browseData.paging.total)} item(ns) na origem`
                            : `${number(browseData.items.length)} item(ns) nesta página`}
                        </span>
                      )}
                    </div>
                    <div className="actions">
                      {browseData && selectableOnPage.length === 0 && !browseData.paging.hasMore ? (
                        <Badge value="SYNCED" tone="success">
                          <CheckCircle2 size={14} aria-hidden="true" />Catálogo desta origem já está no Hub
                        </Badge>
                      ) : (
                        <>
                          {selectableOnPage.length > 0 && (
                            <Button
                              disabled={selectedList.length === 0}
                              onClick={confirmSelectedImport}
                            >
                              <Download size={16} aria-hidden="true" />
                              Importar selecionados ({selectedList.length})
                            </Button>
                          )}
                          <Button
                            variant="secondary"
                            disabled={!browseData || (browseData.items.length === 0 && (browseData.paging.total ?? 0) === 0)}
                            onClick={confirmAllImport}
                          >
                            <PackageCheck size={16} aria-hidden="true" />
                            Importar todos
                          </Button>
                        </>
                      )}
                      <Refresh query={browseQuery} />
                    </div>
                  </div>

                  {browseData && (
                    <div className="import-summary-grid" aria-label="Resumo do plano desta página">
                      <div className="import-summary-chip">
                        <PlusCircle size={15} aria-hidden="true" />
                        <span>Criar: <strong>{browseData.summary.createCount}</strong></span>
                      </div>
                      <div className="import-summary-chip">
                        <Link2 size={15} aria-hidden="true" />
                        <span>Vincular: <strong>{browseData.summary.linkCount}</strong></span>
                      </div>
                      <div className="import-summary-chip">
                        <RefreshCw size={15} aria-hidden="true" />
                        <span>Atualizar: <strong>{browseData.summary.updateCount}</strong></span>
                      </div>
                      <div className="import-summary-chip">
                        <CheckCircle2 size={15} aria-hidden="true" />
                        <span>Já no Hub: <strong>{browseData.summary.skipCount}</strong></span>
                      </div>
                      <div className="import-summary-chip">
                        <AlertTriangle size={15} aria-hidden="true" />
                        <span>Conflitos: <strong>{browseData.summary.conflictCount}</strong></span>
                      </div>
                    </div>
                  )}

                  <QueryState query={browseQuery}>
                    {!browseData || browseData.items.length === 0 ? (
                      <EmptyState
                        headingLevel={3}
                        title="Nenhum item encontrado nesta origem"
                        description={
                          activeSource.kind === 'ERP'
                            ? 'Cadastre itens de teste no Mock ERP em Conexões para ensaiar a importação.'
                            : 'Nenhum anúncio retornado para os filtros atuais.'
                        }
                      />
                    ) : (
                      <div className="stack">
                        {browseData.items.map(entry => {
                          const key = itemKey(entry);
                          const alreadyImported = isAlreadyInHub(entry);
                          const isChecked = !alreadyImported && Boolean(selectedMap[key]);
                          const skuInputValue = skuOverrides[key] ?? '';
                          const needsManualSku = entry.conflictCode === 'MISSING_SKU';
                          const remoteInactive = entry.item.externalStatus !== 'ACTIVE';
                          return (
                            <div
                              className={`import-item-card${alreadyImported ? ' import-item-card--imported' : ''}${isChecked ? ' import-item-card--selected' : ''}`}
                              key={key}
                            >
                              <div className="import-item-grid">
                                <div className="import-item-check">
                                  <input
                                    type="checkbox"
                                    className="oh-check"
                                    checked={isChecked}
                                    disabled={alreadyImported}
                                    aria-label={
                                      alreadyImported
                                        ? `${entry.item.title} já está importado no Hub`
                                        : `Selecionar ${entry.item.title}`
                                    }
                                    title={alreadyImported ? 'Este item já foi importado e está idêntico no Hub' : undefined}
                                    onChange={e => toggleItem(entry, e.target.checked)}
                                  />
                                </div>

                                {entry.item.imageUrl && (
                                  <img
                                    src={entry.item.imageUrl}
                                    alt=""
                                    className="import-thumb"
                                    loading="lazy"
                                    referrerPolicy="no-referrer"
                                  />
                                )}

                                <div className="import-item-info">
                                  <div className="actions">
                                    <strong>{entry.item.title}</strong>
                                    {alreadyImported ? (
                                      <Badge value="SKIP_IDENTICAL" tone="success">
                                        <CheckCircle2 size={12} aria-hidden="true" /> Já no Hub
                                      </Badge>
                                    ) : (
                                      <Badge value={entry.plan} />
                                    )}
                                    <Badge value={entry.item.externalStatus}>
                                      No canal: {label(entry.item.externalStatus)}
                                    </Badge>
                                  </div>

                                  <div className="import-item-meta-line">
                                    <span><Tag size={13} aria-hidden="true" /> ID: <code>{entry.item.externalItemId}</code></span>
                                    {entry.item.externalVariantId ? (
                                      <span>Variação: <code>{entry.item.externalVariantId}</code></span>
                                    ) : null}
                                    {entry.item.variantLabel ? (
                                      <span>({entry.item.variantGroup ? `${entry.item.variantGroup}: ` : ''}{entry.item.variantLabel})</span>
                                    ) : null}
                                    <span>SKU: <code>{skuInputValue.trim() || entry.effectiveSku || 'Ausente'}</code></span>
                                  </div>

                                  {entry.matchedProduct && (
                                    <p className="oh-hint">
                                      No Hub: <code>{entry.matchedProduct.sku}</code> ({label(entry.matchedProduct.status)} · físico {entry.matchedProduct.currentStock} un. · reservado {entry.matchedProduct.reservedStock} un.)
                                      {alreadyImported ? ' — já importado; seleção bloqueada para evitar duplicidade.' : ''}
                                    </p>
                                  )}

                                  {!alreadyImported && remoteInactive && (
                                    <p className="oh-hint">
                                      Anúncio {label(entry.item.externalStatus).toLowerCase()} no canal: entrará como <strong>Rascunho</strong> no Hub com sincronização desativada.
                                    </p>
                                  )}

                                  {entry.conflictMessage && (
                                    <p className="import-conflict-text">{entry.conflictMessage}</p>
                                  )}

                                  {entry.item.missingFields.length > 0 && (
                                    <p className="oh-hint">Campos ausentes na origem: {entry.item.missingFields.join(', ')}</p>
                                  )}

                                  {needsManualSku && (
                                    <div className="sku-resolve-row">
                                      <Field label="Informar SKU canônico para resolver conflito">
                                        <Input
                                          value={skuInputValue}
                                          onChange={e => setSkuOverrides(prev => ({ ...prev, [key]: e.target.value }))}
                                          placeholder="Ex.: SKU-MANUAL-01"
                                          maxLength={100}
                                        />
                                      </Field>
                                    </div>
                                  )}
                                </div>

                                <div className="import-item-figures">
                                  <div className="import-figure-row">
                                    <Coins size={14} aria-hidden="true" />
                                    <strong>{currency(entry.item.priceCents)}</strong>
                                  </div>
                                  <div className="import-figure-row oh-hint">
                                    <Boxes size={14} aria-hidden="true" />
                                    <span>Origem: <strong>{number(entry.item.declaredStock)} un.</strong></span>
                                  </div>
                                  {!alreadyImported && (
                                    <div className="import-figure-row oh-hint">
                                      <span>Inicial Hub: <strong>{number(entry.proposedInitialStock)} un.</strong></span>
                                    </div>
                                  )}
                                </div>
                              </div>
                            </div>
                          );
                        })}

                        <div className="actions import-pager">
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={browseQuery.busy || (pageOffset === 0 && cursorStack.length === 0)}
                            onClick={() => {
                              if (cursorStack.length > 0) {
                                const nextStack = [...cursorStack];
                                const previousCursor = nextStack.pop() ?? null;
                                setCursorStack(nextStack);
                                setActiveCursor(previousCursor || null);
                              } else {
                                setPageOffset(prev => Math.max(0, prev - 10));
                              }
                            }}
                          >
                            Página anterior
                          </Button>
                          <span className="oh-hint">
                            Exibindo {pageOffset + 1}–{pageOffset + browseData.items.length}
                            {browseData.paging.total != null ? ` de ${number(browseData.paging.total)}` : ''}
                          </span>
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={browseQuery.busy || !browseData.paging.hasMore}
                            onClick={() => {
                              if (browseData.paging.nextCursor) {
                                setCursorStack(prev => [...prev, activeCursor ?? '']);
                                setActiveCursor(browseData.paging.nextCursor);
                              } else {
                                setPageOffset(prev => prev + browseData.paging.limit);
                              }
                            }}
                          >
                            Próxima página
                          </Button>
                        </div>
                      </div>
                    )}
                  </QueryState>
                </div>
              )}

              {jobs.length > 0 && (
                <details className="diagnostics import-history" open={jobs.some(j => j.resumable) || activeJobId !== null}>
                  <summary>
                    <div className="actions">
                      <History size={16} aria-hidden="true" />
                      <strong>Histórico de importações</strong>
                      <span className="oh-hint">({jobs.length} execução(ões) recente(s))</span>
                    </div>
                    <ChevronDown size={18} aria-hidden="true" />
                  </summary>
                  <div className="diagnostics-body stack">
                    <div className="stack">
                      {jobs.map(job => (
                        <div className="mapping-row import-job-row" key={job.id}>
                          <div className="stack-tight">
                            <div className="actions">
                              <strong>{job.sourceName}</strong>
                              <Badge value={job.status} />
                              <span className="oh-hint">
                                {job.mode === 'ALL' ? 'Importar todos' : 'Selecionados'} · {dateTime(job.createdAt)}
                              </span>
                            </div>
                            <p className="oh-hint">
                              Descobertos: {job.totalDiscovered} · Criados: {job.createdCount} · Vinculados: {job.linkedCount} · Atualizados: {job.updatedCount} · Ignorados: {job.skippedCount} · Conflitos: {job.conflictCount} · Falhas: {job.failedCount} · Páginas: {job.pagesProcessed}
                            </p>
                            {job.errorMessage && (
                              <p className="import-conflict-text">{job.errorMessage}</p>
                            )}
                          </div>
                          <div className="actions">
                            {job.resumable && (
                              <Button variant="secondary" size="sm" onClick={() => resumeFailedJob(job)}>
                                <RotateCcw size={14} aria-hidden="true" />Retomar importação
                              </Button>
                            )}
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => setActiveJobId(prev => prev === job.id ? null : job.id)}
                            >
                              <ChevronDown size={14} aria-hidden="true" />
                              {activeJobId === job.id ? 'Ocultar itens' : 'Ver itens'}
                            </Button>
                          </div>
                        </div>
                      ))}
                    </div>

                    {activeJobDetail?.items && (
                      <div className="stack-tight">
                        <h3>Detalhes da importação ({activeJobDetail.items.length} item(ns))</h3>
                        <ul className="audit-list">
                          {activeJobDetail.items.map(item => (
                            <li key={item.id}>
                              <div className="actions">
                                <strong>{item.title}</strong>
                                <Badge value={item.outcome} />
                                {item.effectiveSku && <code>{item.effectiveSku}</code>}
                              </div>
                              {item.errorMessage && <p className="oh-hint">{item.errorMessage}</p>}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                </details>
              )}
            </>
          )}
        </QueryState>
      </div>

      <MutationDialog key={mutation?.title ?? 'closed'} mutation={mutation} close={() => setMutation(null)} />
    </section>
  );
}
