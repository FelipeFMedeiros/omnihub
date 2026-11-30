import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Alert, Button, Card, Checkbox, DataTable, EmptyState, Field, Input, Select, Tabs } from '@omnihub/ui';
import {
  Archive,
  ArrowUpDown,
  Boxes,
  CheckCircle2,
  Clock,
  Coins,
  Download,
  Eye,
  EyeOff,
  History,
  Link2,
  Lock,
  Package,
  PackageOpen,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Send,
  Shield,
  ShieldCheck,
  Star,
  Tag,
  X,
} from 'lucide-react';
import { api } from '../api/client';
import { useQuery } from '../api/useQuery';
import type { Connection, Mapping, Movement, Page, Product, ProductStatus, WorkspaceCatalogSettings } from '../api/contracts';
import { Badge, currency, dateTime, label, modeLabel, MutationDialog, number, Pager, PageTitle, QueryState, Refresh, type Mutation } from '../components/shared';
import { ProductFormDialog } from '../components/ProductFormDialog';
import { CatalogImportPanel } from '../components/CatalogImportPanel';
import { ProductDestinationsPanel } from '../components/ProductDestinationsPanel';

export function pageOffset(value: string | null) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 && n <= 2147483637 ? n : 0;
}

function productStatusTone(status: ProductStatus): 'success' | 'warning' | 'neutral' {
  return status === 'ACTIVE' ? 'success' : status === 'DRAFT' ? 'warning' : 'neutral';
}

function productStatusLabel(status: ProductStatus): string {
  return status === 'ACTIVE' ? 'Ativo' : status === 'DRAFT' ? 'Rascunho' : 'Arquivado';
}

function isCatalogSettings(value: unknown): value is WorkspaceCatalogSettings {
  return Boolean(value && typeof value === 'object' && 'stockAuthority' in value && 'revision' in value);
}

function isProductRecord(value: unknown): value is Product {
  return Boolean(value && typeof value === 'object' && 'sku' in value && 'id' in value);
}

function formatDistinctVariation(p: Pick<Product, 'title' | 'variantGroup' | 'variantLabel'>): string | null {
  const cleanTitle = p.title.trim().toLowerCase();
  const group = p.variantGroup?.trim() ?? '';
  const variant = p.variantLabel?.trim() ?? '';
  const distinctGroup = group && group.toLowerCase() !== cleanTitle ? group : '';
  const parts = [distinctGroup, variant].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function InventoryControl() {
  const [params, setParams] = useSearchParams();
  const offset = pageOffset(params.get('offset'));
  const mapOffset = pageOffset(params.get('mappingsOffset'));
  const sku = params.get('sku');
  const qParam = params.get('q') ?? '';
  const statusParam = params.get('status') ?? 'ALL';
  const validStatus = ['ALL', 'ACTIVE', 'DRAFT', 'ARCHIVED'].includes(statusParam) ? statusParam : 'ALL';
  const tabParam = params.get('tab') === 'mappings' ? 'mappings' : 'catalog';

  const [searchInput, setSearchInput] = useState(qParam);
  useEffect(() => { setSearchInput(qParam); }, [qParam]);

  const inventoryUrl = `/api/v1/inventory?limit=10&offset=${offset}${qParam ? `&q=${encodeURIComponent(qParam)}` : ''}${validStatus !== 'ALL' ? `&status=${validStatus}` : ''}`;
  const inventory = useQuery<Page<Product>>(inventoryUrl, 30000);
  const detailQuery = useQuery<Product>(sku ? `/api/v1/inventory/by-sku/${encodeURIComponent(sku)}` : null, 30000);
  const mappings = useQuery<Page<Mapping>>(`/api/v1/dashboard/mappings?limit=10&offset=${mapOffset}`, 30000);
  const connections = useQuery<{ data: Connection[] }>('/api/v1/connections', 30000);
  const settingsQuery = useQuery<WorkspaceCatalogSettings>('/api/v1/workspace/catalog-settings', 30000);

  const [mutation, setMutation] = useState<Mutation | null>(null);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<Product | null>(null);
  const [publishing, setPublishing] = useState(false);
  const importSourceParam = params.get('importSource');
  const [importing, setImporting] = useState(Boolean(importSourceParam));
  const detailRef = useRef<HTMLElement | null>(null);
  const previousSkuRef = useRef<string | null>(sku);

  useEffect(() => {
    if (importSourceParam) setImporting(true);
  }, [importSourceParam]);

  useEffect(() => {
    if (sku && sku !== previousSkuRef.current) {
      const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      requestAnimationFrame(() => {
        detailRef.current?.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'start' });
      });
    }
    previousSkuRef.current = sku;
  }, [sku]);

  const closeDetail = () => setParams(previous => {
    const p = new URLSearchParams(previous);
    p.delete('sku');
    p.delete('ledgerOffset');
    return p;
  });

  const toggleProductDetail = (targetSku: string) => {
    if (sku === targetSku) closeDetail();
    else change('sku', targetSku);
  };

  const settings = isCatalogSettings(settingsQuery.data) ? settingsQuery.data : null;
  const pageProducts = inventory.data?.data ?? [];
  const pageMatch = pageProducts.find(p => p.sku === sku);
  const selected = isProductRecord(detailQuery.data) ? detailQuery.data : pageMatch;
  const hasFilters = Boolean(qParam.trim()) || validStatus !== 'ALL';
  const mappingsList = mappings.data?.data ?? [];

  const totals = pageProducts.reduce(
    (acc, item) => ({
      physical: acc.physical + item.currentStock,
      reserved: acc.reserved + item.reservedStock,
      available: acc.available + item.availableStock,
    }),
    { physical: 0, reserved: 0, available: 0 },
  );

  const change = (key: string, value: string) => setParams(previous => {
    const next = new URLSearchParams(previous);
    next.set(key, value);
    return next;
  });

  const applyFilters = (nextQ: string, nextStatus: string) => {
    setParams(previous => {
      const next = new URLSearchParams(previous);
      if (nextQ.trim()) next.set('q', nextQ.trim()); else next.delete('q');
      if (nextStatus !== 'ALL') next.set('status', nextStatus); else next.delete('status');
      next.set('offset', '0');
      next.delete('sku');
      next.delete('ledgerOffset');
      return next;
    });
  };

  const reloadAll = () => {
    inventory.reload();
    if (sku) detailQuery.reload();
    mappings.reload();
    settingsQuery.reload();
  };

  const createMapping = (product: Product) => {
    const shops = connections.data?.data.filter(c => c.platform === 'MERCADO_LIVRE' && c.state === 'ACTIVE' && c.status === 'CONNECTED') ?? [];
    const isDraft = product.status === 'DRAFT';
    setMutation({
      title: `Vincular anúncio · ${product.sku}`,
      description: 'O vínculo resolve o anúncio desta loja para o SKU canônico. Não importa estoque ou catálogo. A sincronização usa o saldo autorizado pelo servidor.',
      fields: (
        <>
          <Field label="Loja Mercado Livre" required>
            <Select name="connectionId" required defaultValue="">
              <option value="" disabled>Selecione a loja</option>
              {shops.map(c => <option value={c.id} key={c.id}>{c.name} · {modeLabel(c.transportMode)}</option>)}
            </Select>
          </Field>
          {!shops.length && (
            <Alert title="Conecte uma loja primeiro" tone="warning">
              Nenhuma loja Mercado Livre ativa foi encontrada.
            </Alert>
          )}
          <Field label="ID do anúncio" hint="Identificador do anúncio, por exemplo MLB1234567890. Não informe uma URL." required>
            <Input name="externalItemId" required maxLength={150} />
          </Field>
          <Field label="ID da variação" hint="Deixe vazio para anúncio sem variação.">
            <Input name="externalVariantId" maxLength={100} />
          </Field>
          <Field
            label="Sincronização de saldo"
            hint={isDraft ? 'Produtos em rascunho devem iniciar com sincronização desabilitada.' : undefined}
          >
            <Select name="syncEnabled" defaultValue={isDraft ? 'N' : 'Y'}>
              {!isDraft && <option value="Y">Habilitada</option>}
              <option value="N">Desabilitada</option>
            </Select>
          </Field>
        </>
      ),
      run: (token, data) => api.post('/api/v1/dashboard/mappings', {
        connectionId: data.get('connectionId'),
        productId: product.id,
        marketplace: 'MERCADO_LIVRE',
        externalItemId: data.get('externalItemId'),
        externalVariantId: data.get('externalVariantId'),
        syncEnabled: data.get('syncEnabled'),
      }, token),
      done: reloadAll,
    });
  };

  const openStockAdjustment = (product: Product) => {
    const movementId = crypto.randomUUID();
    setMutation({
      title: `Ajustar saldo físico · ${product.sku}`,
      description: `Registra movimentação manual identificada no livro de movimentações (revisão ${product.revision}). O saldo reservado (${product.reservedStock} un.) nunca é editado manualmente.`,
      submitLabel: 'Registrar movimentação',
      fields: (
        <>
          <Field label="Tipo de movimentação" required>
            <Select name="direction" defaultValue="IN">
              <option value="IN">Entrada física (+)</option>
              <option value="OUT">Saída física (-)</option>
            </Select>
          </Field>
          <Field
            label="Quantidade (unidades)"
            required
            hint={`Saldo físico atual: ${product.currentStock} un. · Reservado: ${product.reservedStock} un. (mínimo físico permitido).`}
          >
            <Input name="quantity" type="number" min={1} step={1} required defaultValue="1" />
          </Field>
          <Field label="Motivo / observação (opcional)" hint="Fica registrado no histórico de movimentações.">
            <Input name="note" maxLength={200} placeholder="Ex.: Contagem de inventário" />
          </Field>
        </>
      ),
      run: (token, data) => {
        const direction = data.get('direction') === 'OUT' ? -1 : 1;
        const qty = Number(data.get('quantity'));
        const note = String(data.get('note') ?? '').trim() || null;
        return api.post(
          `/api/v1/inventory/items/${product.id}/stock-adjustments`,
          { movementId, delta: direction * qty, expectedRevision: product.revision, note },
          token,
        );
      },
      done: reloadAll,
    });
  };

  const openArchiveDialog = (product: Product) => {
    const hasActiveSyncs = product.activeSyncMappingsCount > 0;
    setMutation({
      title: `Arquivar produto · ${product.sku}`,
      description: 'Arquivar retira o produto do catálogo operacional, preservando pedidos, histórico, livro de movimentações e vínculos. Nenhum anúncio externo é apagado.',
      submitLabel: 'Confirmar arquivamento',
      fields: (
        <>
          {product.reservedStock > 0 && (
            <Alert title="Reservas ativas impedem o arquivamento" tone="danger">
              Este produto possui {product.reservedStock} unidade(s) reservada(s). Conclua ou cancele os pedidos em aberto antes de arquivar.
            </Alert>
          )}
          {hasActiveSyncs && (
            <>
              <Alert title="Pendências de sincronização em canais" tone="warning">
                Há {product.activeSyncMappingsCount} vínculo(s) com sincronização de saldo ativa. Desative-os para arquivar; os anúncios externos não serão apagados.
              </Alert>
              <Checkbox
                name="disableActiveSyncs"
                value="true"
                defaultChecked
                label="Desativar sincronização dos vínculos ativos ao arquivar"
                description="Mantém os vínculos registrados para histórico e interrompe envios futuros de saldo."
              />
            </>
          )}
        </>
      ),
      run: (token, data) => api.post(
        `/api/v1/inventory/items/${product.id}/archive`,
        {
          expectedRevision: product.revision,
          disableActiveSyncs: data.get('disableActiveSyncs') === 'true',
        },
        token,
      ),
      done: reloadAll,
    });
  };

  const openRestoreDialog = (product: Product) => {
    setMutation({
      title: `Restaurar produto · ${product.sku}`,
      description: 'Restaura o produto no catálogo canônico sem reativar automaticamente a sincronização dos vínculos de canais.',
      submitLabel: 'Restaurar produto',
      fields: (
        <Field label="Situação após restauração">
          <Select name="status" defaultValue="DRAFT">
            <option value="DRAFT">Rascunho (recomendado para revisão)</option>
            <option value="ACTIVE">Ativo</option>
          </Select>
        </Field>
      ),
      run: (token, data) => api.post(
        `/api/v1/inventory/items/${product.id}/restore`,
        { expectedRevision: product.revision, status: data.get('status') },
        token,
      ),
      done: reloadAll,
    });
  };

  const toggleMappingSync = (mapping: Mapping) => {
    const nextEnabled = mapping.syncEnabled === 'Y' ? 'N' : 'Y';
    setMutation({
      title: `${nextEnabled === 'Y' ? 'Ativar' : 'Desativar'} sincronização · ${mapping.sku}`,
      description: nextEnabled === 'N'
        ? `Interrompe o envio automático de saldo para ${mapping.externalItemId}. O vínculo permanece registrado e o anúncio externo não é apagado.`
        : `Habilita o envio de saldo disponível calculado pelo Hub para ${mapping.externalItemId}. Exige produto e conexão ativos.`,
      submitLabel: nextEnabled === 'Y' ? 'Ativar sincronização' : 'Desativar sincronização',
      run: token => api.patch(`/api/v1/dashboard/mappings/${mapping.id}/sync`, { syncEnabled: nextEnabled }, token),
      done: reloadAll,
    });
  };

  const erpManagedPhysical = settings?.stockAuthority === 'ERP';
  const selectedVariation = selected ? formatDistinctVariation(selected) : null;
  const activeMlShops = (connections.data?.data ?? []).filter(
    c => c.platform === 'MERCADO_LIVRE' && c.state === 'ACTIVE' && c.status === 'CONNECTED',
  );
  const selectedMappings = selected ? mappingsList.filter(m => m.productId === selected.id) : [];
  const hasUnlinkedActiveShop = activeMlShops.some(
    shop => !selectedMappings.some(m => m.connectionId === shop.id),
  );
  const canLinkAnotherListing = Boolean(
    selected && (selected.mappingsCount === 0 || hasUnlinkedActiveShop),
  );

  const catalogTabContent = (
    <div className="stack">
      <form
        className="catalog-toolbar"
        role="search"
        aria-label="Filtrar catálogo canônico"
        onSubmit={event => {
          event.preventDefault();
          applyFilters(searchInput, validStatus);
        }}
      >
        <Field label="Buscar no catálogo">
          <Input
            type="search"
            value={searchInput}
            onChange={e => setSearchInput(e.target.value)}
            placeholder="SKU, título ou grupo de variação"
          />
        </Field>
        <Field label="Situação">
          <Select
            value={validStatus}
            onChange={e => applyFilters(searchInput, e.target.value)}
          >
            <option value="ALL">Todas as situações</option>
            <option value="ACTIVE">Ativos</option>
            <option value="DRAFT">Rascunhos</option>
            <option value="ARCHIVED">Arquivados</option>
          </Select>
        </Field>
        <div className="actions toolbar-actions">
          <Button type="submit" variant="secondary">
            <Search size={16} aria-hidden="true" />Buscar
          </Button>
          {hasFilters && (
            <Button
              variant="ghost"
              onClick={() => {
                setSearchInput('');
                applyFilters('', 'ALL');
              }}
            >
              Limpar filtros
            </Button>
          )}
        </div>
      </form>

      <QueryState query={inventory}>
        {pageProducts.length === 0 ? (
          hasFilters ? (
            <EmptyState
              headingLevel={2}
              title="Nenhum produto encontrado"
              description="Nenhum SKU ou título corresponde aos filtros aplicados."
              action={
                <Button variant="secondary" onClick={() => { setSearchInput(''); applyFilters('', 'ALL'); }}>
                  Limpar filtros
                </Button>
              }
            />
          ) : (
            <EmptyState
              headingLevel={2}
              title="Ainda não há registros"
              description="Cadastre seu primeiro produto diretamente no Hub ou importe de uma loja ou Mock ERP conectado."
              action={
                <div className="actions">
                  <Button variant="secondary" onClick={() => setImporting(true)}>
                    <Download size={16} aria-hidden="true" />Importar catálogo
                  </Button>
                  <Button onClick={() => setCreating(true)}>
                    <Plus size={16} aria-hidden="true" />Cadastrar primeiro produto
                  </Button>
                </div>
              }
            />
          )
        ) : (
          <>
            <div className="stock-table">
              <DataTable
                data={pageProducts}
                getRowKey={p => p.id}
                caption="Estoque canônico · valores em unidades"
                columns={[
                  {
                    key: 'product',
                    label: 'Produto / SKU',
                    render: p => {
                      const variation = formatDistinctVariation(p);
                      const isCurrent = sku === p.sku;
                      return (
                        <div className="product-cell">
                          <div className="product-header-badges">
                            <strong>{p.title}</strong>
                            <Badge value={p.status} tone={productStatusTone(p.status ?? 'ACTIVE')}>
                              {productStatusLabel(p.status ?? 'ACTIVE')}
                            </Badge>
                            {isCurrent && (
                              <Badge value="SELECTED" tone="neutral">Selecionado</Badge>
                            )}
                          </div>
                          <p className="muted mono">{p.sku}</p>
                          {variation && <p className="oh-hint">{variation}</p>}
                        </div>
                      );
                    },
                  },
                  { key: 'price', label: 'Preço base', align: 'right', render: p => currency(p.basePriceCents) },
                  { key: 'current', label: 'Físico', align: 'right', render: p => p.currentStock },
                  { key: 'reserved', label: 'Reservado', align: 'right', render: p => p.reservedStock },
                  { key: 'safety', label: 'Segurança', align: 'right', render: p => p.safetyStock },
                  { key: 'available', label: 'Disponível', align: 'right', render: p => <strong>{p.availableStock}</strong> },
                  {
                    key: 'detail',
                    label: 'Detalhes',
                    render: p => {
                      const isCurrent = sku === p.sku;
                      return (
                        <Button
                          variant={isCurrent ? 'primary' : 'secondary'}
                          size="sm"
                          onClick={() => toggleProductDetail(p.sku)}
                          aria-label={isCurrent ? `Ocultar visualização de ${p.sku}` : `Ver produto ${p.sku}`}
                          aria-expanded={isCurrent}
                        >
                          {isCurrent ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
                          {isCurrent ? 'Ocultar visualização' : 'Ver produto'}
                        </Button>
                      );
                    },
                  },
                ]}
              />
            </div>

            <div className="stock-mobile">
              {pageProducts.map(p => {
                const variation = formatDistinctVariation(p);
                const isCurrent = sku === p.sku;
                return (
                  <Card key={p.id} title={p.title} description={p.sku}>
                    <div className="stack">
                      <div className="actions">
                        <Badge value={p.status} tone={productStatusTone(p.status ?? 'ACTIVE')}>
                          {productStatusLabel(p.status ?? 'ACTIVE')}
                        </Badge>
                        <span className="muted">{currency(p.basePriceCents)}</span>
                      </div>
                      {variation && <p className="oh-hint">{variation}</p>}
                      <dl className="facts">
                        <dt>Disponível</dt><dd><strong>{p.availableStock} un.</strong></dd>
                        <dt>Físico</dt><dd>{p.currentStock}</dd>
                        <dt>Reservado</dt><dd>{p.reservedStock}</dd>
                        <dt>Segurança</dt><dd>{p.safetyStock}</dd>
                      </dl>
                      <Button
                        variant={isCurrent ? 'primary' : 'secondary'}
                        onClick={() => toggleProductDetail(p.sku)}
                        aria-label={isCurrent ? `Ocultar visualização de ${p.sku}` : `Ver produto ${p.sku}`}
                        aria-expanded={isCurrent}
                      >
                        {isCurrent ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
                        {isCurrent ? 'Ocultar visualização' : 'Ver produto'}
                      </Button>
                    </div>
                  </Card>
                );
              })}
            </div>
          </>
        )}
      </QueryState>

      <Pager
        context="produtos"
        offset={offset}
        length={pageProducts.length}
        busy={inventory.busy}
        onChange={value => {
          setParams(previous => {
            const p = new URLSearchParams(previous);
            p.set('offset', String(value));
            p.delete('sku');
            p.delete('ledgerOffset');
            return p;
          });
        }}
      />

      {sku && (
        <section ref={detailRef} className="product-detail-workspace stack" aria-label={`Detalhes de ${sku}`}>
          <header className="product-detail-header">
            <div className="product-detail-heading">
              <div className="workspace-badge-icon" aria-hidden="true">
                <PackageOpen size={20} />
              </div>
              <div>
                <span className="oh-overline">Detalhes do produto selecionado</span>
                <h2>{selected?.title ?? sku}</h2>
                <p className="oh-hint">
                  SKU <code>{sku}</code>
                  {selected?.revision ? ` · Revisão ${selected.revision}` : ''}
                </p>
              </div>
            </div>
            <Button
              variant="ghost"
              size="sm"
              onClick={closeDetail}
            >
              <X size={16} aria-hidden="true" />Fechar detalhes
            </Button>
          </header>

          <div className="product-detail-body stack">
            {selected ? (
              <>
                <div className="product-meta">
                  {selected.imageUrl && (
                    <img
                      className="product-thumb"
                      src={selected.imageUrl}
                      alt={selected.title}
                      referrerPolicy="no-referrer"
                    />
                  )}
                  <div className="stack-tight product-meta-copy">
                    <div className="actions">
                      <Badge value={selected.status} tone={productStatusTone(selected.status ?? 'ACTIVE')}>
                        No Hub: {productStatusLabel(selected.status ?? 'ACTIVE')}
                      </Badge>
                      {selected.provenance && (
                        <span className="environment">
                          <Tag size={12} aria-hidden="true" /> Origem: {label(selected.provenance.source)}
                          {selected.provenance.externalRef ? ` (${selected.provenance.externalRef})` : ''}
                        </span>
                      )}
                    </div>
                    {selectedVariation && (
                      <p className="oh-hint">Variação: {selectedVariation}</p>
                    )}
                    {selected.description && <p className="product-description">{selected.description}</p>}
                    {selected.mappingsCount > 0 && (
                      <p className="oh-hint">
                        A situação acima refere-se ao catálogo no Hub; acompanhe publicação, overrides por canal, conflitos e sincronização remota em <strong>Destinos e sincronização</strong> abaixo.
                      </p>
                    )}
                  </div>
                </div>

                {selected.status === 'ARCHIVED' && (
                  <Alert title="Produto arquivado" tone="warning">
                    Pedidos, reservas passadas e movimentações continuam preservados.{' '}
                    {selected.mappingsCount > 0
                      ? `Há ${selected.mappingsCount} vínculo(s) registrado(s) sem sincronização ativa; nenhum anúncio externo foi apagado.`
                      : 'Sem vínculos de canais registrados.'}
                  </Alert>
                )}

                <div className="detail-kpi-grid" role="group" aria-label="Saldos do produto">
                  <div className="detail-kpi-tile">
                    <span className="detail-kpi-label"><Boxes size={14} aria-hidden="true" />Físico</span>
                    <strong className="detail-kpi-value">{selected.currentStock} un.</strong>
                  </div>
                  <div className="detail-kpi-tile">
                    <span className="detail-kpi-label"><Lock size={14} aria-hidden="true" />Reservado</span>
                    <strong className="detail-kpi-value">{selected.reservedStock} un.</strong>
                    <span className="oh-hint">Controlado por pedidos</span>
                  </div>
                  <div className="detail-kpi-tile">
                    <span className="detail-kpi-label"><Shield size={14} aria-hidden="true" />Segurança</span>
                    <strong className="detail-kpi-value">{selected.safetyStock} un.</strong>
                  </div>
                  <div className="detail-kpi-tile detail-kpi-tile--highlight">
                    <span className="detail-kpi-label"><CheckCircle2 size={14} aria-hidden="true" />Disponível</span>
                    <strong className="detail-kpi-value">{selected.availableStock} un.</strong>
                  </div>
                </div>

                <div className="detail-meta-pills">
                  <span><Coins size={14} aria-hidden="true" /> Preço base: <strong>{currency(selected.basePriceCents)}</strong></span>
                  <span><Link2 size={14} aria-hidden="true" /> Vínculos: <strong>{selected.mappingsCount ?? 0}</strong> ({selected.activeSyncMappingsCount ?? 0} com sync ativa)</span>
                  <span><Clock size={14} aria-hidden="true" /> Atualizado: <strong>{dateTime(selected.updatedAt)}</strong></span>
                  {selected.archivedAt && (
                    <span><Archive size={14} aria-hidden="true" /> Arquivado: <strong>{dateTime(selected.archivedAt)}</strong></span>
                  )}
                </div>

                {erpManagedPhysical && selected.status !== 'ARCHIVED' && (
                  <Alert title="Ajuste manual bloqueado pela política de estoque" tone="info">
                    A origem do estoque físico está configurada no ERP dedicado. Para ajustar manualmente no Hub, altere a política em{' '}
                    <Link to="/connections">Conexões</Link> quando não houver pendências.
                  </Alert>
                )}

                <div className="actions detail-action-bar">
                  {selected.status !== 'ARCHIVED' ? (
                    <>
                      <Button onClick={() => setPublishing(true)}>
                        <Send size={16} aria-hidden="true" />Publicar em…
                      </Button>
                      <Button variant="secondary" onClick={() => setEditing(selected)}>
                        <Pencil size={16} aria-hidden="true" />Editar produto
                      </Button>
                      {!erpManagedPhysical && (
                        <Button
                          variant="secondary"
                          onClick={() => openStockAdjustment(selected)}
                        >
                          <ArrowUpDown size={16} aria-hidden="true" />Ajustar saldo físico
                        </Button>
                      )}
                      {canLinkAnotherListing ? (
                        <Button variant="secondary" onClick={() => createMapping(selected)}>
                          <Plus size={16} aria-hidden="true" />Vincular anúncio
                        </Button>
                      ) : (
                        <Button variant="ghost" onClick={() => change('tab', 'mappings')}>
                          <Link2 size={16} aria-hidden="true" />Ver vínculos ({selected.mappingsCount})
                        </Button>
                      )}
                      <Button variant="danger" onClick={() => openArchiveDialog(selected)}>
                        <Archive size={16} aria-hidden="true" />Arquivar produto
                      </Button>
                    </>
                  ) : (
                    <Button variant="secondary" onClick={() => openRestoreDialog(selected)}>
                      <RotateCcw size={16} aria-hidden="true" />Restaurar produto
                    </Button>
                  )}
                </div>

                <hr className="workspace-divider-line" />

                <ProductDestinationsPanel
                  key={selected.id}
                  product={selected}
                  publishOpen={publishing}
                  onPublishOpenChange={setPublishing}
                  onChanged={reloadAll}
                />
              </>
            ) : (
              <p className="muted">
                {detailQuery.busy
                  ? 'Consultando detalhes do produto na sessão autenticada…'
                  : 'Produto fora da página de estoque atual. O histórico abaixo consulta o SKU na sessão autenticada.'}
              </p>
            )}

            <hr className="workspace-divider-line" />

            <Ledger
              sku={sku}
              offset={pageOffset(params.get('ledgerOffset'))}
              refreshKey={selected?.revision ?? 0}
              onOffset={n => change('ledgerOffset', String(n))}
            />
          </div>
        </section>
      )}
    </div>
  );

  const mappingsTabContent = (
    <Card
      title="Mapeamentos de anúncios"
      description="Vínculos entre SKUs canônicos e anúncios externos. A sincronização de saldo do Hub é independente de revisões ou pausas aplicadas pelo marketplace."
      action={<Refresh query={mappings} />}
    >
      <QueryState query={mappings} empty={mappingsList.length === 0}>
        <div className="mapping-list">
          {mappingsList.map(m => (
            <article className="mapping-row" key={m.id}>
              <div className="stack-tight">
                <div className="actions">
                  <h3>{m.sku}</h3>
                  <Badge value={m.marketplace} tone="neutral">{m.marketplace === 'MERCADO_LIVRE' ? 'Mercado Livre' : m.marketplace}</Badge>
                </div>
                <p>{connections.data?.data.find(c => c.id === m.connectionId)?.name ?? `Loja ${m.connectionId}`}</p>
                <p className="muted">
                  ID: <code>{m.externalItemId}</code>
                  {m.externalVariantId ? <> · variação <code>{m.externalVariantId}</code></> : ' · anúncio sem variação'}
                </p>
              </div>
              <div className="mapping-meta">
                {m.implementation === 'NOT_IMPLEMENTED' ? (
                  <Badge value="NOT_IMPLEMENTED" />
                ) : m.syncEnabled === 'Y' ? (
                  <Badge value="SYNC_ACTIVE" tone="success">Sync ativa</Badge>
                ) : (
                  <Badge value="SYNC_DISABLED" tone="neutral">Sync desativada</Badge>
                )}
                <p>Último saldo enviado: {m.lastSyncQuantity == null ? 'Sem envio' : `${m.lastSyncQuantity} un.`}</p>
                <p className="muted">
                  {dateTime(m.lastSyncedAt)}
                  {m.lastSyncError ? ` · ${m.lastSyncError}` : ''}
                </p>
                {m.implementation === 'IMPLEMENTED' && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => toggleMappingSync(m)}
                  >
                    {m.syncEnabled === 'Y' ? 'Desativar sincronização' : 'Ativar sincronização'}
                  </Button>
                )}
              </div>
            </article>
          ))}
        </div>
      </QueryState>
      <Pager
        context="mapeamentos"
        offset={mapOffset}
        length={mappingsList.length}
        busy={mappings.busy}
        onChange={n => change('mappingsOffset', String(n))}
      />
    </Card>
  );

  return (
    <div className="stack page">
      <PageTitle
        eyebrow="Catálogo central"
        title="Estoque canônico"
        description="Cadastre produtos, acompanhe saldos e gerencie vínculos rastreáveis por canal."
      >
        <div className="actions">
          <Button variant={importing ? 'primary' : 'secondary'} onClick={() => setImporting(prev => !prev)}>
            <Download size={18} aria-hidden="true" />
            {importing ? 'Ocultar importação' : 'Importar catálogo'}
          </Button>
          <Button onClick={() => setCreating(true)}>
            <Plus size={18} aria-hidden="true" />Novo produto
          </Button>
          <Refresh query={inventory} />
        </div>
      </PageTitle>

      {settings?.primarySelectionPending && (
        <Alert title="Nova conexão principal necessária" tone="warning">
          {label(settings.primaryPendingReason)} Nenhuma outra fonte foi selecionada automaticamente.{' '}
          <Link to="/connections">Escolher em Conexões</Link>
        </Alert>
      )}

      {importing && (
        <>
          <CatalogImportPanel
            initialSourceKey={importSourceParam}
            onImported={reloadAll}
            onClose={() => {
              setImporting(false);
              if (importSourceParam) {
                setParams(prev => {
                  const next = new URLSearchParams(prev);
                  next.delete('importSource');
                  return next;
                });
              }
            }}
          />
          <div className="section-divider-label" role="separator">
            <span>Seu catálogo no Hub</span>
          </div>
        </>
      )}

      <div className="inventory-kpi-grid" role="region" aria-label="Resumo do estoque na página">
        <div className="inventory-kpi-card">
          <span className="detail-kpi-label"><Package size={15} aria-hidden="true" />Produtos na página</span>
          <strong className="inventory-kpi-value">{number(pageProducts.length)}</strong>
        </div>
        <div className="inventory-kpi-card">
          <span className="detail-kpi-label"><Boxes size={15} aria-hidden="true" />Físico somado</span>
          <strong className="inventory-kpi-value">{number(totals.physical)} <span>un.</span></strong>
        </div>
        <div className="inventory-kpi-card">
          <span className="detail-kpi-label"><Lock size={15} aria-hidden="true" />Reservado</span>
          <strong className="inventory-kpi-value">{number(totals.reserved)} <span>un.</span></strong>
        </div>
        <div className="inventory-kpi-card inventory-kpi-card--accent">
          <span className="detail-kpi-label"><CheckCircle2 size={15} aria-hidden="true" />Disponível</span>
          <strong className="inventory-kpi-value">{number(totals.available)} <span>un.</span></strong>
        </div>
      </div>

      <div className="policy-strip" role="region" aria-label="Política de catálogo e estoque">
        <div className="policy-strip-item">
          <div className="field-icon-label">
            <Star size={14} aria-hidden="true" />
            <span className="oh-overline">Referência principal de entrada</span>
          </div>
          <p>
            <strong>
              {settings?.primarySource
                ? `${settings.primarySource.name} (${label(settings.primarySource.kind)})`
                : 'Não definida'}
            </strong>
          </p>
          <p className="oh-hint">
            Pré-seleciona a origem de importações futuras sem alterar o estoque físico.{' '}
            <Link to="/connections">Configurar em Conexões</Link>
          </p>
        </div>
        <div className="policy-strip-item">
          <div className="field-icon-label">
            <ShieldCheck size={14} aria-hidden="true" />
            <span className="oh-overline">Origem do estoque físico</span>
          </div>
          <p><strong>{label(settings?.stockAuthority ?? 'HUB')}</strong></p>
          <p className="oh-hint">
            Disponível é sempre calculado pelo Hub considerando físico, reservas e margem de segurança.
          </p>
        </div>
      </div>

      <Tabs
        label="Seções do estoque canônico"
        value={tabParam}
        onValueChange={nextTab => change('tab', nextTab)}
        items={[
          {
            id: 'catalog',
            label: `Catálogo de produtos (${pageProducts.length})`,
            content: catalogTabContent,
          },
          {
            id: 'mappings',
            label: `Vínculos de anúncios (${mappingsList.length})`,
            content: mappingsTabContent,
          },
        ]}
      />

      <MutationDialog key={mutation?.title ?? 'closed'} mutation={mutation} close={() => setMutation(null)} />
      {creating && (
        <ProductFormDialog
          close={() => setCreating(false)}
          saved={savedProduct => {
            reloadAll();
            setParams(prev => {
              const next = new URLSearchParams(prev);
              next.set('tab', 'catalog');
              next.set('sku', savedProduct.sku);
              return next;
            });
          }}
        />
      )}
      {editing && (
        <ProductFormDialog
          product={editing}
          close={() => setEditing(null)}
          saved={savedProduct => {
            reloadAll();
            change('sku', savedProduct.sku);
          }}
        />
      )}
    </div>
  );
}

function Ledger({ sku, offset, refreshKey, onOffset }: { sku: string; offset: number; refreshKey: number; onOffset: (n: number) => void }) {
  const ledger = useQuery<Page<Movement>>(`/api/v1/inventory/${encodeURIComponent(sku)}/ledger?limit=10&offset=${offset}`, 30000);
  useEffect(() => {
    if (refreshKey > 0) ledger.reload();
  }, [refreshKey]);
  return (
    <div className="stack">
      <div className="section-heading">
        <div className="ledger-heading">
          <History size={18} aria-hidden="true" />
          <div>
            <h3>Livro de movimentações</h3>
            <p className="oh-hint">availableAfter é físico menos reservado, sem descontar a segurança.</p>
          </div>
        </div>
        <Refresh query={ledger} />
      </div>
      <QueryState query={ledger} empty={ledger.data?.data.length === 0}>
        <DataTable
          data={ledger.data?.data ?? []}
          getRowKey={m => m.id}
          caption={`Movimentações de ${sku}`}
          columns={[
            {
              key: 'reason',
              label: 'Motivo',
              render: m => (
                <div>
                  <strong>{label(m.reason)}</strong>
                  {m.note && <p className="oh-hint">{m.note}</p>}
                </div>
              ),
            },
            { key: 'delta', label: 'Delta disponível', align: 'right', render: m => m.delta > 0 ? `+${m.delta}` : m.delta },
            { key: 'after', label: 'Saldo após (sem segurança)', align: 'right', render: m => m.availableAfter },
            { key: 'time', label: 'Horário', render: m => dateTime(m.timestamp) },
          ]}
        />
        <Pager context="movimentações" offset={offset} length={ledger.data?.data.length ?? 0} busy={ledger.busy} onChange={onOffset} />
      </QueryState>
    </div>
  );
}
