import { useRef, useState, type FormEvent } from 'react';
import { Alert, Button, Dialog, Field, Input, Select, Textarea, useToast } from '@omnihub/ui';
import {
  AlertTriangle,
  Boxes,
  CheckCircle2,
  Coins,
  FileText,
  Image as ImageIcon,
  Layers,
  Package,
  Shield,
  Sparkles,
  Tag,
} from 'lucide-react';
import { api, ApiError, errorText } from '../api/client';
import type { Product } from '../api/contracts';
import { useSession } from '../auth';
import { currency } from './shared';
import { TurnstileWidget } from './TurnstileWidget';

const MAX_INTEGER = 2_147_483_647;

export function parseBrlToCents(raw: string): number | null {
  const cleaned = raw.trim().replace(/^R\$\s*/i, '').replace(/\s+/g, '');
  if (!cleaned) return null;
  let normalized = cleaned;
  if (cleaned.includes(',') && cleaned.includes('.')) {
    normalized = cleaned.replaceAll('.', '').replace(',', '.');
  } else if (cleaned.includes(',')) {
    normalized = cleaned.replace(',', '.');
  }
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) return null;
  const cents = Math.round(Number(normalized) * 100);
  if (!Number.isSafeInteger(cents) || cents < 0 || cents > MAX_INTEGER) return null;
  return cents;
}

export function formatCentsForInput(cents: number): string {
  return (cents / 100).toFixed(2).replace('.', ',');
}

function parseNonNegativeInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_INTEGER) return null;
  return value;
}

function isValidOptionalUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (trimmed.length > 1000) return false;
  try {
    const parsed = new URL(trimmed);
    return ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function suggestSkuFromText(title: string, variantLabel: string): string {
  const combined = [title, variantLabel].filter(Boolean).join(' ').trim();
  const slug = combined
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return slug ? `SKU-${slug}` : `SKU-${Math.floor(1000 + Math.random() * 9000)}`;
}

export function ProductFormDialog({
  product,
  close,
  saved,
}: {
  product?: Product;
  close: () => void;
  saved: (savedProduct: Product) => void;
}) {
  const isEdit = Boolean(product);
  const { account } = useSession();
  const toast = useToast();
  const opener = useRef(document.activeElement as HTMLElement | null);

  const [sku, setSku] = useState(product?.sku ?? '');
  const [title, setTitle] = useState(product?.title ?? '');
  const [priceText, setPriceText] = useState(product ? formatCentsForInput(product.basePriceCents) : '');
  const [initialStockText, setInitialStockText] = useState('0');
  const [safetyStockText, setSafetyStockText] = useState(String(product?.safetyStock ?? 0));
  const [status, setStatus] = useState<'DRAFT' | 'ACTIVE'>(product?.status === 'DRAFT' ? 'DRAFT' : 'ACTIVE');
  const [description, setDescription] = useState(product?.description ?? '');
  const [imageUrl, setImageUrl] = useState(product?.imageUrl ?? '');
  const [variantGroup, setVariantGroup] = useState(product?.variantGroup ?? '');
  const [variantLabel, setVariantLabel] = useState(product?.variantLabel ?? '');
  const [imageBroken, setImageBroken] = useState(false);

  const [touchedFields, setTouchedFields] = useState<Record<string, boolean>>({});
  const [submitted, setSubmitted] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [epoch, setEpoch] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();

  const touch = (field: string) => setTouchedFields(prev => (prev[field] ? prev : { ...prev, [field]: true }));
  const showError = (field: string) => submitted || Boolean(touchedFields[field]);

  const canEditSku = !isEdit || (product?.status === 'DRAFT' && (product?.mappingsCount ?? 0) === 0);
  const skuTrimmed = sku.trim();
  const skuValid = skuTrimmed.length >= 1 && skuTrimmed.length <= 100 && !/\s/.test(skuTrimmed);
  const titleTrimmed = title.trim();
  const titleValid = titleTrimmed.length >= 1 && titleTrimmed.length <= 500;
  const priceCents = parseBrlToCents(priceText);
  const initialStock = isEdit ? (product?.currentStock ?? 0) : parseNonNegativeInt(initialStockText);
  const safetyStock = parseNonNegativeInt(safetyStockText);
  const imageValid = isValidOptionalUrl(imageUrl);
  const showImagePreview = Boolean(imageUrl.trim()) && imageValid && !imageBroken;
  const descriptionValid = description.trim().length <= 4000;
  const variantGroupValid = variantGroup.trim().length <= 120;
  const variantLabelValid = variantLabel.trim().length <= 120;

  const previewPhysical = initialStock ?? 0;
  const previewReserved = product?.reservedStock ?? 0;
  const previewSafety = safetyStock ?? 0;
  const previewAvailable = Math.max(0, previewPhysical - previewReserved - previewSafety);
  const safetyExceedsPhysical = previewSafety > 0 && previewPhysical > 0 && previewSafety >= previewPhysical - previewReserved;

  const valid =
    skuValid &&
    titleValid &&
    priceCents !== null &&
    initialStock !== null &&
    safetyStock !== null &&
    imageValid &&
    descriptionValid &&
    variantGroupValid &&
    variantLabelValid;

  const conflictError = error instanceof ApiError && error.code === 'CATALOG_REVISION_CONFLICT';

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSubmitted(true);
    if (!valid || !token || busy || priceCents === null || safetyStock === null) return;
    const challenge = token;
    setToken(null);
    setBusy(true);
    setError(undefined);

    try {
      let result: Product;
      if (isEdit && product) {
        result = await api.patch<Product>(
          `/api/v1/inventory/items/${product.id}`,
          {
            expectedRevision: product.revision,
            ...(canEditSku && skuTrimmed !== product.sku ? { sku: skuTrimmed } : {}),
            title: titleTrimmed,
            basePriceCents: priceCents,
            safetyStock,
            status,
            description: description.trim() || null,
            imageUrl: imageUrl.trim() || null,
            variantGroup: variantGroup.trim() || null,
            variantLabel: variantLabel.trim() || null,
          },
          challenge,
        );
        toast({ title: 'Produto atualizado', description: `${result.sku} · revisão ${result.revision}`, tone: 'success' });
      } else {
        result = await api.post<Product>(
          '/api/v1/inventory',
          {
            sku: skuTrimmed,
            title: titleTrimmed,
            basePriceCents: priceCents,
            initialStock: initialStock ?? 0,
            safetyStock,
            status,
            description: description.trim() || null,
            imageUrl: imageUrl.trim() || null,
            variantGroup: variantGroup.trim() || null,
            variantLabel: variantLabel.trim() || null,
          },
          challenge,
        );
        toast({
          title: result.status === 'DRAFT' ? 'Rascunho salvo no Hub' : 'Produto cadastrado no Hub',
          description: `${result.sku} criado com linha de base auditada. Nenhuma publicação remota foi disparada.`,
          tone: 'success',
        });
      }
      saved(result);
      close();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
      setEpoch(v => v + 1);
    }
  }

  return (
    <Dialog
      open
      size="lg"
      dismissDisabled={busy}
      onOpenChange={open => { if (!open && !busy) close(); }}
      onCloseAutoFocus={event => { if (opener.current?.isConnected) { event.preventDefault(); opener.current.focus(); } }}
      title={isEdit ? `Editar produto · ${product?.sku}` : 'Cadastrar produto no catálogo canônico'}
      description={
        isEdit
          ? `Revisão atual ${product?.revision}. Alterações salvam apenas no Hub e não alteram estoque físico nem reservado.`
          : 'Cria o produto no Hub com linha de base auditada. Salvar como rascunho ou ativo não publica anúncios nos canais.'
      }
    >
      <form className="stack product-modal-form" noValidate onSubmit={submit}>
        <section className="modal-section stack">
          <div className="modal-section-header">
            <Package size={18} aria-hidden="true" />
            <div>
              <h3>Identificação no catálogo</h3>
              <p className="oh-hint">Defina o título, a situação no Hub e o SKU único por variação.</p>
            </div>
          </div>

          <Field
            label="Título do produto"
            required
            error={showError('title') && !titleValid ? 'Informe um título com até 500 caracteres.' : undefined}
          >
            <Input
              name="title"
              required
              maxLength={500}
              value={title}
              onChange={e => setTitle(e.target.value)}
              onBlur={() => touch('title')}
              placeholder="Ex.: Camiseta Algodão Azul · Tamanho M"
              disabled={busy}
            />
          </Field>

          <div className="form-grid">
            <Field
              label="SKU canônico"
              required
              hint={canEditSku ? 'Sem espaços. Use o botão ao lado para sugerir a partir do título.' : 'SKU fixo após ativação ou vínculo para preservar histórico.'}
              error={showError('sku') && !skuValid ? 'Informe um SKU de 1 a 100 caracteres, sem espaços.' : undefined}
            >
              <div className="input-with-action">
                <Input
                  name="sku"
                  required
                  maxLength={100}
                  value={sku}
                  onChange={e => setSku(e.target.value)}
                  onBlur={() => touch('sku')}
                  placeholder="Ex.: CAM-AZUL-M"
                  disabled={busy || !canEditSku}
                />
                {canEditSku && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      setSku(suggestSkuFromText(title, variantLabel));
                      touch('sku');
                    }}
                    title="Gerar SKU sugerido a partir do título"
                  >
                    <Sparkles size={14} aria-hidden="true" />Sugerir
                  </Button>
                )}
              </div>
            </Field>

            <Field
              label="Situação"
              required
              hint="Rascunho impede sincronização de saldo até ser ativado."
            >
              <Select name="status" value={status} onChange={e => setStatus(e.target.value as 'DRAFT' | 'ACTIVE')} disabled={busy}>
                <option value="ACTIVE">Ativo · pronto para vínculos e vendas</option>
                <option value="DRAFT">Rascunho · edição interna sem sincronização</option>
              </Select>
            </Field>
          </div>
        </section>

        <section className="modal-section stack">
          <div className="modal-section-header">
            <Coins size={18} aria-hidden="true" />
            <div>
              <h3>Preço e estoque canônico</h3>
              <p className="oh-hint">Valores são convertidos para centavos inteiros; o disponível desconta reservas e margem de segurança.</p>
            </div>
          </div>

          <div className={isEdit ? 'form-grid' : 'three-columns'}>
            <Field
              label="Preço base (R$)"
              required
              hint={priceCents !== null ? `Salvo como ${priceCents.toLocaleString('pt-BR')} centavos` : 'Ex.: 149,90'}
              error={showError('price') && priceCents === null ? 'Informe um valor válido, ex.: 149,90.' : undefined}
            >
              <Input
                name="price"
                required
                inputMode="decimal"
                value={priceText}
                onChange={e => setPriceText(e.target.value)}
                onBlur={() => touch('price')}
                placeholder="149,90"
                disabled={busy}
              />
            </Field>

            {!isEdit && (
              <Field
                label="Estoque físico inicial"
                required
                hint="Registrado como linha de base auditada."
                error={showError('initialStock') && initialStock === null ? 'Informe um número inteiro não negativo.' : undefined}
              >
                <Input
                  name="initialStock"
                  type="number"
                  min={0}
                  step={1}
                  required
                  value={initialStockText}
                  onChange={e => setInitialStockText(e.target.value)}
                  onBlur={() => touch('initialStock')}
                  disabled={busy}
                />
              </Field>
            )}

            <Field
              label="Margem de segurança"
              required
              hint="Unidades retidas contra overselling."
              error={showError('safetyStock') && safetyStock === null ? 'Informe um número inteiro não negativo.' : undefined}
            >
              <Input
                name="safetyStock"
                type="number"
                min={0}
                step={1}
                required
                value={safetyStockText}
                onChange={e => setSafetyStockText(e.target.value)}
                onBlur={() => touch('safetyStock')}
                disabled={busy}
              />
            </Field>
          </div>

          <div className="live-stock-preview" aria-live="polite">
            <div className="live-preview-item">
              <Tag size={15} aria-hidden="true" />
              <span>Preço: <strong>{priceCents !== null ? currency(priceCents) : '—'}</strong></span>
            </div>
            <div className="live-preview-item">
              <Boxes size={15} aria-hidden="true" />
              <span>Físico: <strong>{previewPhysical} un.</strong></span>
            </div>
            <div className="live-preview-item">
              <Shield size={15} aria-hidden="true" />
              <span>Segurança: <strong>{previewSafety} un.</strong></span>
            </div>
            <div className={`live-preview-item ${safetyExceedsPhysical ? 'live-preview-item--warn' : 'live-preview-item--ok'}`}>
              {safetyExceedsPhysical ? <AlertTriangle size={15} aria-hidden="true" /> : <CheckCircle2 size={15} aria-hidden="true" />}
              <span>Disponível imediato: <strong>{previewAvailable} un.</strong></span>
            </div>
          </div>

          {isEdit && (
            <p className="oh-hint">
              Alterações de estoque físico devem ser registradas pela ação de ajuste manual auditado. O saldo reservado é controlado exclusivamente pelos pedidos.
            </p>
          )}
        </section>

        <section className="modal-section stack">
          <div className="modal-section-header">
            <Layers size={18} aria-hidden="true" />
            <div>
              <h3>Variação, mídia e descrição</h3>
              <p className="oh-hint">Campos opcionais compartilhados no catálogo central do Hub.</p>
            </div>
          </div>

          <div className="form-grid">
            <Field
              label="Grupo de variação (opcional)"
              hint="Apenas agrupamento visual. Cada SKU conserva seu próprio saldo."
              error={showError('variantGroup') && !variantGroupValid ? 'Máximo de 120 caracteres.' : undefined}
            >
              <Input
                name="variantGroup"
                maxLength={120}
                value={variantGroup}
                onChange={e => setVariantGroup(e.target.value)}
                onBlur={() => touch('variantGroup')}
                placeholder="Ex.: Camiseta Algodão"
                disabled={busy}
              />
            </Field>

            <Field
              label="Rótulo da variação (opcional)"
              hint="Ex.: Azul · M ou 110V."
              error={showError('variantLabel') && !variantLabelValid ? 'Máximo de 120 caracteres.' : undefined}
            >
              <Input
                name="variantLabel"
                maxLength={120}
                value={variantLabel}
                onChange={e => setVariantLabel(e.target.value)}
                onBlur={() => touch('variantLabel')}
                placeholder="Ex.: Azul · M"
                disabled={busy}
              />
            </Field>
          </div>

          <div className="media-preview-row">
            <div className="media-preview-box" aria-hidden="true">
              {showImagePreview ? (
                <img
                  src={imageUrl.trim()}
                  alt=""
                  referrerPolicy="no-referrer"
                  onError={() => setImageBroken(true)}
                />
              ) : (
                <ImageIcon size={24} />
              )}
            </div>
            <div className="media-preview-field">
              <Field
                label="URL da imagem (opcional)"
                hint="Endereço http(s) público para prévia instantânea no painel."
                error={showError('imageUrl') && !imageValid ? 'Informe uma URL http(s) válida sem credenciais.' : undefined}
              >
                <Input
                  name="imageUrl"
                  type="url"
                  maxLength={1000}
                  value={imageUrl}
                  onChange={e => {
                    setImageUrl(e.target.value);
                    setImageBroken(false);
                  }}
                  onBlur={() => touch('imageUrl')}
                  placeholder="https://exemplo.com/imagem.jpg"
                  disabled={busy}
                />
              </Field>
            </div>
          </div>

          <Field
            label="Descrição (opcional)"
            hint={`${description.length.toLocaleString('pt-BR')} / 4.000 caracteres`}
            error={showError('description') && !descriptionValid ? 'Máximo de 4000 caracteres.' : undefined}
          >
            <Textarea
              name="description"
              maxLength={4000}
              value={description}
              onChange={e => setDescription(e.target.value)}
              onBlur={() => touch('description')}
              placeholder="Detalhes comerciais compartilhados no catálogo do Hub."
              disabled={busy}
            />
          </Field>
        </section>

        {error != null && (
          <Alert
            title={conflictError ? 'Conflito de revisão detectado' : isEdit ? 'Produto não atualizado' : 'Produto não cadastrado'}
            tone="danger"
          >
            {errorText(error)}
          </Alert>
        )}

        {account && <TurnstileWidget key={epoch} action="domain_mutation" cdata={account.csrfToken} onToken={setToken} />}

        <div className="actions dialog-actions">
          <Button variant="secondary" onClick={close} disabled={busy}>Cancelar</Button>
          <Button type="submit" disabled={!valid || !token} loading={busy}>
            <FileText size={16} aria-hidden="true" />
            {isEdit ? 'Salvar alterações' : status === 'DRAFT' ? 'Salvar rascunho' : 'Cadastrar produto'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
