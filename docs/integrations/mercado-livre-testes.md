# Mercado Livre — roteiro de validação da PoC

## Estado observado em 17/11/2026

O autor concluiu OAuth pelo navegador do Orca. Leitura SQL somente de metadados
corroborou conexão `OFFICIAL_TEST_USER`, `ACTIVE`/`CONNECTED`, credencial cifrada
persistida, identidade correspondente ao vendedor de teste esperado e uma
tentativa `CONFIRMED`. A última medição foi `AVAILABLE` às 20:34:48 de Brasília,
com206ms. O agente não abriu tokens, renovou grants ou repetiu o callback.

Há uma tentativa anterior `FAILED` e duas sessões iniciadoras diferentes. Não
há código de erro persistido que permita atribuir a causa exata da primeira
falha. Uma sessão Mercado Livre diferente por navegador é uma hipótese, não
uma conclusão. A conta do Hub e a conta do marketplace são logins independentes.

Após confirmar, o vínculo pertence ao negócio e aparece nos demais logins do
mesmo proprietário. A tentativa OAuth, por sua vez, pertence à sessão que a
iniciou. Por isso, “Sem tentativa nesta sessão” após novo login não significa
que a loja perdeu o vínculo. Não reconectar só para remover esse texto. O texto
atual merece ajuste quando a loja já está vinculada; feedback registrado na
TASK006, sem alteração de produção nesta consulta.

O negócio observado ainda não tem produtos canônicos, mapeamentos, destino ERP
ativo ou processamentos. Conectar uma loja não importa catálogo/estoque nem
provisiona um ERP. O fluxo completo de pedidos ainda não foi validado oficialmente.

## O que significa testar no Mercado Livre

A [documentação oficial de testes](https://developers.mercadolivre.com.br/pt_br/realizacao-de-testes)
descreve usuários de teste na API oficial, sem sandbox separado. Operações devem
ocorrer entre contas de teste. Usar vendedor e comprador distintos e identificar
o anúncio como teste, seguindo o título recomendado no guia. Para o checkout,
seguir os cartões/dados de teste indicados nessa documentação.

Os dados locais de vendedor/comprador existentes ficam em
`output/meli/test-users.json`, ignorado. Consultar localmente, sem copiar senhas
para Git, cofre, capturas ou chat. Usar perfis distintos para vendedor/comprador
ajuda a não autorizar o usuário Mercado Livre errado no navegador.

A [publicação de produtos](https://developers.mercadolivre.com.br/pt_br/publicacao-de-produtos)
tem requisitos de categoria e modelo. Antes de automatizar criação/sincronização
de anúncios, conferir o modelo aplicável ao vendedor, incluindo User Products.
Não reutilizar cegamente JSON antigo de outra categoria, país ou modelo.

## Ensaio mínimo, na ordem

1. **Preparar o negócio no Hub.** Provisionar um Mock ERP dedicado ao negócio,
   seu registro privado permitido e um produto canônico com saldo conhecido.
   A demo Docker já existente pertence a outro negócio e seu ERP/estoque não
   deve ser reaproveitado como se fosse desta conta. O contrato permite destinos
   exclusivos; não basta criar uma linha de destino sem binding do operador.
2. **Preparar o anúncio.** Publicar um único item pelo vendedor de teste no
   Mercado Livre e anotar seu identificador `MLB...` e eventual variação.
   Publicação pelo painel do vendedor evita copiar o token custodiado pelo Hub.
   Uma ferramenta futura via API deve usar a custódia por conexão, sem duplicar
   refresh token em scripts/clientes independentes.
3. **Criar o vínculo.** Em Estoque, abrir o produto canônico e usar “Vincular
   anúncio”, selecionando a loja oficial correta e o ID real do anúncio/variação.
   Não usar o ID sintético `MLB1234567890` da demo na conexão oficial. Conferir
   o suporte ao modelo de estoque do anúncio antes de habilitar sincronização.
4. **Realizar uma compra de teste.** Com o comprador de teste, comprar uma
   unidade do anúncio do vendedor de teste, seguindo o checkout oficial de teste.
   Fazer isso apenas depois de preparar produto, vínculo e ERP do negócio.
5. **Observar o mesmo pedido.** Conferir a notificação oficial recebida,
   `processingId`, pedido normalizado e três snapshots no Inspetor; confirmar
   reserva, despacho ERP e movimentos de estoque. Verificar também o saldo
   publicado no anúncio quando a sincronização estiver habilitada/suportada.

Uma compra ainda pode revelar limitações de payload, permissões, modelo do
anúncio ou dados pessoais de teste. Registrar o erro retornado e resolver o
contrato observado; não trocar silenciosamente para fixture local e apresentar
o resultado como pedido oficial.

## Resultado de estoque esperado

Exemplo com estoque físico5, reservado0, segurança0 e compra de uma unidade:

| Marco | Físico | Reservado | Disponível |
| --- | ---: | ---: | ---: |
| Antes | 5 | 0 | 5 |
| Reserva confirmada no Hub | 5 | 1 | 4 |
| Confirmação de faturamento ERP | 4 | 0 | 4 |

O ledger registra `SALE` na reserva e `FULFILLMENT` na confirmação; faturamento
não gera outra baixa de disponível. Um retry/reenvio não deve criar outro pedido
ou nova reserva. Se o ERP esgotar tentativas, a reserva permanece até conciliação.
O ensaio inicial deve controlar o perfil de falhas do ERP; caos/concorrência e
overselling pertencem a ensaios locais repetíveis, não a compras em massa no ML.

## Limites da interface e próximo trabalho

Hoje o Hub lista produtos, saldo e histórico e permite criar mapeamentos. Não
existe formulário/API de cadastro de produto nem importação de catálogo oficial.
O objetivo imediato da PoC pode ser atendido por provisionador/importação
controlada por negócio, com dados rastreáveis, antes de construir CRUD amplo
de catálogo ou publicação multicanal.

O preparo recomendado é: catálogo inicial + Mock ERP dedicado + roteiro repetível
do primeiro pedido oficial. A conexão sozinha já pode ser verificada em Conexões;
o botão de simulação pertence exclusivamente a lojas `LOCAL_FIXTURE` preparadas.
Comandos executáveis do provisionador idempotente, operação/reconciliação do Mock
ERP dedicado e publicação/inspeção custodiada do anúncio de teste estão em
[guia operacional da TASK-018](task-018.md).

Para o TCC, guardar revisão da fonte, ambiente, modo, datas, identificadores
sanitizados, notificação, IR, saída ERP, ledger e resultado/limites. Distinguir
OAuth/identidade confirmados, ciclo oficial de pedido e simulação local. Não
guardar callback com `code/state`, tokens, senhas ou PII dos snapshots originais.

Fontes oficiais consultadas via MCP Mercado Livre em17/11/2026: Realização de
testes (atualizada30/12/2025) e Publicar produtos (atualizada09/01/2026). As
regras do anúncio/categoria/modelo devem ser conferidas novamente na execução.
