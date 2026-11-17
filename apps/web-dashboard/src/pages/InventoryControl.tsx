import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Alert, Button, Card, DataTable, Field, Input, Select } from '@omnihub/ui';
import { Package, Plus } from 'lucide-react';
import { api } from '../api/client';
import { useQuery } from '../api/useQuery';
import type { Connection, Mapping, Movement, Page, Product } from '../api/contracts';
import { Badge, dateTime, label, modeLabel, MutationDialog, number, Pager, PageTitle, QueryState, Refresh, type Mutation } from '../components/shared';

export function pageOffset(value: string | null) { const n = Number(value); return Number.isSafeInteger(n) && n >= 0 && n <= 2147483637 ? n : 0; }
export function InventoryControl() {
  const [params, setParams] = useSearchParams();
  const offset = pageOffset(params.get('offset')), mapOffset = pageOffset(params.get('mappingsOffset')), sku = params.get('sku');
  const inventory = useQuery<Page<Product>>(`/api/v1/inventory?limit=10&offset=${offset}`);
  const mappings = useQuery<Page<Mapping>>(`/api/v1/dashboard/mappings?limit=10&offset=${mapOffset}`);
  const connections = useQuery<{ data: Connection[] }>('/api/v1/connections');
  const [mutation, setMutation] = useState<Mutation | null>(null);
  const change = (key: string, value: string) => setParams(previous => { const next = new URLSearchParams(previous); next.set(key, value); return next; });
  const selected = inventory.data?.data.find(p => p.sku === sku);
  const createMapping = (product: Product) => {
    const shops = connections.data?.data.filter(c => c.platform === 'MERCADO_LIVRE' && c.state === 'ACTIVE' && c.status === 'CONNECTED') ?? [];
    setMutation({ title: `Vincular anúncio · ${product.sku}`, description: 'O vínculo resolve o anúncio desta loja para o SKU canônico. Não importa estoque ou catálogo. A sincronização usa o saldo autorizado pelo servidor.',
      fields: <><Field label="Loja Mercado Livre" required><Select name="connectionId" required defaultValue=""><option value="" disabled>Selecione a loja</option>{shops.map(c => <option value={c.id} key={c.id}>{c.name} · {modeLabel(c.transportMode)}</option>)}</Select></Field>{!shops.length && <Alert title="Conecte uma loja primeiro" tone="warning">Nenhuma loja Mercado Livre ativa foi encontrada.</Alert>}<Field label="ID do anúncio" hint="Identificador do anúncio, por exemplo MLB1234567890. Não informe uma URL." required><Input name="externalItemId" required maxLength={150} /></Field><Field label="ID da variação" hint="Deixe vazio para anúncio sem variação."><Input name="externalVariantId" maxLength={100} /></Field><Field label="Sincronização de saldo"><Select name="syncEnabled" defaultValue="Y"><option value="Y">Habilitada</option><option value="N">Desabilitada</option></Select></Field></>,
      run: (token, data) => api.post('/api/v1/dashboard/mappings', { connectionId: data.get('connectionId'), productId: product.id, marketplace: 'MERCADO_LIVRE', externalItemId: data.get('externalItemId'), externalVariantId: data.get('externalVariantId'), syncEnabled: data.get('syncEnabled') }, token), done: mappings.reload });
  };
  return <div className="stack page"><PageTitle eyebrow="Catálogo central" title="Estoque canônico" description="Um saldo por produto, com reservas e vínculos rastreáveis."><Refresh query={inventory} /></PageTitle>
    <Alert title="Saldo fornecido pelo Hub" tone="info">Disponível já considera reservas e segurança no servidor. A tela não recalcula esse valor.</Alert>
    <QueryState query={inventory} empty={inventory.data?.data.length === 0}>
      <div className="stock-table"><DataTable data={inventory.data?.data ?? []} getRowKey={p => p.id} caption="Estoque canônico · valores em unidades" columns={[
        { key: 'product', label: 'Produto / SKU', render: p => <div><strong>{p.title}</strong><p className="muted">{p.sku}</p></div> },
        { key: 'current', label: 'Físico', align: 'right', render: p => p.currentStock }, { key: 'reserved', label: 'Reservado', align: 'right', render: p => p.reservedStock }, { key: 'safety', label: 'Segurança', align: 'right', render: p => p.safetyStock }, { key: 'available', label: 'Disponível', align: 'right', render: p => <strong>{p.availableStock}</strong> },
        { key: 'detail', label: 'Detalhes', render: p => <Button variant="secondary" size="sm" onClick={() => change('sku', p.sku)} aria-label={`Ver produto ${p.sku}`}>Ver produto</Button> },
      ]} /></div>
      <div className="stock-mobile">{inventory.data?.data.map(p => <Card key={p.id} title={p.title} description={p.sku}><dl className="facts"><dt>Disponível</dt><dd><strong>{p.availableStock} un.</strong></dd><dt>Físico</dt><dd>{p.currentStock}</dd><dt>Reservado</dt><dd>{p.reservedStock}</dd><dt>Segurança</dt><dd>{p.safetyStock}</dd></dl><Button variant="secondary" onClick={() => change('sku', p.sku)} aria-label={`Ver produto ${p.sku}`}>Ver produto</Button></Card>)}</div>
    </QueryState><Pager context="produtos" offset={offset} length={inventory.data?.data.length ?? 0} busy={inventory.busy} onChange={value => { setParams(previous => { const p = new URLSearchParams(previous); p.set('offset', String(value)); p.delete('sku'); p.delete('ledgerOffset'); return p; }); }} />
    {sku && <section className="stack detail" aria-label={`Detalhes de ${sku}`}><Card title={selected?.title ?? sku} description={`SKU ${sku}`} action={<Button variant="ghost" onClick={() => setParams(previous => { const p = new URLSearchParams(previous); p.delete('sku'); p.delete('ledgerOffset'); return p; })}>Fechar detalhes</Button>}>
      {selected && <><dl className="facts"><dt>Físico</dt><dd>{selected.currentStock} un.</dd><dt>Reservado</dt><dd>{selected.reservedStock} un.</dd><dt>Segurança</dt><dd>{selected.safetyStock} un.</dd><dt>Disponível</dt><dd>{selected.availableStock} un.</dd><dt>Atualizado no servidor</dt><dd>{dateTime(selected.updatedAt)}</dd><dt>Preço base</dt><dd>{(selected.basePriceCents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</dd></dl><Button variant="secondary" onClick={() => createMapping(selected)}><Plus size={16} aria-hidden="true" />Vincular anúncio</Button></>}
      {!selected && <p className="muted">Produto fora da página de estoque atual. O histórico abaixo consulta o SKU na sessão autenticada.</p>}
    </Card><Ledger sku={sku} offset={pageOffset(params.get('ledgerOffset'))} onOffset={n => change('ledgerOffset', String(n))} /></section>}
    <Card title="Mapeamentos de anúncios" description="Página de vínculos do negócio; inclui SKU, loja e último envio de saldo." action={<Refresh query={mappings} />}><QueryState query={mappings} empty={mappings.data?.data.length === 0}><div className="mapping-list">{mappings.data?.data.map(m => <article className="mapping-row" key={m.id}><div><h3>{m.sku}</h3><p>{connections.data?.data.find(c => c.id === m.connectionId)?.name ?? `Loja ${m.connectionId}`}</p><p className="muted">{m.marketplace} · {m.externalItemId}{m.externalVariantId ? ` · variação ${m.externalVariantId}` : ' · sem variação'}</p></div><div><Badge value={m.implementation === 'NOT_IMPLEMENTED' ? 'NOT_IMPLEMENTED' : m.syncEnabled === 'Y' ? 'ACTIVE' : 'DISABLED'} /><p>Último saldo enviado: {m.lastSyncQuantity == null ? 'Sem envio' : `${m.lastSyncQuantity} un.`}</p><p className="muted">{dateTime(m.lastSyncedAt)}{m.lastSyncError ? ` · ${m.lastSyncError}` : ''}</p></div></article>)}</div></QueryState><Pager context="mapeamentos" offset={mapOffset} length={mappings.data?.data.length ?? 0} busy={mappings.busy} onChange={n => change('mappingsOffset', String(n))} /></Card>
    <Alert title="Previsão ARIMA indisponível" tone="info">A integração da previsão pertence à TASK-007. Sem estimativa de demanda nesta versão.</Alert><MutationDialog key={mutation?.title ?? 'closed'} mutation={mutation} close={() => setMutation(null)} />
  </div>;
}
function Ledger({ sku, offset, onOffset }: { sku: string; offset: number; onOffset: (n: number) => void }) {
  const ledger = useQuery<Page<Movement>>(`/api/v1/inventory/${encodeURIComponent(sku)}/ledger?limit=10&offset=${offset}`);
  return <Card title="Livro de movimentações" description="availableAfter é físico menos reservado, sem descontar a segurança." action={<Refresh query={ledger} />}><QueryState query={ledger} empty={ledger.data?.data.length === 0}><DataTable data={ledger.data?.data ?? []} getRowKey={m => m.id} caption={`Movimentações de ${sku}`} columns={[{ key: 'reason', label: 'Motivo', render: m => label(m.reason) }, { key: 'delta', label: 'Delta disponível', align: 'right', render: m => number(m.delta) }, { key: 'after', label: 'Saldo após (sem segurança)', align: 'right', render: m => m.availableAfter }, { key: 'date', label: 'Horário', render: m => dateTime(m.timestamp) }]} /></QueryState><Pager context="movimentações" offset={offset} length={ledger.data?.data.length ?? 0} busy={ledger.busy} onChange={onOffset} /></Card>;
}
