import { useRef, useState, type FormEvent } from 'react';
import { Alert, Button, Dialog, Field, Input, Select, Textarea, useToast } from '@omnihub/ui';
import { api, ApiError, errorText } from '../api/client';
import type { Product } from '../api/contracts';
import { useSession } from '../auth';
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

  const [touched, setTouched] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [epoch, setEpoch] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();

  const canEditSku = !isEdit || (product?.status === 'DRAFT' && (product?.mappingsCount ?? 0) === 0);
  const skuTrimmed = sku.trim();
  const skuValid = skuTrimmed.length >= 1 && skuTrimmed.length <= 100 && !/\s/.test(skuTrimmed);
  const titleTrimmed = title.trim();
  const titleValid = titleTrimmed.length >= 1 && titleTrimmed.length <= 500;
  const priceCents = parseBrlToCents(priceText);
  const initialStock = isEdit ? 0 : parseNonNegativeInt(initialStockText);
  const safetyStock = parseNonNegativeInt(safetyStockText);
  const imageValid = isValidOptionalUrl(imageUrl);
  const descriptionValid = description.trim().length <= 4000;
  const variantGroupValid = variantGroup.trim().length <= 120;
  const variantLabelValid = variantLabel.trim().length <= 120;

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
    setTouched(true);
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
      <form className="stack" noValidate onSubmit={submit}>
        <div className="form-grid">
          <Field
            label="SKU canônico"
            required
            hint={canEditSku ? 'Identificador único por variação no seu negócio, sem espaços.' : 'SKU fixo após ativação ou vínculo para preservar histórico.'}
            error={touched && !skuValid ? 'Informe um SKU de 1 a 100 caracteres, sem espaços.' : undefined}
          >
            <Input
              name="sku"
              required
              maxLength={100}
              value={sku}
              onChange={e => setSku(e.target.value)}
              onBlur={() => setTouched(true)}
              placeholder="Ex.: CAM-AZUL-M"
              disabled={busy || !canEditSku}
            />
          </Field>

          <Field
            label="Situação"
            required
            hint="Rascunho impede sincronização de saldo até ser ativado."
          >
            <Select name="status" value={status} onChange={e => setStatus(e.target.value as 'DRAFT' | 'ACTIVE')} disabled={busy}>
              <option value="ACTIVE">Ativo</option>
              <option value="DRAFT">Rascunho</option>
            </Select>
          </Field>
        </div>

        <Field
          label="Título do produto"
          required
          error={touched && !titleValid ? 'Informe um título com até 500 caracteres.' : undefined}
        >
          <Input
            name="title"
            required
            maxLength={500}
            value={title}
            onChange={e => setTitle(e.target.value)}
            onBlur={() => setTouched(true)}
            placeholder="Ex.: Camiseta Algodão Azul · Tamanho M"
            disabled={busy}
          />
        </Field>

        <div className="form-grid">
          <Field
            label="Preço base (R$)"
            required
            hint="Convertido para centavos inteiros no envio."
            error={touched && priceCents === null ? 'Informe um valor válido, ex.: 149,90.' : undefined}
          >
            <Input
              name="price"
              required
              inputMode="decimal"
              value={priceText}
              onChange={e => setPriceText(e.target.value)}
              onBlur={() => setTouched(true)}
              placeholder="149,90"
              disabled={busy}
            />
          </Field>

          {!isEdit && (
            <Field
              label="Estoque físico inicial"
              required
              hint="Registrado como linha de base auditada no livro de movimentações."
              error={touched && initialStock === null ? 'Informe um número inteiro não negativo.' : undefined}
            >
              <Input
                name="initialStock"
                type="number"
                min={0}
                step={1}
                required
                value={initialStockText}
                onChange={e => setInitialStockText(e.target.value)}
                onBlur={() => setTouched(true)}
                disabled={busy}
              />
            </Field>
          )}

          <Field
            label="Margem de segurança"
            required
            hint="Unidades mantidas como margem antes de calcular o disponível."
            error={touched && safetyStock === null ? 'Informe um número inteiro não negativo.' : undefined}
          >
            <Input
              name="safetyStock"
              type="number"
              min={0}
              step={1}
              required
              value={safetyStockText}
              onChange={e => setSafetyStockText(e.target.value)}
              onBlur={() => setTouched(true)}
              disabled={busy}
            />
          </Field>
        </div>

        <div className="form-grid">
          <Field
            label="Grupo de variação (opcional)"
            hint="Apenas agrupamento visual. Cada SKU conserva seu próprio saldo."
            error={touched && !variantGroupValid ? 'Máximo de 120 caracteres.' : undefined}
          >
            <Input
              name="variantGroup"
              maxLength={120}
              value={variantGroup}
              onChange={e => setVariantGroup(e.target.value)}
              placeholder="Ex.: Camiseta Algodão"
              disabled={busy}
            />
          </Field>

          <Field
            label="Rótulo da variação (opcional)"
            hint="Ex.: Azul · M ou 110V."
            error={touched && !variantLabelValid ? 'Máximo de 120 caracteres.' : undefined}
          >
            <Input
              name="variantLabel"
              maxLength={120}
              value={variantLabel}
              onChange={e => setVariantLabel(e.target.value)}
              placeholder="Ex.: Azul · M"
              disabled={busy}
            />
          </Field>
        </div>

        <Field
          label="Descrição (opcional)"
          error={touched && !descriptionValid ? 'Máximo de 4000 caracteres.' : undefined}
        >
          <Textarea
            name="description"
            maxLength={4000}
            value={description}
            onChange={e => setDescription(e.target.value)}
            placeholder="Detalhes comerciais compartilhados no catálogo do Hub."
            disabled={busy}
          />
        </Field>

        <Field
          label="URL da imagem (opcional)"
          hint="Endereço http(s) público para prévia no painel."
          error={touched && !imageValid ? 'Informe uma URL http(s) válida sem credenciais.' : undefined}
        >
          <Input
            name="imageUrl"
            type="url"
            maxLength={1000}
            value={imageUrl}
            onChange={e => setImageUrl(e.target.value)}
            onBlur={() => setTouched(true)}
            placeholder="https://exemplo.com/imagem.jpg"
            disabled={busy}
          />
        </Field>

        {isEdit && (
          <p className="oh-hint">
            Alterações de estoque físico devem ser registradas pela ação de ajuste manual auditado. O saldo reservado é controlado exclusivamente pelos pedidos.
          </p>
        )}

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
            {isEdit ? 'Salvar alterações' : status === 'DRAFT' ? 'Salvar rascunho' : 'Cadastrar produto'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
