import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Alert, Button, Card, CodePanel, DataTable, EmptyState, Field, Select, Tabs, Timeline } from '@omnihub/ui';
import { ArrowRight, Workflow } from 'lucide-react';
import { api } from '../api/client';
import type { Page, Processing, Trace } from '../api/contracts';
import { useQuery } from '../api/useQuery';
import { Badge, dateTime, label, modeLabel, MutationDialog, number, Pager, PageTitle, QueryState, Refresh, type Mutation } from '../components/shared';
import { pageOffset } from './InventoryControl';
import { stageLabels } from './DashboardOverview';

export function CompilerPipelineInspector() {
  const [params, setParams] = useSearchParams();
  const offset = pageOffset(params.get('offset')), processingId = params.get('processingId');
  const validId = processingId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(processingId);
  const jobs = useQuery<Page<Processing>>(`/api/v1/dashboard/processings?limit=10&offset=${offset}`, 15000);
  const trace = useQuery<Trace>(validId ? `/api/v1/dashboard/processings/${processingId}` : null, 5000);
  const [mutation, setMutation] = useState<Mutation | null>(null);
  const change = (key: string, value: string) => setParams(previous => { const next = new URLSearchParams(previous); next.set(key, value); return next; });
  const t = trace.data;
  return <div className="stack page"><PageTitle eyebrow="Rastreabilidade" title="Inspetor do pipeline" description="Uma execução, três representações. Investigue a tradução e a entrega ao ERP."><Refresh query={jobs} /></PageTitle>
    <Card title="Execuções recentes" description="Atualiza a cada 15 s; seleção e execução permanecem na URL."><QueryState query={jobs} empty={jobs.data?.data.length === 0}><div className="execution-list">{jobs.data?.data.map(job => <button type="button" className={`execution ${job.id === processingId ? 'selected' : ''}`} aria-pressed={job.id === processingId} key={job.id} onClick={() => change('processingId', job.id)}><span><strong>{dateTime(job.createdAt)}</strong><span className="muted">{modeLabel(job.transportMode)}</span><span className="mono">{job.id}</span></span><span><Badge value={job.state} />{job.errorCode && <span className="error-code">{job.errorCode}{job.diagnostics ? ` · HTTP ${job.diagnostics.httpStatus}` : ''}</span>}</span></button>)}</div></QueryState><Pager offset={offset} length={jobs.data?.data.length ?? 0} busy={jobs.busy} onChange={n => change('offset', String(n))} /></Card>
    {!processingId && <EmptyState title="Escolha uma execução para inspecionar" description="Os três snapshots são lidos do mesmo processamento persistido e mascarados no servidor." icon={<Workflow />} />}
    {processingId && !validId && <Alert title="Referência de execução inválida" tone="danger">Selecione uma execução da lista.</Alert>}
    {validId && <QueryState query={trace}>{t && <>
      <Card title="Execução selecionada" description={t.processingId} action={<Refresh query={trace} />}><div className="stack"><div className="actions"><Badge value={t.state} /><span className="environment">{modeLabel(t.transportMode)}</span><span>{t.source}</span></div><dl className="facts"><dt>Recebida</dt><dd>{dateTime(t.createdAt)}</dd><dt>Finalizada</dt><dd>{dateTime(t.finishedAt)}</dd><dt>Resultado</dt><dd>{label(t.outcome)}</dd><dt>Reserva</dt><dd><Badge value={t.reservationState}>{t.reservationState === 'ACTIVE' ? 'Reserva ativa' : label(t.reservationState)}</Badge></dd><dt>Entrega ao ERP</dt><dd><Badge value={t.dispatchState} /></dd><dt>Pedido ligado</dt><dd className="mono">{t.orderId ?? 'Sem pedido consolidado'}</dd></dl>
        {t.errorCode && <Alert title="Execução não concluída" tone={t.errorCode === 'INSUFFICIENT_CANONICAL_STOCK' || t.errorCode.startsWith('ADAPTER_') || t.errorCode === 'UNMAPPED_SPOKE_SKU' ? 'warning' : 'danger'}><div>{t.errorCode}</div>{t.diagnostics && <div className="muted">{[`HTTP ${t.diagnostics.httpStatus}`, t.diagnostics.logicalEndpoint, t.diagnostics.externalCode, t.diagnostics.blockedBy].filter(Boolean).join(' · ')}{t.diagnostics.externalMessage ? ` — ${t.diagnostics.externalMessage}` : ''}{t.diagnostics.causes.length > 0 ? ` (${t.diagnostics.causes.map(c => c.code).join(', ')})` : ''}</div>}</Alert>}
        {t.reservationState === 'ACTIVE' && <Alert title="A reserva continua ativa" tone="warning">Falha ou esgotamento de entrega ao ERP não libera o estoque reservado. Concilie o destino antes de uma nova tentativa.</Alert>}
        {t.transportMode === 'LOCAL_FIXTURE' && <Alert title="Origem sintética local" tone="info">Este processamento usa uma fixture criada no servidor. Não representa uma compra ou consulta oficial ao marketplace.</Alert>}
        {t.state === 'FAILED' && <Button variant="secondary" onClick={() => setMutation({ title: 'Criar nova execução', description: 'O trace histórico será preservado. O servidor verificará se a tentativa é permitida; o orçamento ERP não é reiniciado e uma reserva existente não é liberada.', submitLabel: 'Solicitar nova execução', run: async token => { const result = await api.post<{ processingId: string; retryOf: string }>(`/api/v1/dashboard/processings/${t.processingId}/retry`, undefined, token); change('processingId', result.processingId); jobs.reload(); } })}>Solicitar nova execução</Button>}
      </div></Card>
      <Snapshots key={t.processingId} trace={t} stage={params.get('stage') ?? 'raw'} setStage={s => change('stage', s)} />
      <div className="two-columns"><Card title="Tentativas de entrega" description="Estado atual do pedido ligado; orçamento persistente de até três chamadas.">{t.attempts.length ? <Timeline items={t.attempts.map(a => ({ id: String(a.ordinal), title: `Tentativa ${a.ordinal} · ${label(a.outcome)}`, description: `HTTP ${a.httpStatus ?? 'sem resposta'} · ${a.durationMs == null ? 'sem duração medida' : `${number(a.durationMs)} ms`} · final ${dateTime(a.finishedAt)}`, time: dateTime(a.startedAt), dateTime: a.startedAt, tone: a.outcome === 'CONFIRMED' ? 'success' : 'warning' }))} /> : <p>Nenhuma chamada ao ERP registrada.</p>}</Card><Card title="Latência desta execução" description="Tempos históricos em ms; ERP inclui HTTP, esperas e confirmação local.">{t.timingsMs ? <DataTable data={Object.entries(t.timingsMs)} getRowKey={r => r[0]} caption="Latência por etapa desta execução" columns={[{ key: 'stage', label: 'Etapa', render: r => stageLabels[r[0]] ?? r[0] }, { key: 'ms', label: 'ms', align: 'right', render: r => number(r[1]) }]} /> : <p>Sem amostras de duração para esta execução.</p>}</Card></div>
    </>}</QueryState>}
    <MutationDialog key={mutation?.title ?? 'closed'} mutation={mutation} close={() => setMutation(null)} />
  </div>;
}
function Snapshots({ trace, stage, setStage }: { trace: Trace; stage: string; setStage: (s: string) => void }) {
  const [selected, setSelected] = useState('');
  const metadata = trace.transformations.find(t => t.id === selected);
  const panels = ([['raw', '1 · Raw JSON'], ['canonical', '2 · IR Canônica'], ['erp', '3 · Payload ERP']] as const).map(([id, title]) => {
    const snapshot = trace.snapshots[id];
    const formatted = formatSnapshot(snapshot, metadata?.paths[id] ?? []);
    return { id, label: title, content: <CodePanel title={title} subtitle={`Execução ${trace.processingId} · snapshot mascarado`} code={formatted.code} highlightLines={formatted.lines} /> };
  });
  return <section className="stack" aria-label="Snapshots da execução"><div className="section-heading"><div><h2>Pipeline de compilação</h2><p className="muted">Snapshots históricos do servidor · dados pessoais mascarados · sem tradução no navegador.</p></div></div>
    <Field label="Destacar transformação" hint="Somente metadados publicados pelo adaptador; dados pessoais permanecem ocultos."><Select value={selected} onChange={e => setSelected(e.target.value)}><option value="">Sem destaque</option>{trace.transformations.map(t => <option value={t.id} key={t.id}>{t.label}</option>)}</Select></Field>{metadata && <Alert title={metadata.label} tone="info">{metadata.description}</Alert>}{!trace.transformations.length && <p className="muted">Sem transformação publicada para esta execução.</p>}
    <div className="pipeline-desktop">{panels.map(p => <div key={p.id}>{p.content}</div>)}</div><div className="pipeline-mobile"><Tabs label="Etapas da mesma execução" items={panels} value={panels.some(p => p.id === stage) ? stage : 'raw'} onValueChange={setStage} /></div>
  </section>;
}

/** Presentation only: JSON values are unchanged; pointers originate in adapter metadata. */
export function formatSnapshot(snapshot: unknown, pointers: readonly string[]) {
  const code = JSON.stringify(snapshot ?? null, null, 2), lines: number[] = [];
  function visit(value: unknown, path: string, start: number) {
    if (pointers.includes(path)) lines.push(start);
    if (!value || typeof value !== 'object') return;
    let cursor = start + 1;
    for (const [key, child] of Object.entries(value)) {
      visit(child, `${path}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`, cursor);
      cursor += JSON.stringify(child, null, 2).split('\n').length;
    }
  }
  visit(snapshot, '', 1);
  return { code, lines };
}
