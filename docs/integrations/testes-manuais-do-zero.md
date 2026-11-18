# Testes manuais a partir de uma conta nova

Referência operacional da develop em `4cf718a`, após limpeza local autorizada em 18/11/2026. Complementa [TASK-018](task-018.md). Os comandos usam PowerShell na raiz do repositório. Substitua os identificadores pelos da **nova** conta; não reutilize os UUIDs anteriores à limpeza.

Atualização em 18/11/2026: o autor validou os passos 1–4. A TASK-019 agora permite cadastrar e gerir produtos pelo painel; importação/publicação remota e lista consolidada de pedidos continuam planejadas nas TASK-020/021/022. Em **Estoque → Novo produto**, cadastre um SKU de teste, título, preço, situação e saldo inicial; confira o histórico, edite com controle de revisão e teste ajuste físico, arquivamento/restauração. Em **Conexões**, escolha a referência principal e confira a política de origem do físico. Nenhuma dessas ações publica um anúncio remoto automaticamente. O passo 3 abaixo permanece como preparação técnica específica de catálogo/ERP da TASK-018, não como requisito para cadastrar um produto manualmente. TASK-007/ARIMA foi cancelada para esta entrega.

## Estado de partida e limites

- Banco integrado `omnihub_task015` recriado, migrations reaplicadas, sem contas, produtos, pedidos, jobs ou credenciais de lojas. As migrations conservam registros técnicos de legado fechado/desabilitado; eles não são uma conta nem dados operacionais do novo usuário.
- Mock ERP base com armazém vazio e sem vínculo com um negócio. Instância ERP dedicada anterior removida; será provisionada novamente para o novo negócio.
- Segredos do servidor, configuração da aplicação Mercado Livre e keyring preservados. Cadastro e OAuth de vendedor precisam ser refeitos.
- A limpeza **não** remove o anúncio `MLB5575720259`, a compra anterior nem as contas de teste no Mercado Livre. Não execute nova publicação/compra para tentar corrigir um erro de leitura.
- O QA independente do fonte integrado registrou 328 testes Bun aprovados, tipagem, builds, guardas PowerShell e testes integrados isolados. Esses testes não foram repetidos na limpeza operacional. k6 não foi executado.
- Na compra oficial anterior houve notificação, mas a consulta de faturamento retornou `403 PA_UNAUTHORIZED_RESULT_FROM_POLICIES`. O pedido também omite e-mail/endereço de entrega exigidos pela IR. O ciclo oficial até ERP ainda não está concluído; permissão de faturamento, isoladamente, não resolve esses campos ausentes.

## 1. Cadastro, sessão e interface vazia

1. Confira os serviços com `bun run docker:status`. Se estiverem parados, execute `bun run docker:up`.
2. Abra `https://fabrics-alleged-rat-calculator.trycloudflare.com/register`. Use a origem HTTPS configurada durante toda a sessão.
3. Teste e-mail inválido, campos vazios e senha fora dos requisitos apresentados. Confira mensagens próximas dos campos e o botão bloqueado até formulário e Turnstile válidos.
4. Cadastre sua conta. Acesse Visão geral, Estoque, Conexões e Inspetor. Devem apresentar estados vazios, sem dados da conta antiga, erros de sessão ou valores de demonstração.
5. Saia e entre novamente. Atualize a página e confira a continuidade da sessão.
6. Troque os temas, reduza a largura da janela, navegue pelo teclado e role a página. Confira sidebar, foco, legibilidade, alinhamento dos filtros e ausência de saltos excessivos ao atualizar dados.

Se o túnel mudar, use `bun run docker:origin -PublicOrigin https://NOVO_HOST` e atualize no DevCenter o redirect `/api/oauth/meli/callback` e a notificação `/api/webhooks/meli`. Reabra a aplicação na nova origem.

## 2. Vínculo oficial do vendedor

1. No DevCenter, confira a permissão de leitura de **Faturamento de uma venda**, além das permissões de pedidos e publicação necessárias ao cenário. Se mudar permissões, faça novo consentimento OAuth quando necessário.
2. No Mercado Livre, entre com o **vendedor de teste** de `output/meli/test-users.json`. Não use o comprador nem a conta pessoal nessa autorização.
3. Em Conexões, adicione Mercado Livre no modo de **API oficial / usuário de teste**. Autorize o Omnihub e conclua a confirmação do retorno na mesma sessão do Hub.
4. O cartão deve ficar vinculado ao vendedor esperado. Use **Verificar conexão**. Essa verificação mede acesso/conectividade; não prova que todos os recursos de pedidos estão autorizados.
5. Conectar a loja não importa catálogo nem estoque. É esperado que Estoque continue vazio.

## 3. Identificar o novo negócio e preparar catálogo/ERP

O catálogo inicial e o ERP dedicado são preparados pelo operador nesta versão; não existe ainda um cadastro amplo de produtos nem uma interface própria do ERP.

Com apenas sua nova conta cadastrada, consulte os identificadores sem ler senhas/tokens:

```powershell
docker exec omnihub-task015-db-1 psql -U omnihub -d omnihub_task015 -c "SELECT w.id AS workspace_id, w.owner_id, c.id AS connection_id, c.name, c.external_account_id FROM workspaces w JOIN connections c ON c.workspace_id = w.id WHERE w.kind = 'ACCOUNT' AND c.platform = 'MERCADO_LIVRE' AND c.transport_mode = 'OFFICIAL_TEST_USER';"
```

Defina as variáveis com os valores correspondentes ao seu negócio:

```powershell
$workspaceId = 'UUID_WORKSPACE_NOVO'
$ownerUserId = 'UUID_PROPRIETARIO_NOVO'
$connectionId = 'UUID_CONEXAO_NOVA'
$sellerId = 'ID_VENDEDOR_DE_TESTE'
$alvoMeli = @{ WorkspaceId=$workspaceId; OwnerUserId=$ownerUserId; ConnectionId=$connectionId; ExpectedSellerId=$sellerId }

# Primeiro, somente leitura: confira o anúncio que já existe.
& ./docker/meli-listing.ps1 @alvoMeli -Action inspect-item -ItemId MLB5575720259
```

Escolha conscientemente o saldo inicial do novo ensaio. O anúncio tinha 4 unidades após a compra anterior; confira o saldo atual antes de vinculá-lo. Para reaproveitá-lo, a nova linha de base do Hub/ERP precisa ser coerente com o saldo real. Não publique o saldo padrão 5 sobre o anúncio sem avaliar essa divergência. Não recrie o anúncio automaticamente.

```powershell
# Exemplo SOMENTE se a inspeção confirmar 4 unidades disponíveis.
$saldoInicial = 4
& ./docker/provision-meli-business.ps1 @alvoMeli -InitialStock $saldoInicial
# Confira DRY_RUN e o alvo. Depois aplique exatamente o plano conferido:
& ./docker/provision-meli-business.ps1 @alvoMeli -InitialStock $saldoInicial -Apply

bun run docker:erp -- -WorkspaceId $workspaceId -Action inventory
bun run docker:erp -- -WorkspaceId $workspaceId -Action orders
bun run docker:erp -- -WorkspaceId $workspaceId -Action reconcile-check
```

Esperado: produto `SKU-MELI-TESTE-01`, saldo físico inicial coerente entre Hub/ERP, reservado zero, nenhum recibo de pedido novo. Em Estoque → Ver produto → Vincular anúncio, selecione a conexão oficial e informe o ID real. Se necessário manter o anúncio sem publicação de saldo durante a investigação, use o vínculo de entrada com sincronização de saída desativada, conforme o guia TASK-018.

## 4. Validar acesso ao pedido antes de comprar novamente

Use o ID da compra anterior, preservado na evidência privada `output/task-018/private/official-cycle/official-purchase-context.json` (não compartilhe o arquivo inteiro):

```powershell
& ./docker/meli-listing.ps1 @alvoMeli -Action inspect-order -OrderId ID_PEDIDO_ANTERIOR
```

Essa ação só consulta recursos e diagnostica prontidão; não cria um pedido canônico nem reduz estoque.

- HTTP 403 no faturamento: revisar autorização/permissão antes de prosseguir.
- Ausência de e-mail, documento ou endereço exigido: ainda há um limite do contrato/dados a resolver. Não preencher informações fictícias para forçar a IR.
- Uma nova compra oficial só é útil depois que houver um caminho de dados compatível com o contrato. Não prometer conclusão desse pedido `no_shipping` apenas habilitando faturamento.

## 5. Ciclo de venda e resultado esperado quando os dados forem compatíveis

1. Registre saldo inicial, anúncio, SKU, modo de transporte e horário.
2. Com o **comprador de teste**, compre uma unidade seguindo o procedimento oficial de pagamento de teste. Não repita o pagamento enquanto aguarda o Hub.
3. No Inspetor, acompanhe notificação, consulta ao canal, IR, reserva e entrega ao ERP. Os painéis devem mostrar Raw JSON → IR → Payload ERP, com diagnóstico explícito em caso de falha e dados pessoais protegidos na interface.
4. Em Estoque, confira a evolução abaixo. A reserva pode ser rápida demais para ser observada ao vivo; use também o histórico.
5. Consulte `docker:erp -Action orders` para conferir recibo/protocolo e `-Action inventory` para comparar o físico com o Hub.

| Etapa | Físico | Reservado | Disponível (segurança zero) |
| --- | ---: | ---: | ---: |
| Inicial | N | 0 | N |
| Reserva de uma unidade | N | 1 | N − 1 |
| Confirmação ERP | N − 1 | 0 | N − 1 |

Exemplo com início 4: final 3/0/3. Exemplo de cenário novo iniciado em 5: final 4/0/4. Deve existir um pedido, um `SALE` e um `FULFILLMENT` sem nova redução do disponível. Atualizar/reabrir a interface não deve repetir uma baixa.

Falha de consulta anterior à IR/reserva deve preservar estoque e não gerar recibo ERP. Para testar reentrega e retentativas de forma controlada, use os cenários isolados do guia TASK-018; não faça várias compras como substituto de um teste de idempotência.

## 6. Reposição e reinício do simulador

Após provisionar e conferir o cenário, uma reposição física intencional de duas unidades pode ser feita por:

```powershell
bun run docker:erp -- -WorkspaceId $workspaceId -Action adjust -Sku SKU-MELI-TESTE-01 -Delta 2
```

Esperado: ERP sobe 2, callback HMAC atualiza o Hub e o histórico registra `ERP_SYNC`. Se a sincronização de saída estiver habilitada e suportada, confira também o saldo do anúncio. Essa ação altera o estoque do ensaio; não use para reparar um reinício.

O Mock ERP guarda estado em memória. Depois de reiniciá-lo, confira `reconcile-check`; quando não houver trabalho/reservas em curso, a reconciliação explícita restaura a memória a partir do histórico confirmado do Hub:

```powershell
bun run docker:erp -- -WorkspaceId $workspaceId -Action reconcile-check
bun run docker:erp -- -WorkspaceId $workspaceId -Action reconcile -ConfirmReconcile
```

Não executar `docker:fixture` ou seeds sobre esse início vazio: criariam dados de demonstração adicionais. Registre separadamente resultados locais simulados, resultados oficiais e bloqueios externos para o TCC.
