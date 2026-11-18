import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Alert, Button, Card, EmptyState, Field, Select } from '@omnihub/ui';
import { ChevronDown, FlaskConical, Link2, Plus, Star } from 'lucide-react';
import { api } from '../api/client';
import type { Attempt, Connection, Destination, PrimaryReferenceKind, StockAuthorityPolicy, WorkspaceCatalogSettings } from '../api/contracts';
import { useQuery } from '../api/useQuery';
import { Badge, dateTime, label, modeLabel, MutationDialog, number, PageTitle, QueryState, Refresh, type Mutation } from '../components/shared';
import { AddShopDialog } from '../components/AddShopDialog';

function isCatalogSettings(value: unknown): value is WorkspaceCatalogSettings {
  return Boolean(value && typeof value === 'object' && 'stockAuthority' in value && 'revision' in value);
}

function encodePrimaryValue(kind: PrimaryReferenceKind, id: string): string {
  return `${kind}:${id}`;
}

function decodePrimaryValue(value: string): { kind: PrimaryReferenceKind; id: string } | null {
  if (!value) return null;
  const separator = value.indexOf(':');
  if (separator < 1) return null;
  const kind = value.slice(0, separator);
  const id = value.slice(separator + 1);
  if ((kind !== 'CONNECTION' && kind !== 'ERP') || !id) return null;
  return { kind, id };
}

export function Connections() {
  const shops = useQuery<{ data: Connection[] }>('/api/v1/connections', 15000);
  const erps = useQuery<{ data: Destination[] }>('/api/v1/erp-destinations');
  const settingsQuery = useQuery<WorkspaceCatalogSettings>('/api/v1/workspace/catalog-settings');
  const [mutation, setMutation] = useState<Mutation | null>(null);
  const [adding, setAdding] = useState(false);
  const navigate = useNavigate();

  const settings = isCatalogSettings(settingsQuery.data) ? settingsQuery.data : null;
  const currentPrimaryKey = settings?.primarySource
    ? encodePrimaryValue(settings.primarySource.kind, settings.primarySource.id)
    : '';
  const [selectedPrimary, setSelectedPrimary] = useState(currentPrimaryKey);
  const [selectedAuthority, setSelectedAuthority] = useState<StockAuthorityPolicy>(settings?.stockAuthority ?? 'HUB');

  useEffect(() => {
    setSelectedPrimary(currentPrimaryKey);
  }, [currentPrimaryKey]);

  useEffect(() => {
    if (settings?.stockAuthority) setSelectedAuthority(settings.stockAuthority);
  }, [settings?.stockAuthority]);

  const reloadAll = () => {
    shops.reload();
    erps.reload();
    settingsQuery.reload();
  };

  const eligibleShops = (shops.data?.data ?? []).filter(
    shop => shop.platform === 'MERCADO_LIVRE' && shop.state === 'ACTIVE' && shop.status === 'CONNECTED',
  );
  const eligibleErps = (erps.data?.data ?? []).filter(erp => erp.state === 'ACTIVE');

  const primaryChanged = Boolean(settings) && (selectedPrimary !== currentPrimaryKey || settings?.primarySelectionPending);
  const authorityChanged = Boolean(settings) && selectedAuthority !== settings?.stockAuthority;
  const erpRequiredMissing = selectedAuthority === 'ERP' && !(settings?.activeErpAvailable ?? eligibleErps.length > 0);

  const savePrimary = () => {
    if (!settings) return;
    const next = decodePrimaryValue(selectedPrimary);
    const chosenName = !next
      ? 'Nenhuma referência principal'
      : next.kind === 'CONNECTION'
        ? eligibleShops.find(s => s.id === next.id)?.name ?? 'Loja selecionada'
        : eligibleErps.find(e => e.id === next.id)?.name ?? 'ERP selecionado';
    setMutation({
      title: next ? `Definir referência principal · ${chosenName}` : 'Remover referência principal',
      description: 'Altera apenas a fonte pré-selecionada para futuras importações de catálogo. Não importa produtos, não sobrescreve cadastros existentes e não altera a origem do estoque físico.',
      submitLabel: 'Salvar referência principal',
      fields: (
        <Field label="Observação para auditoria (opcional)">
          <input className="oh-input" name="reason" maxLength={200} placeholder="Ex.: Loja principal de catálogo" />
        </Field>
      ),
      run: (token, data) => api.patch(
        '/api/v1/workspace/catalog-settings/primary',
        {
          expectedRevision: settings.revision,
          primary: next,
          reason: String(data.get('reason') ?? '').trim() || null,
        },
        token,
      ),
      done: reloadAll,
    });
  };

  const saveAuthority = () => {
    if (!settings) return;
    setMutation({
      title: `Alterar origem do estoque físico · ${label(selectedAuthority)}`,
      description: 'Define onde o estoque físico é atualizado continuamente. O servidor só permite a mudança quando não há reservas ativas, pedidos em aberto, processamentos pendentes ou reconciliação em curso.',
      submitLabel: 'Confirmar política de estoque',
      fields: (
        <Field label="Motivo da mudança (opcional)">
          <input className="oh-input" name="reason" maxLength={200} placeholder="Ex.: Passar controle físico para o ERP" />
        </Field>
      ),
      run: (token, data) => api.patch(
        '/api/v1/workspace/catalog-settings/stock-authority',
        {
          expectedRevision: settings.revision,
          stockAuthority: selectedAuthority,
          reason: String(data.get('reason') ?? '').trim() || null,
        },
        token,
      ),
      done: reloadAll,
    });
  };

  const create = () => setAdding(true);

  return (
    <div className="stack page">
      <PageTitle
        eyebrow="Lojas e destino"
        title="Conexões"
        description="Organize suas lojas por canal, escolha o ERP permitido e defina a referência principal do negócio."
      >
        <Button onClick={create}><Plus size={18} aria-hidden="true" />Adicionar loja</Button>
      </PageTitle>

      <Alert title="Conectar é o primeiro passo" tone="info">
        Depois de conectar, cadastre seus produtos em Estoque e vincule cada anúncio ao SKU canônico. Conectar uma loja ou escolher uma referência principal não importa produtos nem altera saldos automaticamente.
      </Alert>

      {settings && (
        <Card
          title="Referência principal e política de estoque"
          description="Referência de entrada de catálogo e origem contínua do estoque físico são decisões independentes."
          action={<Refresh query={settingsQuery} />}
        >
          <div className="stack">
            {settings.primarySelectionPending && (
              <Alert title="Escolha uma nova referência principal" tone="warning">
                {label(settings.primaryPendingReason)} Nenhuma outra loja ou ERP foi escolhido automaticamente. Selecione uma nova referência abaixo ou confirme sem principal.
              </Alert>
            )}

            <div className="two-columns">
              <section className="policy-box stack" aria-label="Referência principal de catálogo">
                <div>
                  <h3>Referência principal de entrada</h3>
                  <p className="oh-hint">
                    Define qual loja ou ERP conectado orienta futuras importações de catálogo. Trocar a principal não migra produtos nem transfere a autoridade do estoque físico.
                  </p>
                </div>

                <Field
                  label="Fonte principal do negócio"
                  hint={
                    settings.primarySource
                      ? `Atual: ${settings.primarySource.name} (${label(settings.primarySource.kind)})`
                      : 'Atual: nenhuma referência principal definida.'
                  }
                >
                  <Select
                    value={selectedPrimary}
                    onChange={e => setSelectedPrimary(e.target.value)}
                  >
                    <option value="">Sem referência principal</option>
                    {eligibleShops.map(shop => (
                      <option key={shop.id} value={encodePrimaryValue('CONNECTION', shop.id)}>
                        Loja · {shop.name} ({modeLabel(shop.transportMode)})
                      </option>
                    ))}
                    {eligibleErps.map(erp => (
                      <option key={erp.id} value={encodePrimaryValue('ERP', erp.id)}>
                        ERP · {erp.name} ({erp.contract})
                      </option>
                    ))}
                  </Select>
                </Field>

                <div className="actions">
                  <Button
                    variant="secondary"
                    disabled={!primaryChanged}
                    onClick={savePrimary}
                  >
                    Salvar referência principal
                  </Button>
                </div>
              </section>

              <section className="policy-box stack" aria-label="Origem do estoque físico">
                <div>
                  <h3>Origem do estoque físico</h3>
                  <p className="oh-hint">
                    Define quem controla o saldo físico continuamente. O saldo disponível publicado aos canais é sempre calculado pelo Hub descontando reservas e margem de segurança.
                  </p>
                </div>

                <Field
                  label="Política de estoque físico"
                  hint={`Política ativa: ${label(settings.stockAuthority)}`}
                >
                  <Select
                    value={selectedAuthority}
                    onChange={e => setSelectedAuthority(e.target.value as StockAuthorityPolicy)}
                  >
                    <option value="HUB">Hub (gestão manual auditada no painel)</option>
                    <option value="ERP">ERP dedicado (atualizações físicas via ERP ativo)</option>
                  </Select>
                </Field>

                {settings.authorityChangeBlocked && (
                  <Alert title="Mudança de origem bloqueada por pendências" tone="warning">
                    Conclua as pendências antes de trocar a política: {settings.authorityBlockReasons.map(r => label(r)).join('; ')}.
                  </Alert>
                )}

                {erpRequiredMissing && (
                  <Alert title="ERP ativo necessário" tone="info">
                    Selecione um destino ERP ativo abaixo antes de transferir a origem do estoque físico para o ERP.
                  </Alert>
                )}

                <div className="actions">
                  <Button
                    variant="secondary"
                    disabled={!authorityChanged || settings.authorityChangeBlocked || erpRequiredMissing}
                    onClick={saveAuthority}
                  >
                    Alterar origem do físico
                  </Button>
                </div>
              </section>
            </div>

            {settings.recentAudit.length > 0 && (
              <details className="diagnostics">
                <summary>
                  <div>
                    <strong>Histórico auditado de preferências</strong>
                    <span className="oh-hint">{settings.recentAudit.length} registro(s) recente(s) · revisão {settings.revision}</span>
                  </div>
                  <ChevronDown size={18} aria-hidden="true" />
                </summary>
                <div className="diagnostics-body">
                  <ul className="audit-list">
                    {settings.recentAudit.map(event => (
                      <li key={event.id}>
                        <strong>{label(event.eventType)}</strong>
                        <span className="oh-hint"> · {dateTime(event.createdAt)}</span>
                        {event.reason && <p className="oh-hint">{label(event.reason)}</p>}
                      </li>
                    ))}
                  </ul>
                </div>
              </details>
            )}
          </div>
        </Card>
      )}

      <div className="section-heading">
        <h2>Suas lojas</h2>
        <Refresh query={shops} />
      </div>
      <QueryState query={shops}>
        {shops.data?.data.length === 0 && (
          <EmptyState
            title="Nenhuma loja conectada"
            description="Você pode adicionar várias lojas Mercado Livre, cada uma com seu ambiente e histórico."
            action={<Button onClick={create}>Adicionar primeira loja</Button>}
            icon={<Link2 />}
          />
        )}
        <div className="connection-grid">
          {shops.data?.data.map(shop => (
            <Shop
              key={shop.id}
              shop={shop}
              isPrimary={settings?.primarySource?.kind === 'CONNECTION' && settings.primarySource.id === shop.id}
              refresh={reloadAll}
              mutate={setMutation}
              inspect={id => navigate(`/inspector?processingId=${encodeURIComponent(id)}`)}
            />
          ))}
        </div>
      </QueryState>

      <Card title="Destino ERP" description="Escolha entre os destinos permitidos para seu negócio." action={<Refresh query={erps} />}>
        <QueryState query={erps}>
          {!erps.data?.data.length ? (
            <EmptyState
              title="Nenhum destino ERP permitido"
              description="Solicite ao operador a configuração de um destino dedicado ao seu negócio."
            />
          ) : (
            <div className="stack">
              {erps.data?.data.map(erp => {
                const isPrimaryErp = settings?.primarySource?.kind === 'ERP' && settings.primarySource.id === erp.id;
                return (
                  <div className="mapping-row" key={erp.id}>
                    <div>
                      <h3>{erp.name}</h3>
                      <p className="muted">{erp.contract}</p>
                      <div className="actions">
                        <Badge value={erp.state} />
                        {isPrimaryErp && (
                          <Badge value="PRIMARY" tone="success">
                            <Star size={12} aria-hidden="true" /> Principal
                          </Badge>
                        )}
                      </div>
                    </div>
                    <Button
                      variant="secondary"
                      disabled={erp.state === 'ACTIVE'}
                      onClick={() => setMutation({
                        title: `Selecionar ERP · ${erp.name}`,
                        description: 'O servidor verificará os trabalhos pendentes antes da troca. Execuções existentes conservam seu destino, payload e orçamento de tentativas.',
                        run: token => api.post('/api/v1/erp-destinations/select', { destinationId: erp.id }, token),
                        done: reloadAll,
                      })}
                    >
                      {erp.state === 'ACTIVE' ? 'Destino selecionado' : 'Selecionar destino'}
                    </Button>
                  </div>
                );
              })}
            </div>
          )}
        </QueryState>
      </Card>

      <div className="two-columns">
        {['Amazon', 'Shopee'].map(name => (
          <Card key={name} title={name} description="Expansão futura">
            <Badge value="NOT_IMPLEMENTED" />
            <p className="muted">Sem adaptador executável nesta versão. Nenhuma conexão ou simulação disponível.</p>
          </Card>
        ))}
      </div>

      <MutationDialog key={mutation?.title ?? 'closed'} mutation={mutation} close={() => setMutation(null)} />
      {adding && <AddShopDialog close={() => setAdding(false)} created={reloadAll} />}
    </div>
  );
}

function Shop({
  shop,
  isPrimary,
  refresh,
  mutate,
  inspect,
}: {
  shop: Connection;
  isPrimary: boolean;
  refresh: () => void;
  mutate: (m: Mutation) => void;
  inspect: (id: string) => void;
}) {
  const official = shop.platform === 'MERCADO_LIVRE' && shop.transportMode === 'OFFICIAL_TEST_USER';
  const oauth = useQuery<{ attempt: Attempt | null }>(official ? `/api/v1/connections/${shop.id}/oauth` : null, 5000);
  const attempt = oauth.data?.attempt;
  const localActive = shop.transportMode === 'LOCAL_FIXTURE' && shop.state === 'ACTIVE' && shop.status === 'CONNECTED';
  const start = () => mutate({
    title: `${shop.status === 'NOT_CONNECTED' ? 'Autorizar' : 'Reconectar'} · ${shop.name}`,
    description: 'A autorização anterior será pausada. Você será levado ao Mercado Livre e retornará a Conexões. Confirme o resultado explicitamente nesta mesma sessão; não há retomada automática de trabalhos falhos.',
    submitLabel: 'Ir ao Mercado Livre',
    run: async token => {
      const result = await api.post<{ authorizationUrl: string; attemptId: string; expiresAt: string }>(`/api/v1/connections/${shop.id}/${shop.status === 'NOT_CONNECTED' ? 'oauth/start' : 'reconnect'}`, undefined, token);
      const url = new URL(result.authorizationUrl);
      if (url.origin !== 'https://auth.mercadolivre.com.br' || url.pathname !== '/authorization' || url.username || url.password) throw new Error('Destino OAuth não autorizado.');
      window.location.assign(url.href);
    },
    done: () => { refresh(); oauth.reload(); },
  });
  return (
    <Card title={shop.name} description={shop.platform === 'MERCADO_LIVRE' ? 'Mercado Livre' : shop.platform}>
      <div className="stack">
        <div className="actions">
          <Badge value={shop.status} />
          {isPrimary && (
            <Badge value="PRIMARY" tone="success">
              <Star size={12} aria-hidden="true" /> Principal
            </Badge>
          )}
          <span className="environment">{modeLabel(shop.transportMode)}</span>
        </div>
        <div>
          <p><strong>Disponibilidade:</strong> {shop.state === 'DISABLED' ? 'Conexão desabilitada' : shop.checkStatus ? <Badge value={shop.checkStatus} /> : 'Sem medição'}</p>
          <p className="muted">
            {shop.checkedAt ? `Medido em ${dateTime(shop.checkedAt)}` : 'Nenhuma verificação registrada'} · {shop.latencyMs == null ? 'Latência não medida' : `${number(shop.latencyMs)} ms`}
            {shop.checkedAt && Date.now() - Date.parse(shop.checkedAt) > 90000 ? ' · Medição antiga' : ''}
          </p>
        </div>
        {official && (
          <QueryState query={oauth}>
            <div className="oauth-status">
              <h3>Autorização desta sessão</h3>
              {attempt ? (
                <>
                  <Badge value={attempt.status} />
                  <p className="muted">Prazo: {dateTime(attempt.expiresAt)}</p>
                  {attempt.status === 'PENDING' && (
                    <Button onClick={() => mutate({
                      title: `Confirmar autorização · ${shop.name}`,
                      description: 'Ativar a autorização pendente validada pelo servidor para esta loja, usando a mesma sessão que iniciou o processo.',
                      run: token => api.post(`/api/v1/connections/${shop.id}/oauth/confirm`, { attemptId: attempt.attemptId }, token),
                      done: () => { refresh(); oauth.reload(); },
                    })}>
                      Confirmar autorização
                    </Button>
                  )}
                  {['STARTED', 'EXCHANGING'].includes(attempt.status) && <p>Aguardando o retorno da autorização. Esta consulta não ativa a loja.</p>}
                  {['EXPIRED', 'FAILED'].includes(attempt.status) && (
                    <Alert title="Inicie uma nova autorização" tone="warning">
                      A tentativa venceu, foi invalidada ou falhou. Ela não será reenviada automaticamente.
                    </Alert>
                  )}
                </>
              ) : (
                <p className="muted">Sem tentativa nesta sessão. Se a autorização foi iniciada em outra sessão ou você entrou novamente, inicie outra tentativa. Resultados antigos não podem ser confirmados por este login.</p>
              )}
            </div>
          </QueryState>
        )}
        <div className="actions">
          {official && <Button variant="secondary" onClick={start}>{shop.status === 'NOT_CONNECTED' ? 'Autorizar loja' : 'Reconectar loja'}</Button>}
          {shop.state === 'ACTIVE' && shop.platform === 'MERCADO_LIVRE' && (
            <Button variant="secondary" onClick={() => mutate({
              title: `Verificar · ${shop.name}`,
              description: 'Medir a identidade e a disponibilidade deste transporte agora. Um vínculo ativo não garante que o canal esteja disponível.',
              run: token => api.post(`/api/v1/connections/${shop.id}/check`, undefined, token),
              done: refresh,
            })}>
              Verificar conexão
            </Button>
          )}
          {shop.state === 'ACTIVE' && (
            <Button variant="danger" onClick={() => mutate({
              title: `Desabilitar · ${shop.name}`,
              description: 'Revoga credenciais e autorizações pendentes, e bloqueia novos trabalhos da loja. O histórico permanece. Reservas já confirmadas não são liberadas; um despacho iniciado pode concluir. Se esta loja for a referência principal, será necessário escolher outra manualmente.',
              submitLabel: 'Desabilitar loja',
              run: token => api.post(`/api/v1/connections/${shop.id}/disable`, undefined, token),
              done: () => { refresh(); oauth.reload(); },
            })}>
              Desabilitar
            </Button>
          )}
        </div>
        {localActive && (
          <div className="simulation">
            <h3><FlaskConical size={18} aria-hidden="true" />Simulação sintética</h3>
            <p>Fixture criada no servidor. Executa parser, reserva e Mock ERP reais, sem compra ou API oficial. Requer anúncio MLB1234567890 mapeado.</p>
            <Button variant="secondary" onClick={() => mutate({
              title: `Simular pedido · ${shop.name}`,
              description: 'Criar um evento sintético LOCAL_FIXTURE. O resultado terá seu próprio processingId e ficará disponível no inspetor.',
              fields: (
                <Field label="Cenário">
                  <Select name="scenario" defaultValue="PAID">
                    <option value="PAID">Pago · tentar reserva e entrega ERP</option>
                    <option value="INVALID_TOTAL">Total inválido · rejeição de negócio</option>
                  </Select>
                </Field>
              ),
              submitLabel: 'Executar simulação',
              run: async (token, data) => {
                const result = await api.post<{ accepted: boolean; processingId: string; origin: string; scenario: string }>(`/api/v1/connections/${shop.id}/simulate`, { scenario: data.get('scenario') }, token);
                inspect(result.processingId);
              },
            })}>
              Simular e inspecionar
            </Button>
          </div>
        )}
      </div>
    </Card>
  );
}
