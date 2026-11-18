# TASK-018 — Catálogo inicial, Mock ERP dedicado e preparo do primeiro ciclo oficial Mercado Livre

Guia operacional executável para o provisionamento controlado do negócio alvo, operação segura do Mock ERP exclusivo e execução coordenada dos cinco passos do primeiro pedido oficial com contas de teste (`test_user`) do Mercado Livre.

> **Importante:** Todos os exemplos abaixo utilizam **placeholders** (`UUID_WORKSPACE`, `UUID_PROPRIETARIO`, `UUID_CONEXAO_OFICIAL`, `ID_VENDEDOR_TESTE`). Nunca copie tokens, senhas, `runtime.env`, `connection-keys.json` ou dados pessoais para Git, cofre ou relatórios públicos.

---

## 1. Arquitetura entregue e fronteiras preservadas

1. **Provisionador explícito e idempotente (`docker:provision-business`)**:
   - Exige `--workspace`, `--owner`, `--connection` e `--expected-seller` explícitos.
   - Confere `workspaces.kind = 'ACCOUNT'`, titularidade exata do proprietário, conexão `MERCADO_LIVRE` `OFFICIAL_TEST_USER` `ACTIVE`/`CONNECTED`, identidade externa do vendedor de teste e presença de custódia criptografada `READY` em `connection_credentials` **sem abrir envelopes nem rotacionar tokens**.
   - Modo padrão é **`DRY_RUN`** (somente leitura/validação, zero escrita em banco ou arquivos). A mutação ocorre exclusivamente com `-Apply`.
   - Cria exatamente um produto canônico inicial:
     - `sku`: `SKU-MELI-TESTE-01`
     - `title`: `Item de Teste Omnihub - Não Ofertar`
     - `basePriceCents`: `1000` (`R$ 10,00`, inteiro em centavos)
     - Saldos iniciais: `currentStock = 5`, `reservedStock = 0`, `safetyStock = 0` (`availableStock = 5`)
     - Auditoria inicial na mesma transação SQL: registro `MANUAL_ADJUST` (`delta = +5`, `availableAfter = 5`) em `inventory_ledger`.
   - **Reexecução sem reset:** repetir `-Apply` (antes ou depois de vendas/reposições) preserva UUIDs, `currentStock`, `reservedStock`, `inventory_ledger`, segredos privados e não reinicia o container `mock-erp-meli` caso já esteja saudável.
2. **Mock ERP exclusivo por negócio (`docker/compose.meli-erp.yml` → `mock-erp-meli`)**:
   - Instância isolada na rede interna do Compose (`http://mock-erp-meli:3002`), **sem porta publicada no host ou no túnel**.
   - `configKey` exclusivo (`MELI-DEDICATED-MOCK`), `MOCK_ERP_ADMIN_TOKEN` e `ERP_WEBHOOK_SECRET` gerados via CSPRNG (256 bits) em `mock-meli.env`, callback escopado `/api/webhooks/erp-stock/<erpDestinationId>`, `MOCK_ERP_WAREHOUSE_JSON={"SKU-MELI-TESTE-01":5}` e perfil inicial controlado sem caos (`minMs = 0`, `maxMs = 0`, `failureRate = 0`).
   - Bloqueio estrutural contra compartilhamento de `TASK015-MOCK` ou `http://mock-erp:3002`: a demonstração sintética existente permanece intacta em `mock-erp`.
   - Inclusão em `erp-targets.json` e `ERP_ALLOWED_ORIGINS` (`runtime.env`) preserva integralmente entradas existentes de outros negócios e grava backup privado automático em `access-backups/` antes de qualquer escrita atômica.
3. **Proteção contra vínculo sintético e separação entre vínculo de entrada e sincronização de saída**:
   - `POST /api/v1/dashboard/mappings` rejeita `MLB1234567890` e prefixos `sandbox-*` com `422 SYNTHETIC_ITEM_FORBIDDEN` quando a conexão selecionada é `OFFICIAL_TEST_USER`, mantendo compatibilidade total em conexões `LOCAL_FIXTURE`.
   - `spoke_mappings.sync_enabled` controla **somente a publicação de saldo de saída** (`CompilerPipeline.syncStockNow`): vínculos `MLB...` válidos com `syncEnabled = 'N'` continuam resolvendo pedidos de entrada para o `sku` canônico (bloqueando IDs sintéticos em conexões oficiais), sem executar `updateStock` no Mercado Livre. Quando `syncEnabled = 'N'` é usado (ex.: `unsupported_multi_origin`), o ciclo interno de reserva canônica e faturamento no ERP (`5/0/5 → 5/1/4 → 4/0/4`) ocorre integralmente, mas **não há baixa automática de estoque no anúncio externo** (limitação explícita desta PoC para estoques multi-origem/Full).
4. **Custódia única OAuth e suporte a User Products**:
   - O utilitário `docker:meli-listing` executa dentro do container `app`, compartilhando o mesmo `ConnectionCredentialStore` (lease SQL persistente de 2 minutos + `/run/secrets/connection-keys`). Nenhum token é copiado para fora do Hub.
   - `MeliClient.updateStock` mantém `PUT /items/:id[/variations/:varId]` para o modelo clássico e suporta automaticamente `GET /user-products/:id/stock` + `PUT /user-products/:id/stock/type/selling_address` com cabeçalho otimista `x-version` quando a conta/anúncio utiliza estoque distribuído em `selling_address`.
5. **Reconciliação ERP com fence durável, epoch monotônico e digest canônico determinístico (`0010`/`0011`)**:
   - `hashLegacyErpOrder` serializa `LegacyErpOrderPayload` em ordem canônica determinística de chaves (preservando a ordem exata dos itens de `itens_pedido`), garantindo SHA-256 idêntico entre o objeto validado pelo Elysia no Mock ERP e o payload lido de `jsonb` no PostgreSQL.
   - `executeFencedErpReconciliation` bloqueia reconciliação (`409 ERP_WORK_IN_PROGRESS`) se houver reservas ativas (`reserved_stock > 0`), `canonical_orders` em `PENDING`/`PAID`, `pipeline_jobs` em `QUEUED`/`PROCESSING` ou `erp_dispatches` pendentes/esgotados/não finalizados no negócio, grava um lease curto com `reconcile_lease_token`, `reconcile_lease_until` e `reconcile_epoch` monotônico em `erp_destinations` em transação SQL curta sem HTTP externo, envia o fencing (`token`, `epoch`, `expiresAt`) no `POST /api/v1/erp/reconcile` fora do SQL enquanto bloqueia novas reservas/webhooks/despachos desse negócio, e libera o lease em `finally` pelo token exclusivo. Se o lease expirar antes da aplicação ou um snapshot de epoch inferior chegar atrasado, tanto o Mock ERP (`409 ERP_RECONCILIATION_LEASE_EXPIRED` / `409 ERP_RECONCILIATION_STALE`) quanto o Hub recusam sem mutar estado e sem limpar o lease de outro reconciliador. No Mock ERP, pedidos/ajustes em voo (inclusive durante `sleep`), callbacks não entregues ou recibos/ajustes omitidos do snapshot também são recusados com `409` sem mutar memória.

---

## 2. Comandos de provisionamento (Fase Operacional pós-QA)

### 2.1 Backup dinâmico das imagens efetivamente em uso, migração SQL e atualização seletiva de `app` (sem `down -v`)

No ambiente ativo, `app` e o `mock-erp` legado da demonstração podem executar imagens distintas (por exemplo, `:task006-meli-config` em `app` e `:task016017` em `mock-erp`), diferentes do fallback `:task015`. Sempre capture os `imageId` (`sha256:...`) reais dos containers ativos antes do `build`:

```powershell
# 1. Inspecionar imagens realmente em execução nos containers (somente leitura) e gravar backup protegido por serviço
bun run docker:backup-images -- -BackupLabel pre-task018
bun run docker:backup-images -- -BackupLabel pre-task018 -Apply

# 2. Definir tag dedicada da imagem TASK-018 em docker/.env.docker (ou via $env:OMNIHUB_IMAGE) para não sobrescrever tags anteriores, e compilar app
# (Garanta OMNIHUB_IMAGE=omnihub-integrated:task018 em docker/.env.docker para manter compose.integrated.yml e compose.meli-erp.yml alinhados)
docker compose --env-file docker/.env.docker -f docker/compose.integrated.yml build app

# 3. Aplicar migration 0010 (colunas anuláveis de lease de reconciliação em erp_destinations) sem reiniciar db nem mock-erp
docker compose --env-file docker/.env.docker -f docker/compose.integrated.yml run --rm --no-deps migrate

# 4. Recriar apenas app (mantém db, volume PostgreSQL, keyring e o container mock-erp legado da demo intactos)
docker compose --env-file docker/.env.docker -f docker/compose.integrated.yml up -d --no-deps --force-recreate --wait app
```

### 2.2 Dry-run obrigatório (plano verificável sem mutação)

```powershell
bun run docker:provision-business -- `
  -WorkspaceId UUID_WORKSPACE `
  -OwnerUserId UUID_PROPRIETARIO `
  -ConnectionId UUID_CONEXAO_OFICIAL `
  -ExpectedSellerId ID_VENDEDOR_TESTE `
  -ReportPath output/task-018/ops/provision-dry-run.json
```

Confirme no JSON retornado:
- `mode: "DRY_RUN"`
- `databasePlan.credentialCustodyVerified: true`
- `databasePlan.productAction: "CREATE"` e `erpAction: "CREATE"`
- `files.keyringPreserved: true` e `preservedOtherTargetsCount` igual ao total atual de outros destinos (ex.: `1` quando a demo sintética está presente).

### 2.3 Aplicar provisionamento e verificar idempotência

```powershell
bun run docker:provision-business -- `
  -WorkspaceId UUID_WORKSPACE `
  -OwnerUserId UUID_PROPRIETARIO `
  -ConnectionId UUID_CONEXAO_OFICIAL `
  -ExpectedSellerId ID_VENDEDOR_TESTE `
  -Apply `
  -ReportPath output/task-018/ops/provision-applied.json
```

Confirme `coherence.coherent: true`, `hubPhysicalStock: 5` e `erpWarehouseStock: 5`.

---

## 3. Como operar e inspecionar o Mock ERP dedicado (seguro, sem segredos no browser)

O Mock ERP não publica porta externa e exige `Bearer <MOCK_ERP_ADMIN_TOKEN>` em todas as rotas operacionais. O helper `docker:erp` executa dentro do container `app` lendo `ERP_TARGETS_FILE` em memória — **sem passar tokens na linha de comando e sem expor PII**:

```powershell
# 1. Consultar saldo físico no armazém do Mock ERP dedicado vs catálogo canônico do Hub
bun run docker:erp -- -WorkspaceId UUID_WORKSPACE -Action inventory

# 2. Listar pedidos faturados, protocolos FAT-... (sem CPF/CEP) e ajustes registrados no ERP
bun run docker:erp -- -WorkspaceId UUID_WORKSPACE -Action orders

# 3. Adicionar/repor estoque físico no ERP dedicado (dispara webhook reverso HMAC -> ERP_SYNC no Hub)
bun run docker:erp -- -WorkspaceId UUID_WORKSPACE -Action adjust -Sku SKU-MELI-TESTE-01 -Delta 2

# 4. Conferir coerência entre PostgreSQL do Hub e memória do Mock ERP dedicado
bun run docker:erp -- -WorkspaceId UUID_WORKSPACE -Action reconcile-check
```

### Limite do estado em memória e reconciliação pós-reinício

O `mock-erp-meli` armazena `warehouse`, `receipts` e `adjustments` **em memória de processo**.
- Se o container `mock-erp-meli` for reiniciado isoladamente após vendas ou reposições, sua memória volta ao estado inicial de `MOCK_ERP_WAREHOUSE_JSON` (`5` unidades e `0` recibos), enquanto o PostgreSQL do Hub conserva o saldo real (ex.: `4`) e os despachos `CONFIRMED`.
- **Nunca use `adjust` nem reexecute seed para corrigir reinício de memória**, pois `adjust` representa entrada física nova e somaria unidades ao Hub via `ERP_SYNC`.
- Para reconciliar explicitamente a memória do simulador ao estado durável confirmado no PostgreSQL do Hub (restaurando saldo físico, recibos `FAT-...` e histórico `ERP_SYNC` sem disparar webhook reverso, exigindo quiescência estrita do negócio sem reservas/jobs/despachos em aberto):

```powershell
bun run docker:erp -- -WorkspaceId UUID_WORKSPACE -Action reconcile-check
bun run docker:erp -- -WorkspaceId UUID_WORKSPACE -Action reconcile -ConfirmReconcile
```

- Se houver qualquer reserva ativa (`reserved_stock > 0`), pedido `PENDING`/`PAID`, job `QUEUED`/`PROCESSING`, despacho pendente/esgotado ou faturamento/callback em voo no Mock ERP, `reconcile` falha fechado com **`409 ERP_WORK_IN_PROGRESS`** (ou **`409 ERP_RECONCILIATION_CONFLICT`** se a memória contiver recibo/ajuste divergente), preservando integralmente SQL, reservas, orçamento de 3 tentativas e estado do simulador, sem bloquear outros negócios.

### Proposta avaliada: console visual mínimo de operação/teste do Mock ERP (evolução futura)

Para facilitar a inspeção visual do Mock ERP sem ampliar agora a TASK-018 para CRUD genérico de catálogo/ERPs, recomenda-se para tarefa futura:
- **Abordagem recomendada (Painel BFF escopado no próprio Hub, origem única `:3000`)**: exibir na página `Conexões` (ou aba de diagnóstico em `Estoque`), apenas quando o destino ativo do negócio possuir `contract === "MOCK_ERP_V1"`, um cartão de leitura/ação do simulador consumindo endpoints autenticados do `hub-api` (`GET /api/v1/erp-simulator/state` e `POST /api/v1/erp-simulator/restock` / `reconcile`, protegidos por sessão `HttpOnly`, `Origin`, `X-CSRF-Token` e `Turnstile`). O backend media a chamada ao container interno usando `ErpTargetBinding`.
- **Por que não abrir UI própria na porta do Mock ERP**: publicar portas por negócio quebraria a origem única da TASK-015/016, exigiria expor ou autenticar `MOCK_ERP_ADMIN_TOKEN` no navegador e contornaria o isolamento por sessão/workspace do Hub.

---

## 4. Contratos oficiais Mercado Livre e roteiro dos Passos 2 a 5

### Síntese das regras oficiais verificadas (API Mercado Livre MLB)

- **Ambiente de testes**: não há sandbox separado; testes ocorrem na API oficial (`api.mercadolibre.com`) exclusivamente entre contas `test_user` distintas (vendedor $\neq$ comprador), sem cartões/contas/dinheiro reais.
- **Título de segurança**: identificar explicitamente como item de teste (`Item de Teste - Por Favor, Não Ofertar`).
- **Modelo Clássico vs User Products (`user_product_seller`)**:
  - Contas com tag `user_product_seller` exigem `family_name` em vez de `title` em `POST /items`, podendo associar `user_product_id` (`MLBU...`) ao anúncio/variação.
  - Contas clássicas utilizam `title` em `POST /items` e `PUT /items/:id` com `{"available_quantity": N}`.
  - Em estoque distribuído (`selling_address`), a atualização de saldo exige `GET /user-products/:id/stock` (capturando header `x-version`) seguido de `PUT /user-products/:id/stock/type/selling_address` com `x-version` e `{"quantity": N}`. Estoques multi-nó (`seller_warehouse` / `meli_facility` Full) exigem sincronização desabilitada (`syncEnabled = 'N'`) nesta PoC.
- **Integridade da IR**: `order.total_amount` deve corresponder à soma de `unit_price * quantity` em `BRL`, e os recursos `/orders/:id`, `/shipments/:id` (`x-format-new: true`) e `/orders/billing-info/MLB/:id` devem fornecer nome, e-mail, CPF/CNPJ e endereço de entrega. Dados omitidos pela API oficial resultam em rejeição auditável (`ADAPTER_ENRICHMENT_REQUIRED`), nunca em invenção de PII.

### Passo 2 — Inspecionar capacidades do vendedor, conferir anúncios existentes, validar `/items/validate` e publicar 1 anúncio de teste

**Opção A — Via custódia oficial do Hub (sem copiar tokens):**

```powershell
# 2.1 Inspecionar modelo da conta vendedora (clássico vs user_product_seller)
bun run docker:meli-listing -- `
  -Action inspect-seller `
  -WorkspaceId UUID_WORKSPACE `
  -OwnerUserId UUID_PROPRIETARIO `
  -ConnectionId UUID_CONEXAO_OFICIAL `
  -ExpectedSellerId ID_VENDEDOR_TESTE

# 2.2 Listar anúncios existentes do vendedor de teste antes de publicar ou repetir (valida ownership e busca por SKU/título de teste)
bun run docker:meli-listing -- `
  -Action list-items `
  -Sku SKU-MELI-TESTE-01 `
  -WorkspaceId UUID_WORKSPACE `
  -OwnerUserId UUID_PROPRIETARIO `
  -ConnectionId UUID_CONEXAO_OFICIAL `
  -ExpectedSellerId ID_VENDEDOR_TESTE

# 2.3 Inspecionar categoria e atributos obrigatórios/condicionais (MLB9198 suporta carrier/custom; MLB3530 suporta custom)
bun run docker:meli-listing -- `
  -Action inspect-category `
  -CategoryId MLB9198 `
  -WorkspaceId UUID_WORKSPACE `
  -OwnerUserId UUID_PROPRIETARIO `
  -ConnectionId UUID_CONEXAO_OFICIAL `
  -ExpectedSellerId ID_VENDEDOR_TESTE

# 2.4 Validar localmente + executar validação oficial POST /items/validate (sem criar anúncio e sem retry de POST)
# -UseAppTestPicture utiliza o asset público HTTPS próprio do Hub (/assets/omnihub-logo-CX7a0rgN.png, 1254x1254 px PNG RGB)
bun run docker:meli-listing -- `
  -Action validate-publish `
  -CategoryId MLB9198 `
  -AttributesFile output/task-018/private/official-cycle/test-item-attributes.json `
  -UseAppTestPicture `
  -WorkspaceId UUID_WORKSPACE `
  -OwnerUserId UUID_PROPRIETARIO `
  -ConnectionId UUID_CONEXAO_OFICIAL `
  -ExpectedSellerId ID_VENDEDOR_TESTE

# 2.5 Publicar exatamente 1 anúncio de teste (R$ 10,00, 5 unidades, family_name no modelo User Products, bloqueando duplicata se já existir item)
bun run docker:meli-listing -- `
  -Action publish `
  -CategoryId MLB9198 `
  -AttributesFile output/task-018/private/official-cycle/test-item-attributes.json `
  -UseAppTestPicture `
  -ConfirmPublish `
  -WorkspaceId UUID_WORKSPACE `
  -OwnerUserId UUID_PROPRIETARIO `
  -ConnectionId UUID_CONEXAO_OFICIAL `
  -ExpectedSellerId ID_VENDEDOR_TESTE

# 2.6 Inspecionar estado detalhado do anúncio criado (status, subStatus, tags, shippingMode, logisticType, stateDiagnosis e prontidão de receiver_address para a IR)
bun run docker:meli-listing -- `
  -Action inspect-item `
  -ItemId MLB_REAL_CRIADO `
  -WorkspaceId UUID_WORKSPACE `
  -OwnerUserId UUID_PROPRIETARIO `
  -ConnectionId UUID_CONEXAO_OFICIAL `
  -ExpectedSellerId ID_VENDEDOR_TESTE

# 2.7 Ativar/retomar anúncio de teste caso esteja em paused voluntário (idempotente se já active; PUT único sem retry cego; bloqueia under_review/moderação/sem saldo)
bun run docker:meli-listing -- `
  -Action activate `
  -ItemId MLB_REAL_CRIADO `
  -ConfirmActivate `
  -WorkspaceId UUID_WORKSPACE `
  -OwnerUserId UUID_PROPRIETARIO `
  -ConnectionId UUID_CONEXAO_OFICIAL `
  -ExpectedSellerId ID_VENDEDOR_TESTE
```

*(Diferença entre `dry-run-publish` e `validate-publish`: `dry-run-publish` realiza apenas checagem estática local e de metadados de categoria, onde `missingRequiredAttributes = []` **não** garante aceite de `POST /items`; já `validate-publish` executa `POST /items/validate` oficial no Mercado Livre preservando `httpStatus` e `diagnostics.causes` sanitizados sem vazar tokens/PII. Conforme a documentação oficial do Mercado Livre, respostas `HTTP 400` `validation_error` cujas `causes` sejam não-vazias e **exclusivamente** `type: "warning"` — como `shipping.lost_me1_by_user` `4053` e `shipping.me2_adoption_mandatory` `4029` — são classificadas como `VALID_WITH_WARNINGS` (`warningsOnly = true`, `canProceedToPublish = true`, preservando `httpStatus: 400` sem nunca declarar `204`), permitindo avançar para `POST /items` sem necessidade de `-SkipValidate`; qualquer `type: "error"`, `type: "unknown"`, `causes: []` ou `401`/`403`/`5xx`/timeout permanece bloqueante. Em `publish`, se `list-items` detectar anúncio compatível já existente na conta do vendedor, a operação aborta com `409 EXISTING_MELI_ITEM_FOUND` antes do `POST /items`.)*

*(Nota sobre `shipping.mode = "me2"` enviado vs `"not_specified"` recebido e `receiver_address` na IR: metadados de categoria com `shipping_options: ["carrier", "custom"]` indicam suporte da categoria, não habilitação automática na conta do vendedor. Caso a conta vendedora possua `status.mercadoenvios = "not_accepted"` e `shipping_preferences.modes = ["custom", "not_specified"]`, a API converte `shipping.mode` para `"not_specified"` com `shipping.tags = ["adoption_required"]`. Pedidos gerados sob `not_specified` — combinar entrega com o vendedor — podem não possuir `shipping.id` nem `receiver_address` em `/orders/:id`, hipótese em que o parser da IR falha fechado com `ADAPTER_ENRICHMENT_REQUIRED` sem jamás inventar PII. Habilitar Mercado Envios `me2` na conta de teste exige ação humana logada com o vendedor no painel do Mercado Livre.)*

**Opção B — Publicação manual no painel do vendedor de teste (identificada como manual):**
1. Autenticar no Mercado Livre com o **vendedor de teste** (perfil de navegador separado do comprador).
2. Criar 1 anúncio novo com título `Item de Teste - Por Favor, Não Ofertar`, preço `R$ 10,00`, quantidade `5`.
3. Confirmar contrato e modelo de estoque do `MLB...` criado antes do vínculo:

```powershell
bun run docker:meli-listing -- `
  -Action inspect-item `
  -ItemId MLB_REAL_CRIADO `
  -WorkspaceId UUID_WORKSPACE `
  -OwnerUserId UUID_PROPRIETARIO `
  -ConnectionId UUID_CONEXAO_OFICIAL `
  -ExpectedSellerId ID_VENDEDOR_TESTE
```

### Passo 3 — Criar vínculo real no Hub (`MLB...` → `SKU-MELI-TESTE-01`)

Você pode criar o vínculo pelo navegador (validando sessão `HttpOnly`, `Origin`, `X-CSRF-Token` e `Turnstile`) ou via comando custodiado `bind-item` (que inspeciona o anúncio na API oficial sob `ConnectionCredentialStore`, recusa anúncio de outro vendedor com `403 ADAPTER_RESOURCE_MISMATCH` e seleciona `syncEnabled` compatível com o `stockModel`):

```powershell
bun run docker:meli-listing -- `
  -Action bind-item `
  -ItemId MLB_REAL_CRIADO `
  -Sku SKU-MELI-TESTE-01 `
  -WorkspaceId UUID_WORKSPACE `
  -OwnerUserId UUID_PROPRIETARIO `
  -ConnectionId UUID_CONEXAO_OFICIAL `
  -ExpectedSellerId ID_VENDEDOR_TESTE
```

1. Pelo painel do Hub (origem HTTPS canônica ativa), abrir **Estoque** $\rightarrow$ `SKU-MELI-TESTE-01` $\rightarrow$ **Vincular anúncio**.
2. Selecionar a loja oficial `MERCADO_LIVRE` (`OFFICIAL_TEST_USER`), informar o `MLB...` real obtido no Passo 2 e `variation_id` se o item possuir variação.
3. Manter `Sincronização de saldo = Habilitada` (`syncEnabled = 'Y'`) quando `stockModel` for `classic_item` ou `user_product_selling_address`. Caso o anúncio utilize `unsupported_multi_origin` (`seller_warehouse` / `meli_facility` Full), selecione `Desabilitada` (`syncEnabled = 'N'`): o pedido de entrada continuará sendo resolvido para `SKU-MELI-TESTE-01`, reservado e faturado no Mock ERP dedicado, porém **sem atualização automática de saldo de saída no Mercado Livre**.

### Passo 4 — Comprar 1 unidade com o comprador de teste

1. Em sessão/perfil de navegador **isolado** do vendedor, autenticar com o **comprador de teste** (`test_user`).
2. Abrir o anúncio de teste e concluir a compra de **1 unidade** com dados/cartão de teste oficiais da documentação do Mercado Livre / Mercado Pago.
3. Caso o provedor apresente login challenge, OTP ou CAPTCHA, solicitar intervenção humana pontual no navegador, sem contornar controles antibot.

### Passo 5 — Observar pipeline, saldos, recibo ERP e evidências

| Marco | Físico | Reservado | Segurança | Disponível | Ledger / ERP |
| --- | ---: | ---: | ---: | ---: | --- |
| Provisionado | 5 | 0 | 0 | 5 | `MANUAL_ADJUST` (`+5`, `availableAfter = 5`), ERP `5` |
| Reserva no Hub | 5 | 1 | 0 | 4 | `SALE` (`-1`, `availableAfter = 4`) |
| Confirmação ERP | 4 | 0 | 0 | 4 | `FULFILLMENT` (`0`, `availableAfter = 4`), protocolo `FAT-...`, ERP `4` |

Comandos de verificação pós-compra:

```powershell
bun run docker:erp -- -WorkspaceId UUID_WORKSPACE -Action inventory
bun run docker:erp -- -WorkspaceId UUID_WORKSPACE -Action orders
bun run docker:erp -- -WorkspaceId UUID_WORKSPACE -Action reconcile-check
```

### Diagnóstico e retomada segura de pedido oficial com erro HTTP / permissão (`MELI_HTTP_ERROR`)

Caso o pedido oficial chegue como `FAILED / REJECTED / MELI_HTTP_ERROR` (por exemplo, `GET /orders/:id` `200`, mas `GET /orders/billing-info/MLB/:id` bloqueado com `403 PA_UNAUTHORIZED_RESULT_FROM_POLICIES` pelo `PolicyAgent` quando a permissão funcional *"Faturamento de uma venda"* não está habilitada no DevCenter):

1. **Não repetir compra**, **não resetar estoque/ledger** e **não publicar saldo `5` do Hub sobre o anúncio** (a venda oficial já pode ter reduzido o saldo externo do anúncio para `4`).
2. Conferir o diagnóstico sanitizado no próprio Hub (`GET /api/v1/dashboard/processings` e `/api/v1/dashboard/processings/:id`, ou no **Inspetor do pipeline** na UI), preservando `diagnostics` (`httpStatus`, `logicalEndpoint`, `externalCode`, `blockedBy` e `causes`) sem expor tokens ou PII.
3. Após o ajuste legítimo no DevCenter (e eventual reautorização OAuth caso o provedor exija novo grant), validar o pedido em modo **somente leitura (`GET`)** sob a custódia do Hub antes de reprocessar:

```powershell
bun run docker:meli-listing -- `
  -Action inspect-order `
  -OrderId ID_PEDIDO_OFICIAL `
  -WorkspaceId UUID_WORKSPACE `
  -OwnerUserId UUID_PROPRIETARIO `
  -ConnectionId UUID_CONEXAO_OFICIAL `
  -ExpectedSellerId ID_VENDEDOR_TESTE
```

4. Confirmar `billingInfoProbe.httpStatus: 200` e conferir `irReadiness.readyForDirectCanonicalIr` (observando que pedidos `no_shipping` / `not_specified` sem `shipping.id` nem `buyer.email` falham fechado com `422 ADAPTER_ENRICHMENT_REQUIRED` enquanto a IR exigir endereço de entrega e e-mail).
5. Solicitar **uma única retomada** do **último** `processingId` falho via mecanismo existente (`POST /api/v1/dashboard/processings/<processingId>/retry` ou botão **"Solicitar nova execução"** no Inspetor do pipeline), preservando os traces históricos anteriores. Caso mais de um job falho tenha sido recebido para o mesmo `externalOrderId`, o índice único de `canonical_orders` garante idempotência (`DUPLICATE` sem dupla reserva).

---

## 5. Reversão e limpeza segura

```powershell
# 1. Pausar anúncio de teste no Mercado Livre após o ensaio
bun run docker:meli-listing -- `
  -Action pause `
  -ItemId MLB_REAL_CRIADO `
  -ConfirmPause `
  -WorkspaceId UUID_WORKSPACE `
  -OwnerUserId UUID_PROPRIETARIO `
  -ConnectionId UUID_CONEXAO_OFICIAL `
  -ExpectedSellerId ID_VENDEDOR_TESTE

# 2. (Se necessário reverter configuração e imagem de app sem recriar o mock-erp legado e sem apagar banco/volumes)
Get-ChildItem output/task-015/private/access-backups -Name
Get-ChildItem output/task-015/private/image-backups -Name
Copy-Item -LiteralPath 'output/task-015/private/access-backups/<backup-erp-targets>.json' -Destination 'output/task-015/private/erp-targets.json' -Force
Copy-Item -LiteralPath 'output/task-015/private/access-backups/<backup-runtime>.env' -Destination 'output/task-015/private/runtime.env' -Force
docker compose --env-file docker/.env.docker -f docker/compose.integrated.yml -f docker/compose.meli-erp.yml stop mock-erp-meli
# Use a tag imutável de backup registrada para 'app' em image-backups/backup-<projeto>-pre-task018.json (não recrie mock-erp legado!)
$env:OMNIHUB_IMAGE = 'omnihub-backup:omnihub-task015-app-pre-task018'
docker compose --env-file docker/.env.docker -f docker/compose.integrated.yml up -d --no-deps --force-recreate --wait app
Remove-Item Env:OMNIHUB_IMAGE
```
