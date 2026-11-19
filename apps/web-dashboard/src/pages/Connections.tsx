import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Alert, Button, Card, EmptyState, Field, Select } from '@omnihub/ui';
import { ChevronDown, Download, FlaskConical, Link2, PackagePlus, Plus, RefreshCcw, Server, Star } from 'lucide-react';
import { api } from '../api/client';
import type { Attempt, Connection, Destination, ErpDestinationStatus, PrimaryReferenceKind, StockAuthorityPolicy, WorkspaceCatalogSettings } from '../api/contracts';
import { useQuery } from '../api/useQuery';
import { Badge, dateTime, label, modeLabel, MutationDialog, number, PageTitle, QueryState, Refresh, type Mutation } from '../components/shared';
import { AddShopDialog } from '../components/AddShopDialog';
import { MockErpCatalogDialog } from '../components/MockErpCatalogDialog';

function isCatalogSettings(value: unknown): value is WorkspaceCatalogSettings {
  return Boolean(value && typeof value === 'object' && 'stockAuthority' in value && 'revision' in value);
}

function isErpStatus(value: unknown): value is ErpDestinationStatus {
  return Boolean(value && typeof value === 'object' && 'destinationId' in value && 'inMemorySimulator' in value);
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
  const erps = useQuery<{ data: Destination[] }>('/api/v1/erp-destinations', 30000);
  const settingsQuery = useQuery<WorkspaceCatalogSettings>('/api/v1/workspace/catalog-settings', 30000);
  const [mutation, setMutation] = useState<Mutation | null>(null);
  const [adding, setAdding] = useState(false);
  const [catalogErp, setCatalogErp] = useState<Destination | null>(null);
  const [erpStatusVersion, setErpStatusVersion] = useState(0);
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
    setErpStatusVersion(v => v + 1);
  };

  const hasManagedMockErp = (erps.data?.data ?? []).some(erp => erp.providerKind === 'MANAGED_MOCK_TEMPLATE');

  const provisionMockErp = () => {
    setMutation({
      title: 'Preparar Mock ERP de teste isolado',
      description: 'Cria (ou reutiliza) um Mock ERP isolado para este negócio a partir do modelo aprovado pelo servidor, sem URL arbitrária, sem portas adicionais e sem compartilhar dados com outros negócios. O simulador opera em memória.',
      submitLabel: 'Preparar Mock ERP',
      run: token => api.post('/api/v1/erp-destinations/provision-mock', {}, token),
      done: reloadAll,
    });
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
              openImport={() => navigate(`/inventory?importSource=${encodeURIComponent(`CONNECTION:${shop.id}`)}`)}
            />
          ))}
        </div>
      </QueryState>

      <Card
        title="Destino ERP"
        description="Use um destino dedicado do operador ou prepare um Mock ERP isolado permitido pelo servidor para ensaios de catálogo e pedidos."
        action={
          <div className="actions">
            {!hasManagedMockErp && (
              <Button variant="secondary" onClick={provisionMockErp}>
                <Server size={16} aria-hidden="true" />Preparar Mock ERP de teste
              </Button>
            )}
            <Refresh query={erps} />
          </div>
        }
      >
        <QueryState query={erps}>
          {!erps.data?.data.length ? (
            <EmptyState
              headingLevel={3}
              title="Nenhum destino ERP configurado"
              description="Prepare um Mock ERP isolado aprovado pelo servidor para cadastrar itens de teste, importar catálogo e testar o despacho sem configurar URLs ou segredos."
              action={
                <Button onClick={provisionMockErp}>
                  <Server size={16} aria-hidden="true" />Preparar Mock ERP de teste
                </Button>
              }
            />
          ) : (
            <div className="stack">
              {erps.data?.data.map(erp => (
                <ErpDestinationRow
                  key={`${erp.id}:${erpStatusVersion}`}
                  erp={erp}
                  isPrimary={settings?.primarySource?.kind === 'ERP' && settings.primarySource.id === erp.id}
                  mutate={setMutation}
                  refresh={reloadAll}
                  openCatalog={() => setCatalogErp(erp)}
                  openImport={() => navigate(`/inventory?importSource=${encodeURIComponent(`ERP:${erp.id}`)}`)}
                />
              ))}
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
      {catalogErp && (
        <MockErpCatalogDialog
          destination={catalogErp}
          close={() => setCatalogErp(null)}
          onChanged={reloadAll}
          onOpenImport={() => {
            const targetId = catalogErp.id;
            setCatalogErp(null);
            navigate(`/inventory?importSource=${encodeURIComponent(`ERP:${targetId}`)}`);
          }}
        />
      )}
    </div>
  );
}

function ErpDestinationRow({
  erp,
  isPrimary,
  mutate,
  refresh,
  openCatalog,
  openImport,
}: {
  erp: Destination;
  isPrimary: boolean;
  mutate: (m: Mutation) => void;
  refresh: () => void;
  openCatalog: () => void;
  openImport: () => void;
}) {
  const statusQuery = useQuery<ErpDestinationStatus>(`/api/v1/erp-destinations/${erp.id}/status`);
  const status = isErpStatus(statusQuery.data) ? statusQuery.data : null;

  return (
    <div className="erp-card-row stack">
      <div className="mapping-row">
        <div>
          <h3>{erp.name}</h3>
          <p className="muted">
            {erp.contract} · {label(erp.providerKind ?? 'OPERATOR_EXTERNAL')}
          </p>
          <div className="actions">
            <Badge value={erp.state} />
            {isPrimary && (
              <Badge value="PRIMARY" tone="success">
                <Star size={12} aria-hidden="true" /> Principal
              </Badge>
            )}
            {status && (
              <Badge value={status.reachable ? 'AVAILABLE' : 'UNAVAILABLE'} />
            )}
            {status && status.coherent === true && (
              <Badge value="COHERENT" tone="success">Coerente com o Hub</Badge>
            )}
            {status && status.needsReconciliation && (
              <Badge value="NEEDS_RECONCILE" tone="warning">Reconciliação necessária</Badge>
            )}
          </div>
        </div>
        <div className="actions">
          <Button variant="secondary" onClick={openCatalog}>
            <PackagePlus size={16} aria-hidden="true" />Gerenciar catálogo ERP
          </Button>
          {erp.state === 'ACTIVE' && (
            <Button variant="secondary" onClick={openImport}>
              <Download size={16} aria-hidden="true" />Importar catálogo
            </Button>
          )}
          {erp.state === 'ACTIVE' && status?.coherent !== true && (
            <Button
              variant="secondary"
              disabled={status ? !status.quiescent : false}
              onClick={() => mutate({
                title: `Reconciliar Mock ERP · ${erp.name}`,
                description: 'Restaura estoque físico e recibos confirmados do Hub no Mock ERP usando fence durável. Exige quiescência (sem reservas ativas ou despachos pendentes). Reimportar catálogo nunca substitui a reconciliação.',
                submitLabel: 'Executar reconciliação',
                run: token => api.post(`/api/v1/erp-destinations/${erp.id}/reconcile`, {}, token),
                done: refresh,
              })}
            >
              <RefreshCcw size={16} aria-hidden="true" />Reconciliar ERP
            </Button>
          )}
          <Button
            variant="secondary"
            disabled={erp.state === 'ACTIVE'}
            onClick={() => mutate({
              title: `Selecionar ERP · ${erp.name}`,
              description: 'O servidor verificará os trabalhos pendentes antes da troca. Execuções existentes conservam seu destino, payload e orçamento de tentativas.',
              run: token => api.post('/api/v1/erp-destinations/select', { destinationId: erp.id }, token),
              done: refresh,
            })}
          >
            {erp.state === 'ACTIVE' ? 'Destino selecionado' : 'Selecionar destino'}
          </Button>
        </div>
      </div>

      {status && (
        <div className="stack-tight">
          <p className="oh-hint">
            Simulador em memória · Início da instância: {status.instanceStartedAt ? dateTime(status.instanceStartedAt) : 'indisponível'} · Catálogo ERP: {number(status.catalogCount)} item(ns) · Armazém: {number(status.warehouseSkuCount)} SKU(s) · Recibos: {number(status.receiptsCount)}
          </p>
          {status.needsReconciliation && (
            <Alert title="Divergência detectada entre Hub e Mock ERP (ex.: após reinício em memória)" tone="warning">
              {status.missingErpReceiptsCount > 0 ? `${status.missingErpReceiptsCount} recibo(s) ausente(s) no ERP; ` : ''}
              {status.mismatchedSkusCount > 0 ? `${status.mismatchedSkusCount} SKU(s) com saldo divergente; ` : ''}
              {status.unexpectedWarehouseSkusCount > 0 ? `${status.unexpectedWarehouseSkusCount} SKU(s) extras no armazém ERP. ` : ''}
              Use <strong>Reconciliar ERP</strong> para restaurar recibos e saldos a partir do Hub — reimportar catálogo nunca atua como reposição nem restaura recibos.
            </Alert>
          )}
        </div>
      )}
    </div>
  );
}

function Shop({
  shop,
  isPrimary,
  refresh,
  mutate,
  inspect,
  openImport,
}: {
  shop: Connection;
  isPrimary: boolean;
  refresh: () => void;
  mutate: (m: Mutation) => void;
  inspect: (id: string) => void;
  openImport: () => void;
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
          {shop.state === 'ACTIVE' && shop.platform === 'MERCADO_LIVRE' && shop.status === 'CONNECTED' && (
            <Button variant="secondary" onClick={openImport}>
              <Download size={16} aria-hidden="true" />Importar catálogo
            </Button>
          )}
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
