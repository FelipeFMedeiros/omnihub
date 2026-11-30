import { useRef, useState, type ReactNode, type FormEvent } from 'react';
import { Alert, Button, Dialog, EmptyState, ErrorState, Pagination, Skeleton, StatusBadge, useToast, type Tone } from '@omnihub/ui';
import { RefreshCw } from 'lucide-react';
import { errorText } from '../api/client';
import { useSession } from '../auth';
import { TurnstileWidget } from './TurnstileWidget';

export const dateTime = (value: string | number | null | undefined) => value == null ? 'Sem registro' : new Date(value).toLocaleString('pt-BR');
export const number = (value: number) => value.toLocaleString('pt-BR', { maximumFractionDigits: 2 });
export const currency = (cents: number) => (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
export const modeLabel = (mode: string) => mode === 'LOCAL_FIXTURE' ? 'Simulação local' : 'API oficial · usuário de teste';
const labels: Record<string, string> = {
  QUEUED: 'Na fila', PROCESSING: 'Processando', SUCCEEDED: 'Concluído', COMPLETED: 'Concluído', FAILED: 'Falhou', CREATED: 'Pedido criado', DUPLICATE: 'Duplicado',
  CONNECTED: 'Vinculada', NOT_CONNECTED: 'Não conectada', REAUTH_REQUIRED: 'Reconectar', DISABLED: 'Desabilitada', ACTIVE: 'Ativa', ERROR: 'Erro',
  DRAFT: 'Rascunho', ARCHIVED: 'Arquivado',
  AVAILABLE: 'Disponível na medição', UNAVAILABLE: 'Indisponível na medição', NOT_MEASURED: 'Sem medição', NOT_CONFIGURED: 'Sem medição configurada', NOT_IMPLEMENTED: 'Ainda indisponível',
  CONFIRMED: 'Confirmado', EXHAUSTED: 'Tentativas esgotadas', NOT_STARTED: 'Não iniciado', PENDING: 'Pendente', STARTED: 'Aguardando autorização', EXCHANGING: 'Validando retorno', EXPIRED: 'Expirada',
  CONSUMED: 'Consumida no faturamento', RELEASED: 'Liberada', NONE: 'Sem reserva', INITIAL_BASELINE: 'Linha de base inicial', SALE: 'Reserva de venda', FULFILLMENT: 'Faturamento', CANCELLATION: 'Cancelamento', ERP_SYNC: 'Reposição ERP', MANUAL_ADJUST: 'Ajuste manual',
  REJECTED: 'Rejeitado pelo negócio', CANCELLED: 'Cancelado', TEMPORARY_FAILURE: 'Falha transitória', PERMANENT_FAILURE: 'Falha permanente',
  HUB_MANUAL: 'Cadastro manual no Hub', CONNECTION: 'Loja conectada', ERP: 'ERP dedicado', HUB: 'Hub (gestão no painel)',
  PRIMARY_SET: 'Referência principal definida', PRIMARY_CLEARED: 'Referência principal removida', PRIMARY_INVALIDATED: 'Referência principal desativada', STOCK_AUTHORITY_CHANGED: 'Origem do estoque físico alterada',
  PRIMARY_CONNECTION_DISABLED: 'A loja definida como principal foi desabilitada.',
  PRIMARY_ERP_DISABLED: 'O destino ERP definido como principal foi desabilitado.',
  ACTIVE_RESERVATIONS: 'há reservas ativas em estoque',
  OPEN_ORDERS: 'há pedidos pendentes ou pagos em aberto',
  PENDING_JOBS: 'há processamentos pendentes ou com falha',
  PENDING_DISPATCHES: 'há despachos ao ERP não confirmados',
  ACTIVE_RECONCILIATION: 'há reconciliação de ERP em andamento',
  CREATE: 'Criar produto',
  LINK_EXISTING: 'Vincular existente',
  UPDATE_ALLOWED: 'Atualizar cadastro',
  SKIP_IDENTICAL: 'Ignorar idêntico',
  CONFLICT: 'Conflito',
  RUNNING: 'Em andamento',
  COMPLETED_WITH_ERRORS: 'Concluído com falhas',
  LINKED: 'Vinculado',
  UPDATED: 'Atualizado',
  SKIPPED: 'Ignorado',
  PAUSED: 'Pausado',
  CLOSED: 'Encerrado',
  UNDER_REVIEW: 'Em revisão',
  INACTIVE: 'Inativo',
  UNKNOWN: 'Indefinido',
  DECLARED_AVAILABLE: 'Saldo declarado no anúncio (referência)',
  WAREHOUSE_PHYSICAL: 'Saldo físico no Mock ERP',
  REFERENCE_RANGE: 'Faixa de referência',
  MANAGED_MOCK_TEMPLATE: 'Mock ERP isolado (gerenciado)',
  OPERATOR_EXTERNAL: 'ERP dedicado (operador)',
  APPLIED: 'Aplicado',
  REQUIRES_DATA: 'Requer dados',
  UNSUPPORTED: 'Não suportado',
  UNCERTAIN: 'Resultado incerto',
  SUPERSEDED: 'Superada',
  UNLINKED: 'Não vinculado',
  PUBLISH_NEW: 'Publicar novo',
  UPDATE_CATALOG: 'Atualizar cadastro',
  SYNC_STOCK: 'Sincronizar saldo',
  RECONCILE_UNCERTAIN: 'Reconciliar na origem',
  SANDBOX_NOT_IMPLEMENTED: 'Amazon sandbox (TASK-011)',
  SIMULATION_NOT_IMPLEMENTED: 'Shopee simulada (TASK-012)',
};
export const label = (value: string | null | undefined) => value ? labels[value] ?? value : 'Sem registro';
export function Badge({ value, children, tone: forcedTone }: { value: string | null | undefined; children?: ReactNode; tone?: Tone }) {
  const tone: Tone = forcedTone ?? (['CONFIRMED', 'CONNECTED', 'AVAILABLE', 'SUCCEEDED', 'COMPLETED', 'CONSUMED', 'CREATE', 'CREATED', 'LINK_EXISTING', 'LINKED', 'UPDATE_ALLOWED', 'UPDATED', 'APPLIED'].includes(value ?? '') ? 'success' : ['FAILED', 'ERROR', 'UNAVAILABLE', 'EXHAUSTED', 'CONFLICT'].includes(value ?? '') ? 'danger' : ['ACTIVE', 'DRAFT', 'QUEUED', 'PROCESSING', 'REAUTH_REQUIRED', 'PENDING', 'EXPIRED', 'RUNNING', 'COMPLETED_WITH_ERRORS', 'PAUSED', 'UNDER_REVIEW', 'REQUIRES_DATA', 'UNCERTAIN'].includes(value ?? '') ? 'warning' : 'neutral');
  return <StatusBadge tone={tone}>{children ?? label(value)}</StatusBadge>;
}
export function PageTitle({ eyebrow, title, description, children }: { eyebrow: string; title: string; description: string; children?: ReactNode }) {
  return <div className="page-heading"><div><p className="oh-overline">{eyebrow}</p><h1>{title}</h1><p className="muted">{description}</p></div>{children}</div>;
}
export function QuerySkeleton({ overview = false }: { overview?: boolean }) {
  return <div className="query-skeleton" role="status" aria-label="Carregando dados do negócio" aria-busy="true">
    {overview ? <><div className="metric-grid">{Array.from({ length: 4 }, (_, i) => <div className="summary-metric" key={i}><Skeleton className="skeleton-label" /><Skeleton className="skeleton-value" /><Skeleton className="skeleton-label" /></div>)}</div><Skeleton className="skeleton-overview" /><Skeleton className="skeleton-section" /></> : <>{Array.from({ length: 3 }, (_, i) => <Skeleton className="skeleton-row" key={i} />)}</>}
  </div>;
}
export function QueryState({ query, empty, children, loading }: { query: { data?: unknown; busy: boolean; error?: unknown; stale: boolean; reload: () => void; updatedAt?: number }; empty?: boolean; children: ReactNode; loading?: ReactNode }) {
  if (!query.data && query.busy) return loading ?? <QuerySkeleton />;
  if (!query.data && query.error) return <ErrorState headingLevel={2} title="Não foi possível carregar" description={errorText(query.error)} onRetry={query.reload} />;
  return <div className="query-state" aria-busy={query.busy || undefined}><span className="query-refresh-status" role="status">{query.busy ? 'Atualizando…' : ''}</span>{query.error != null && <Alert title="Atualização não concluída" tone="danger" action={<Button variant="secondary" onClick={query.reload}>Tentar novamente</Button>}>{errorText(query.error)}</Alert>}{query.stale && <Alert title="Dados possivelmente desatualizados" tone="warning">Última consulta: {dateTime(query.updatedAt)}. Atualize para verificar o estado atual.</Alert>}{empty ? <EmptyState title="Ainda não há registros" description="Conecte uma loja e cadastre os vínculos dos anúncios com o catálogo canônico. Conectar uma loja não importa produtos nem estoque." /> : children}</div>;
}
export function Refresh({ query }: { query: { busy: boolean; reload: () => void } }) { return <Button variant="secondary" disabled={query.busy} aria-busy={query.busy || undefined} onClick={query.reload}><RefreshCw className={query.busy ? 'oh-spinner' : undefined} size={16} aria-hidden="true" />Atualizar</Button>; }
export function Pager({ offset, length, limit = 10, onChange, busy = false, context = 'registros' }: { offset: number; length: number; limit?: number; onChange: (offset: number) => void; busy?: boolean; context?: string }) {
  return <Pagination navigationLabel={`Paginação de ${context}`} hasPrevious={!busy && offset > 0} hasNext={!busy && length === limit} onPrevious={() => onChange(Math.max(0, offset - limit))} onNext={() => onChange(offset + limit)} label={length ? `Registros ${offset + 1}–${offset + length} · total não informado` : `Página vazia · posição ${offset} · volte à anterior`} />;
}
export interface Mutation { title: string; description: string; fields?: ReactNode; submitLabel?: string; run: (token: string, data: FormData) => Promise<unknown>; done?: () => void; }
export function MutationDialog({ mutation, close }: { mutation: Mutation | null; close: () => void }) {
  const { account } = useSession();
  const toast = useToast();
  const opener = useRef(mutation ? document.activeElement as HTMLElement | null : null);
  const [token, setToken] = useState<string | null>(null), [epoch, setEpoch] = useState(0), [busy, setBusy] = useState(false), [error, setError] = useState<unknown>();
  async function submit(event: FormEvent) {
    event.preventDefault(); if (!token || busy || !mutation) return;
    const challenge = token, data = new FormData(event.currentTarget as HTMLFormElement); setToken(null); setBusy(true); setError(undefined);
    try { await mutation.run(challenge, data); toast({ title: 'Ação concluída', description: mutation.title, tone: 'success' }); mutation.done?.(); close(); }
    catch (e) { setError(e); }
    finally { setBusy(false); setEpoch(v => v + 1); }
  }
  return <Dialog open={!!mutation} dismissDisabled={busy} onCloseAutoFocus={event => { if (opener.current?.isConnected) { event.preventDefault(); opener.current.focus(); } }} onOpenChange={open => { if (!open && !busy) close(); }} title={mutation?.title ?? 'Ação'} description={mutation?.description ?? ''}>
    <form onSubmit={submit} className="stack">{mutation?.fields}{error != null && <Alert title="Ação não concluída" tone="danger">{errorText(error)}</Alert>}{account && <TurnstileWidget key={epoch} action="domain_mutation" cdata={account.csrfToken} onToken={setToken} />}<div className="actions"><Button variant="secondary" disabled={busy} onClick={close}>Cancelar</Button><Button type="submit" loading={busy} disabled={!token}>{mutation?.submitLabel ?? 'Confirmar ação'}</Button></div></form>
  </Dialog>;
}
