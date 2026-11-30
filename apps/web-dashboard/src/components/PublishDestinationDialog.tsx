import { useEffect, useState, type FormEvent } from 'react';
import { Alert, Button, Checkbox, Dialog, Field, Input, Select, Textarea, useToast } from '@omnihub/ui';
import {
  AlertTriangle,
  CheckCircle2,
  Link2,
  Search,
  Send,
  Server,
  SlidersHorizontal,
  Sparkles,
  Store,
} from 'lucide-react';
import { api, errorText } from '../api/client';
import type {
  MeliCategoryInspectionView,
  MeliCategoryPredictionView,
  MeliSellerCapabilitiesView,
  Product,
  ProductDestinationBinding,
  PublishDestinationsResponse,
} from '../api/contracts';
import { useSession } from '../auth';
import { formatCentsForInput, parseBrlToCents } from './ProductFormDialog';
import { Badge, currency, label, modeLabel } from './shared';
import { TurnstileWidget } from './TurnstileWidget';

type PublishActionChoice = 'LINK_EXISTING' | 'PUBLISH_NEW' | 'UPDATE_CATALOG' | 'SYNC_STOCK';

interface TargetDraft {
  selected: boolean;
  action: PublishActionChoice;
  externalItemId: string;
  externalVariantId: string;
  autoSyncCatalog: boolean;
  autoSyncStock: boolean;
  overrideTitle: string;
  overridePrice: string;
  overrideDescription: string;
  categoryId: string;
  listingTypeId: 'gold_special' | 'free' | 'gold_pro';
  condition: 'new' | 'used';
  shippingMode: '' | 'me2' | 'custom' | 'not_specified';
  pictureUrl: string;
  attributes: Record<string, string>;
  forceOverwriteConflict: boolean;
}

function destKey(d: Pick<ProductDestinationBinding, 'destinationKind' | 'destinationId'>): string {
  return `${d.destinationKind}:${d.destinationId}`;
}

function buildInitialDraft(
  dest: ProductDestinationBinding,
  product: Product,
  preselectKey: string | null,
): TargetDraft {
  const key = destKey(dest);
  const supported = dest.capabilities.canPublishNew || dest.capabilities.canLinkExisting || dest.capabilities.canUpdateFields;
  const defaultAction: PublishActionChoice = dest.linked ? 'UPDATE_CATALOG' : 'PUBLISH_NEW';
  const attrs: Record<string, string> = {};
  for (const attr of dest.channelMetadata.attributes ?? []) {
    attrs[attr.id] = attr.value_name ?? attr.value_id ?? '';
  }
  return {
    selected: supported && (preselectKey ? preselectKey === key : !dest.linked),
    action: defaultAction,
    externalItemId: dest.externalItemId ?? '',
    externalVariantId: dest.externalVariantId ?? '',
    autoSyncCatalog: dest.linked ? dest.autoSyncCatalog : true,
    autoSyncStock: dest.capabilities.canSyncStock && product.status === 'ACTIVE'
      ? (dest.linked ? dest.autoSyncStock : true)
      : false,
    overrideTitle: dest.overrides.title ?? '',
    overridePrice: dest.overrides.priceCents != null ? formatCentsForInput(dest.overrides.priceCents) : '',
    overrideDescription: dest.overrides.description ?? '',
    categoryId: dest.channelMetadata.categoryId ?? '',
    listingTypeId: dest.channelMetadata.listingTypeId ?? 'gold_special',
    condition: dest.channelMetadata.condition ?? 'new',
    shippingMode: dest.channelMetadata.shippingMode ?? '',
    pictureUrl: dest.channelMetadata.pictureUrls?.[0] ?? product.imageUrl ?? '',
    attributes: attrs,
    forceOverwriteConflict: dest.lastOperationStatus === 'CONFLICT',
  };
}

export function PublishDestinationDialog({
  open,
  onOpenChange,
  product,
  destinations,
  initialTargetKey = null,
  onCompleted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  product: Product;
  destinations: readonly ProductDestinationBinding[];
  initialTargetKey?: string | null;
  onCompleted: () => void;
}) {
  const { account } = useSession();
  const toast = useToast();

  const [drafts, setDrafts] = useState<Record<string, TargetDraft>>({});
  const [consentConfirmed, setConsentConfirmed] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [epoch, setEpoch] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [idempotencyKey, setIdempotencyKey] = useState('');

  // Cache de predição/inspeção de categorias e capacidades do vendedor por conexão ML
  const [predictionsByConn, setPredictionsByConn] = useState<Record<string, MeliCategoryPredictionView[]>>({});
  const [categoryByConn, setCategoryByConn] = useState<Record<string, MeliCategoryInspectionView>>({});
  const [sellerCapByConn, setSellerCapByConn] = useState<Record<string, MeliSellerCapabilitiesView>>({});
  const [helperBusyKey, setHelperBusyKey] = useState<string | null>(null);
  const [helperErrorByConn, setHelperErrorByConn] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!open) return;
    const initial: Record<string, TargetDraft> = {};
    for (const d of destinations) {
      initial[destKey(d)] = buildInitialDraft(d, product, initialTargetKey);
    }
    setDrafts(initial);
    setConsentConfirmed(false);
    setError(null);
    setToken(null);
    setIdempotencyKey(`pub-${crypto.randomUUID()}`);
    setEpoch(v => v + 1);
  }, [open, product.id, product.revision, initialTargetKey]);

  const updateDraft = (key: string, patch: Partial<TargetDraft>) => {
    setDrafts(prev => ({
      ...prev,
      [key]: { ...prev[key]!, ...patch },
    }));
  };

  const loadSellerCapabilities = async (connectionId: string) => {
    if (sellerCapByConn[connectionId]) return;
    try {
      const cap = await api.get<MeliSellerCapabilitiesView>(
        `/api/v1/catalog-sync/connections/${connectionId}/seller-capabilities`,
      );
      setSellerCapByConn(prev => ({ ...prev, [connectionId]: cap }));
    } catch {
      // Silencioso; diagnóstico detalhado aparece ao tentar sugerir/inspecionar categoria.
    }
  };

  const handlePredictCategories = async (dest: ProductDestinationBinding) => {
    const key = destKey(dest);
    const draft = drafts[key];
    const query = (draft?.overrideTitle.trim() || product.title).slice(0, 100);
    setHelperBusyKey(`pred:${dest.destinationId}`);
    setHelperErrorByConn(prev => ({ ...prev, [dest.destinationId]: '' }));
    try {
      await loadSellerCapabilities(dest.destinationId);
      const res = await api.get<{ predictions: MeliCategoryPredictionView[] }>(
        `/api/v1/catalog-sync/connections/${dest.destinationId}/categories/predict?q=${encodeURIComponent(query)}`,
      );
      setPredictionsByConn(prev => ({ ...prev, [dest.destinationId]: res.predictions }));
      if (res.predictions.length === 0) {
        setHelperErrorByConn(prev => ({ ...prev, [dest.destinationId]: 'Nenhuma categoria sugerida para este título; tente informar o código MLB manualmente.' }));
      }
    } catch (e) {
      setHelperErrorByConn(prev => ({ ...prev, [dest.destinationId]: errorText(e) }));
    } finally {
      setHelperBusyKey(null);
    }
  };

  const handleInspectCategory = async (dest: ProductDestinationBinding, categoryIdRaw: string) => {
    const catId = categoryIdRaw.trim().toUpperCase();
    if (!/^MLB[0-9]+$/.test(catId)) {
      setHelperErrorByConn(prev => ({ ...prev, [dest.destinationId]: 'Informe um código de categoria MLB válido (ex.: MLB9198).' }));
      return;
    }
    const key = destKey(dest);
    updateDraft(key, { categoryId: catId });
    setHelperBusyKey(`cat:${dest.destinationId}`);
    setHelperErrorByConn(prev => ({ ...prev, [dest.destinationId]: '' }));
    try {
      await loadSellerCapabilities(dest.destinationId);
      const res = await api.get<{ category: MeliCategoryInspectionView }>(
        `/api/v1/catalog-sync/connections/${dest.destinationId}/categories/${encodeURIComponent(catId)}`,
      );
      setCategoryByConn(prev => ({ ...prev, [dest.destinationId]: res.category }));
    } catch (e) {
      setHelperErrorByConn(prev => ({ ...prev, [dest.destinationId]: errorText(e) }));
    } finally {
      setHelperBusyKey(null);
    }
  };

  const selectedEntries = destinations.filter(d => drafts[destKey(d)]?.selected);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!token || busy || selectedEntries.length === 0 || !consentConfirmed) return;

    const payloadTargets = [];
    for (const dest of selectedEntries) {
      const key = destKey(dest);
      const draft = drafts[key]!;
      let overridePriceCents: number | null | undefined;
      if (draft.overridePrice.trim() !== '') {
        const parsed = parseBrlToCents(draft.overridePrice);
        if (parsed === null || parsed <= 0) {
          setError(new Error(`Preço específico inválido para ${dest.destinationName} (use formato ex.: 149,90).`));
          return;
        }
        overridePriceCents = parsed;
      } else if (dest.overrides.priceCents != null) {
        overridePriceCents = null;
      }

      const attrs = Object.entries(draft.attributes)
        .map(([id, value]) => ({ id, value_name: value.trim() }))
        .filter(a => a.value_name.length > 0);

      payloadTargets.push({
        destinationKind: dest.destinationKind,
        destinationId: dest.destinationId,
        action: draft.action,
        ...(draft.action === 'LINK_EXISTING' && draft.externalItemId.trim()
          ? { externalItemId: draft.externalItemId.trim(), externalVariantId: draft.externalVariantId.trim() }
          : {}),
        autoSyncCatalog: draft.autoSyncCatalog,
        autoSyncStock: dest.capabilities.canSyncStock ? draft.autoSyncStock : false,
        overrides: {
          title: draft.overrideTitle.trim() || null,
          ...(overridePriceCents !== undefined ? { priceCents: overridePriceCents } : {}),
          description: draft.overrideDescription.trim() || null,
        },
        ...(dest.destinationKind === 'CONNECTION' && draft.action === 'PUBLISH_NEW'
          ? {
              channelMetadata: {
                categoryId: draft.categoryId.trim().toUpperCase() || null,
                listingTypeId: draft.listingTypeId,
                condition: draft.condition,
                ...(draft.shippingMode ? { shippingMode: draft.shippingMode } : {}),
                pictureUrls: draft.pictureUrl.trim() ? [draft.pictureUrl.trim()] : [],
                attributes: attrs,
              },
            }
          : {}),
        ...(draft.forceOverwriteConflict ? { forceOverwriteConflict: true } : {}),
      });
    }

    const challenge = token;
    setToken(null);
    setBusy(true);
    setError(null);
    try {
      const res = await api.post<PublishDestinationsResponse>(
        `/api/v1/catalog-sync/products/${product.id}/publish`,
        {
          idempotencyKey,
          consentConfirmed: true,
          targets: payloadTargets,
        },
        challenge,
      );
      const { summary } = res;
      const issues = summary.requiresData + summary.failed + summary.conflict + summary.uncertain + summary.unsupported;
      toast({
        title: issues === 0 ? 'Publicação/sincronização aplicada' : 'Resultado parcial por destino',
        description: `Aplicados: ${summary.applied} · Requer dados: ${summary.requiresData} · Conflitos: ${summary.conflict} · Incertos: ${summary.uncertain} · Falhas: ${summary.failed}`,
        tone: issues === 0 ? 'success' : 'warning',
      });
      onCompleted();
      onOpenChange(false);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
      setEpoch(v => v + 1);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={next => { if (!busy) onOpenChange(next); }}
      dismissDisabled={busy}
      size="lg"
      title={`Publicar em destinos · ${product.sku}`}
      description="Selecione os destinos para vincular um anúncio existente, publicar novo ou sincronizar alterações. Cada destino possui resultado independente e overrides preservados."
    >
      <form className="stack" onSubmit={handleSubmit}>
        <div className="publish-product-summary">
          <div>
            <strong>{product.title}</strong>
            <p className="oh-hint">
              SKU <code>{product.sku}</code> · Revisão {product.revision} · Preço base {currency(product.basePriceCents)} · Disponível {product.availableStock} un.
            </p>
          </div>
          <Badge value={product.status} />
        </div>

        {destinations.length === 0 ? (
          <Alert title="Nenhum destino configurado" tone="warning">
            Conecte uma loja Mercado Livre ou provisione o Mock ERP na tela Conexões para publicar este produto.
          </Alert>
        ) : (
          <div className="stack">
            {destinations.map(dest => {
              const key = destKey(dest);
              const draft = drafts[key];
              if (!draft) return null;
              const supported = dest.capabilities.canPublishNew || dest.capabilities.canLinkExisting || dest.capabilities.canUpdateFields;
              const isMeli = dest.destinationKind === 'CONNECTION' && dest.platform === 'MERCADO_LIVRE';
              const predictions = predictionsByConn[dest.destinationId] ?? [];
              const catInfo = categoryByConn[dest.destinationId];
              const sellerCap = sellerCapByConn[dest.destinationId];
              const helperErr = helperErrorByConn[dest.destinationId];

              return (
                <div
                  key={key}
                  className={`publish-target-card${draft.selected ? ' publish-target-card--selected' : ''}${!supported ? ' publish-target-card--unsupported' : ''}`}
                >
                  <div className="publish-target-header">
                    <label className="publish-target-check">
                      <input
                        type="checkbox"
                        className="oh-check"
                        checked={draft.selected}
                        disabled={!supported || busy}
                        aria-label={`Selecionar destino ${dest.destinationName}`}
                        onChange={e => {
                          const checked = e.target.checked;
                          updateDraft(key, { selected: checked });
                          if (checked && isMeli && supported) {
                            void loadSellerCapabilities(dest.destinationId);
                          }
                        }}
                      />
                      <span className="publish-target-title">
                        {dest.destinationKind === 'ERP' ? <Server size={16} aria-hidden="true" /> : <Store size={16} aria-hidden="true" />}
                        <strong>{dest.destinationName}</strong>
                      </span>
                    </label>
                    <div className="actions">
                      <Badge value={dest.capabilities.modeLabel}>
                        {dest.destinationKind === 'ERP'
                          ? label(dest.capabilities.modeLabel)
                          : dest.platform === 'MERCADO_LIVRE'
                            ? modeLabel(dest.transportMode ?? '')
                            : label(dest.capabilities.modeLabel)}
                      </Badge>
                      {dest.linked ? (
                        <Badge value="LINKED" tone="success">
                          <CheckCircle2 size={12} aria-hidden="true" /> {dest.externalItemId}
                        </Badge>
                      ) : !supported ? (
                        <Badge value="UNSUPPORTED" />
                      ) : (
                        <Badge value="UNLINKED" />
                      )}
                    </div>
                  </div>

                  {!supported && dest.capabilities.unsupportedReason && (
                    <p className="oh-hint">{dest.capabilities.unsupportedReason}</p>
                  )}

                  {supported && draft.selected && (
                    <div className="publish-target-body stack">
                      <div className="form-grid-2">
                        <Field label="Ação neste destino" required>
                          <Select
                            value={draft.action}
                            onChange={e => updateDraft(key, { action: e.target.value as PublishActionChoice })}
                          >
                            {!dest.linked && dest.capabilities.canPublishNew && (
                              <option value="PUBLISH_NEW">Publicar novo item</option>
                            )}
                            {!dest.linked && dest.capabilities.canLinkExisting && (
                              <option value="LINK_EXISTING">Vincular item existente</option>
                            )}
                            {dest.linked && dest.capabilities.canUpdateFields && (
                              <option value="UPDATE_CATALOG">Atualizar cadastro no destino</option>
                            )}
                            {dest.linked && dest.capabilities.canSyncStock && product.status === 'ACTIVE' && (
                              <option value="SYNC_STOCK">Sincronizar saldo disponível ({product.availableStock} un.)</option>
                            )}
                          </Select>
                        </Field>
                        {dest.destinationKind === 'ERP' && (
                          <div className="publish-inline-hint">
                            <p className="oh-hint">
                              Publica apenas no cadastro de catálogo do Mock ERP (separado de pedidos e reposições <code>ERP_SYNC</code>).
                            </p>
                          </div>
                        )}
                      </div>

                      {draft.action === 'LINK_EXISTING' && isMeli && (
                        <div className="form-grid-2">
                          <Field label="ID do anúncio existente" hint="Ex.: MLB5575720259" required>
                            <Input
                              value={draft.externalItemId}
                              onChange={e => updateDraft(key, { externalItemId: e.target.value })}
                              placeholder="MLB..."
                              required
                            />
                          </Field>
                          <Field label="ID da variação (opcional)" hint="Deixe vazio se não houver variação.">
                            <Input
                              value={draft.externalVariantId}
                              onChange={e => updateDraft(key, { externalVariantId: e.target.value })}
                              placeholder="Ex.: 90001"
                            />
                          </Field>
                        </div>
                      )}

                      {draft.action === 'PUBLISH_NEW' && isMeli && (
                        <div className="publish-meli-box stack">
                          <div className="actions">
                            <strong><Sparkles size={14} aria-hidden="true" /> Requisitos do Mercado Livre</strong>
                            {sellerCap && (
                              <span className="oh-hint">
                                Modelo da conta: <code>{sellerCap.recommendedTitleField}</code>
                              </span>
                            )}
                          </div>

                          {sellerCap?.requiresSafeTestTitle && (
                            <Alert title="Conta oficial de teste Mercado Livre" tone="info">
                              Para segurança em contas <code>test_user</code>, o título do anúncio (ou o override de título abaixo) precisa conter <strong>Item de Teste - Não Ofertar</strong> (12 a 60 caracteres). O título canônico do Hub não precisa ser alterado.
                            </Alert>
                          )}

                          {product.availableStock < 1 && (
                            <Alert title="Estoque disponível insuficiente para publicar anúncio novo" tone="warning">
                              O Mercado Livre exige ao menos 1 unidade disponível (saldo atual: {product.availableStock} un.). O Hub não inventa saldo; registre saldo físico antes de publicar.
                            </Alert>
                          )}

                          <div className="form-grid-2">
                            <Field label="Categoria MLB" hint="Busque sugestões ou informe o código MLB folha." required>
                              <div className="sku-input-group">
                                <Input
                                  value={draft.categoryId}
                                  onChange={e => updateDraft(key, { categoryId: e.target.value })}
                                  placeholder="Ex.: MLB9198"
                                />
                                <Button
                                  type="button"
                                  variant="secondary"
                                  size="sm"
                                  loading={helperBusyKey === `cat:${dest.destinationId}`}
                                  onClick={() => handleInspectCategory(dest, draft.categoryId)}
                                >
                                  Ver regras
                                </Button>
                              </div>
                            </Field>
                            <div className="publish-cat-action">
                              <Button
                                type="button"
                                variant="secondary"
                                size="sm"
                                loading={helperBusyKey === `pred:${dest.destinationId}`}
                                onClick={() => handlePredictCategories(dest)}
                              >
                                <Search size={14} aria-hidden="true" />Sugerir categoria
                              </Button>
                            </div>
                          </div>

                          {predictions.length > 0 && (
                            <div className="category-suggestions" role="group" aria-label="Categorias sugeridas">
                              {predictions.slice(0, 5).map(pred => (
                                <button
                                  type="button"
                                  key={pred.categoryId}
                                  className={`category-pill${draft.categoryId === pred.categoryId ? ' category-pill--active' : ''}`}
                                  onClick={() => handleInspectCategory(dest, pred.categoryId)}
                                >
                                  <code>{pred.categoryId}</code> · {pred.categoryName}
                                </button>
                              ))}
                            </div>
                          )}

                          {helperErr && (
                            <p className="import-conflict-text">{helperErr}</p>
                          )}

                          {catInfo && (
                            <div className="category-rules-box stack-tight">
                              <p className="oh-hint">
                                <strong>{catInfo.name}</strong> ({catInfo.categoryId}) · Título máx.: {catInfo.maxTitleLength} car.
                                {catInfo.minimumPrice != null ? ` · Preço mín.: R$ ${catInfo.minimumPrice.toFixed(2)}` : ''}
                              </p>
                              {catInfo.requiredAttributes.length > 0 && (
                                <div className="form-grid-2">
                                  {catInfo.requiredAttributes.map(attr => {
                                    const listId = `attr-${dest.destinationId}-${attr.id}`;
                                    return (
                                      <Field key={attr.id} label={`${attr.name} (${attr.id})`} required>
                                        <Input
                                          list={attr.allowedValues.length > 0 ? listId : undefined}
                                          value={draft.attributes[attr.id] ?? ''}
                                          onChange={e =>
                                            updateDraft(key, {
                                              attributes: { ...draft.attributes, [attr.id]: e.target.value },
                                            })
                                          }
                                          placeholder={`Informe ${attr.name}`}
                                        />
                                        {attr.allowedValues.length > 0 && (
                                          <datalist id={listId}>
                                            {attr.allowedValues.map(val => <option key={val} value={val} />)}
                                          </datalist>
                                        )}
                                      </Field>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          )}

                          <div className="form-grid-3">
                            <Field label="Tipo de anúncio">
                              <Select
                                value={draft.listingTypeId}
                                onChange={e => updateDraft(key, { listingTypeId: e.target.value as TargetDraft['listingTypeId'] })}
                              >
                                <option value="gold_special">Clássico (gold_special)</option>
                                <option value="gold_pro">Premium (gold_pro)</option>
                                <option value="free">Gratuito (free)</option>
                              </Select>
                            </Field>
                            <Field label="Condição">
                              <Select
                                value={draft.condition}
                                onChange={e => updateDraft(key, { condition: e.target.value as 'new' | 'used' })}
                              >
                                <option value="new">Novo</option>
                                <option value="used">Usado</option>
                              </Select>
                            </Field>
                            <Field label="Frete / envio">
                              <Select
                                value={draft.shippingMode}
                                onChange={e => updateDraft(key, { shippingMode: e.target.value as TargetDraft['shippingMode'] })}
                              >
                                <option value="">Padrão da conta</option>
                                <option value="me2">Mercado Envios (me2)</option>
                                <option value="custom">Personalizado (custom)</option>
                                <option value="not_specified">A combinar (not_specified)</option>
                              </Select>
                            </Field>
                          </div>

                          <Field label="URL HTTPS da imagem do anúncio" hint="Obrigatória na maioria das categorias MLB (mín. 500×500 px).">
                            <Input
                              type="url"
                              value={draft.pictureUrl}
                              onChange={e => updateDraft(key, { pictureUrl: e.target.value })}
                              placeholder="https://..."
                            />
                          </Field>
                        </div>
                      )}

                      <details className="publish-overrides-details" open={Boolean(draft.overrideTitle || draft.overridePrice || draft.overrideDescription || sellerCap?.requiresSafeTestTitle)}>
                        <summary>
                          <SlidersHorizontal size={14} aria-hidden="true" />
                          <span>Overrides específicos deste destino (opcional — preservados ao editar no Hub)</span>
                        </summary>
                        <div className="stack publish-overrides-body">
                          <div className="form-grid-2">
                            <Field label="Título específico neste canal" hint="Deixe vazio para herdar o título canônico do Hub.">
                              <Input
                                value={draft.overrideTitle}
                                onChange={e => updateDraft(key, { overrideTitle: e.target.value })}
                                placeholder={product.title}
                                maxLength={500}
                              />
                            </Field>
                            <Field label="Preço específico (R$)" hint={`Deixe vazio para usar ${currency(product.basePriceCents)}.`}>
                              <Input
                                value={draft.overridePrice}
                                onChange={e => updateDraft(key, { overridePrice: e.target.value })}
                                placeholder={formatCentsForInput(product.basePriceCents)}
                              />
                            </Field>
                          </div>
                          <Field label="Descrição específica neste canal">
                            <Textarea
                              rows={2}
                              value={draft.overrideDescription}
                              onChange={e => updateDraft(key, { overrideDescription: e.target.value })}
                              placeholder="Opcional: substitui a descrição do Hub apenas neste destino."
                              maxLength={4000}
                            />
                          </Field>
                        </div>
                      </details>

                      <div className="publish-policy-checks stack-tight">
                        <Checkbox
                          checked={draft.autoSyncCatalog}
                          onChange={e => updateDraft(key, { autoSyncCatalog: e.target.checked })}
                          label="Propagar futuras edições de catálogo do Hub para este destino"
                          description="Overrides definidos acima continuam preservados."
                        />
                        {dest.capabilities.canSyncStock && (
                          <Checkbox
                            checked={draft.autoSyncStock}
                            disabled={product.status !== 'ACTIVE'}
                            onChange={e => updateDraft(key, { autoSyncStock: e.target.checked })}
                            label="Sincronizar saldo disponível automaticamente"
                            description={
                              product.status !== 'ACTIVE'
                                ? 'Ative o produto no Hub para habilitar sincronização automática de saldo.'
                                : 'Envia apenas o disponível autorizado (físico - reservado - segurança), sem gerar ERP_SYNC.'
                            }
                          />
                        )}
                        {dest.lastOperationStatus === 'CONFLICT' && draft.action === 'UPDATE_CATALOG' && (
                          <Checkbox
                            checked={draft.forceOverwriteConflict}
                            onChange={e => updateDraft(key, { forceOverwriteConflict: e.target.checked })}
                            label="Confirmar sobrescrita de alteração externa conflitante neste destino"
                            description="A versão externa foi alterada fora do Hub; marque apenas se deseja prevalecer a versão do Hub."
                          />
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        <div className="publish-consent-box">
          <Checkbox
            checked={consentConfirmed}
            onChange={e => setConsentConfirmed(e.target.checked)}
            label="Confirmo a publicação/sincronização nos destinos selecionados"
            description="Cada destino é processado de forma independente com chave idempotente. Em caso de timeout ambíguo na criação, o Hub exigirá verificação na origem antes de qualquer nova tentativa."
          />
        </div>

        {error != null && (
          <Alert title="Não foi possível concluir a publicação" tone="danger">
            {errorText(error)}
          </Alert>
        )}

        {account && (
          <TurnstileWidget key={epoch} action="domain_mutation" cdata={account.csrfToken} onToken={setToken} />
        )}

        <div className="actions">
          <Button variant="secondary" type="button" disabled={busy} onClick={() => onOpenChange(false)}>
            Cancelar
          </Button>
          <Button
            type="submit"
            loading={busy}
            disabled={!token || selectedEntries.length === 0 || !consentConfirmed}
          >
            <Send size={15} aria-hidden="true" />
            Confirmar envio ({selectedEntries.length})
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
