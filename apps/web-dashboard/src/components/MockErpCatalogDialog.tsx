import { useState, type FormEvent } from 'react';
import { Alert, Button, Dialog, EmptyState, Field, Input, Select, useToast } from '@omnihub/ui';
import { api, errorText } from '../api/client';
import type { Destination, MockErpCatalogEntry } from '../api/contracts';
import { useQuery } from '../api/useQuery';
import { useSession } from '../auth';
import { Badge, currency, dateTime, number, QueryState } from './shared';
import { TurnstileWidget } from './TurnstileWidget';

interface ErpCatalogResponse {
  data: MockErpCatalogEntry[];
  paging: { total: number; limit: number; offset: number; hasMore: boolean };
  instanceStartedAt: string | null;
}

function isErpCatalogResponse(value: unknown): value is ErpCatalogResponse {
  return Boolean(value && typeof value === 'object' && 'data' in value && Array.isArray((value as ErpCatalogResponse).data));
}

function parseBrlToCents(raw: string): number | null {
  const cleaned = raw.trim().replace(/[R$\s]/g, '');
  if (!cleaned) return null;
  const normalized = cleaned.includes(',') ? cleaned.replace(/\./g, '').replace(',', '.') : cleaned;
  const value = Number(normalized);
  if (!Number.isFinite(value) || value <= 0) return null;
  const cents = Math.round(value * 100);
  return cents > 0 && cents <= 2_147_483_647 ? cents : null;
}

export function MockErpCatalogDialog({
  destination,
  close,
  onChanged,
  onOpenImport,
}: {
  destination: Destination;
  close: () => void;
  onChanged: () => void;
  onOpenImport: () => void;
}) {
  const { account } = useSession();
  const toast = useToast();
  const catalogQuery = useQuery<ErpCatalogResponse>(`/api/v1/erp-destinations/${destination.id}/catalog?limit=50&offset=0`);
  const catalog = isErpCatalogResponse(catalogQuery.data) ? catalogQuery.data : null;

  const [sku, setSku] = useState('');
  const [title, setTitle] = useState('');
  const [priceBrl, setPriceBrl] = useState('49,90');
  const [warehouseStock, setWarehouseStock] = useState('10');
  const [variantGroup, setVariantGroup] = useState('');
  const [variantLabel, setVariantLabel] = useState('');
  const [status, setStatus] = useState<'ACTIVE' | 'INACTIVE'>('ACTIVE');

  const [token, setToken] = useState<string | null>(null);
  const [epoch, setEpoch] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!token || busy) return;
    const basePriceCents = parseBrlToCents(priceBrl);
    const parsedStock = Number(warehouseStock);
    if (basePriceCents === null) {
      setError(new Error('Informe um preço unitário válido maior que R$ 0,00.'));
      return;
    }
    if (!Number.isInteger(parsedStock) || parsedStock < 0) {
      setError(new Error('Informe um estoque de armazém inteiro não negativo.'));
      return;
    }
    const challenge = token;
    setToken(null);
    setBusy(true);
    setError(undefined);
    try {
      await api.post(
        `/api/v1/erp-destinations/${destination.id}/catalog`,
        {
          sku: sku.trim(),
          title: title.trim(),
          basePriceCents,
          warehouseStock: parsedStock,
          variantGroup: variantGroup.trim() || null,
          variantLabel: variantLabel.trim() || null,
          status,
        },
        challenge,
      );
      toast({ title: 'Item salvo no Mock ERP', description: `${sku.trim()} cadastrado para teste e importação.`, tone: 'success' });
      setSku('');
      setTitle('');
      setVariantGroup('');
      setVariantLabel('');
      catalogQuery.reload();
      onChanged();
    } catch (err) {
      setError(err);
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
      title={`Catálogo de teste · ${destination.name}`}
      description="Cadastre itens de teste diretamente no Mock ERP isolado deste negócio para ensaiar a importação pelo painel."
    >
      <div className="stack">
        <Alert title="Simulador em memória" tone="info">
          Este catálogo vive apenas na memória do Mock ERP ({catalog?.instanceStartedAt ? `iniciado em ${dateTime(catalog.instanceStartedAt)}` : 'instância ativa'}). Salvar itens aqui não dispara reposição automática (ERP_SYNC) nem altera o Hub até você importar explicitamente.
        </Alert>

        <form onSubmit={submit} className="stack">
          <div className="two-columns">
            <Field label="SKU no ERP" hint="Sem espaços. Ex.: SKU-ERP-01" required>
              <Input value={sku} onChange={e => setSku(e.target.value)} required maxLength={100} placeholder="SKU-ERP-01" />
            </Field>
            <Field label="Preço base (R$)" required>
              <Input value={priceBrl} onChange={e => setPriceBrl(e.target.value)} required placeholder="49,90" />
            </Field>
          </div>
          <Field label="Título do produto" required>
            <Input value={title} onChange={e => setTitle(e.target.value)} required maxLength={500} placeholder="Ex.: Teclado Mecânico ABNT2" />
          </Field>
          <div className="three-columns">
            <Field label="Estoque no armazém ERP" required>
              <Input type="number" min={0} step={1} value={warehouseStock} onChange={e => setWarehouseStock(e.target.value)} required />
            </Field>
            <Field label="Grupo de variação (opcional)">
              <Input value={variantGroup} onChange={e => setVariantGroup(e.target.value)} maxLength={120} placeholder="Ex.: Cor" />
            </Field>
            <Field label="Rótulo da variação (opcional)">
              <Input value={variantLabel} onChange={e => setVariantLabel(e.target.value)} maxLength={120} placeholder="Ex.: Preto" />
            </Field>
          </div>
          <Field label="Situação no ERP">
            <Select value={status} onChange={e => setStatus(e.target.value as 'ACTIVE' | 'INACTIVE')}>
              <option value="ACTIVE">Ativo</option>
              <option value="INACTIVE">Inativo</option>
            </Select>
          </Field>

          {error != null && <Alert title="Não foi possível salvar no Mock ERP" tone="danger">{errorText(error)}</Alert>}
          {account && <TurnstileWidget key={epoch} action="domain_mutation" cdata={account.csrfToken} onToken={setToken} />}

          <div className="actions">
            <Button type="submit" loading={busy} disabled={!token || !sku.trim() || !title.trim()}>
              Salvar item no Mock ERP
            </Button>
            {destination.state === 'ACTIVE' && (
              <Button type="button" variant="secondary" disabled={busy} onClick={onOpenImport}>
                Importar catálogo deste ERP
              </Button>
            )}
            <Button type="button" variant="ghost" disabled={busy} onClick={close}>
              Fechar
            </Button>
          </div>
        </form>

        <div className="stack">
          <h3>Itens atuais no Mock ERP ({catalog?.paging.total ?? 0})</h3>
          <QueryState query={catalogQuery}>
            {!catalog || catalog.data.length === 0 ? (
              <EmptyState
                headingLevel={3}
                title="Nenhum item no Mock ERP"
                description="Cadastre um item acima para disponibilizá-lo na importação de catálogo."
              />
            ) : (
              <div className="stack">
                {catalog.data.map(entry => (
                  <div className="mapping-row" key={entry.sku}>
                    <div>
                      <strong>{entry.sku}</strong> · {entry.title}
                      <p className="oh-hint">
                        {currency(entry.basePriceCents)} · Armazém: {number(entry.warehouseStock)} un.
                        {entry.variantLabel ? ` · ${entry.variantGroup ? `${entry.variantGroup}: ` : ''}${entry.variantLabel}` : ''}
                      </p>
                    </div>
                    <Badge value={entry.status} />
                  </div>
                ))}
              </div>
            )}
          </QueryState>
        </div>
      </div>
    </Dialog>
  );
}
