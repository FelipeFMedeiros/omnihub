# Arquitetura e validação da PoC

## Do pedido à confirmação

1. O webhook do Mercado Livre recebe uma referência de pedido. O adaptador valida aplicação, vendedor e caminho esperados e carrega os recursos em URLs construídos pelo próprio cliente autenticado.
2. O parser traduz a entrada para a IR, valida o total em centavos e identifica o SKU canônico pelo vínculo de anúncio e variação. Eventos repetidos passam pelas guardas de idempotência.
3. O PostgreSQL reserva os itens em uma transação e grava o ledger. O saldo disponível é físico menos reservado e margem de segurança, limitado a zero. Se qualquer item não puder ser reservado, a transação é revertida.
4. O Hub emite o payload do Mock ERP e despacha fora da transação SQL. A confirmação simulada gera recibo e encerra a reserva sem repetir a baixa de saldo disponível. Falhas transitórias são registradas com até três tentativas de envio por despacho.
5. O Inspetor exibe entrada, IR e payload do ERP da mesma execução, com mascaramento e trilha de status. A Visão geral agrega eventos e medições do pipeline por período.

A sessão por cookie HttpOnly delimita o negócio da interface. Mutações usam proteção de origem e CSRF, com Turnstile nas ações sensíveis. O Hub mantém conexão, vínculo, estoque e despacho no mesmo escopo de negócio.

### Dados restritos no ambiente oficial

Nos ciclos oficiais de teste, a consulta de faturamento retornou HTTP 403 e o pedido não continha e-mail ou recurso de envio. O adaptador representou o documento ausente com `ACCESS_DENIED`, o e-mail ausente com `NOT_PROVIDED` e a modalidade de entrega como combinada quando a API indicava `no_shipping`. O Mock ERP aceitou esses estados explícitos. O modo estrito continua disponível e outros erros, como falha de autenticação ou recurso de entrega inválido, continuam bloqueantes. [Contrato do adaptador](../packages/marketplace-adapters/README.md)

## Catálogo e estoque

| Conceito | Efeito |
| --- | --- |
| Referência principal de entrada | Pré-seleciona a origem para importações. |
| Autoridade do físico | Define se o ajuste contínuo do saldo físico é feito pelo Hub ou recebido do ERP. O Hub calcula a disponibilidade considerando reservas e margem. |
| Destino ERP ativo | Recebe os pedidos desse negócio para confirmação simulada. |
| Vínculo com destino | Associa o SKU canônico à identidade externa. A sincronização segue a configuração e a capacidade efetiva do destino. |

Importar catálogo permite revisar, criar ou vincular itens. Publicar e sincronizar são operações próprias, com histórico, verificação de revisão e tratamento de conflito. Se o resultado de uma criação remota for incerto, a interface oferece verificação na origem antes de uma nova escrita.

## Resultados observados

| Cenário | Resultado |
| --- | --- |
| Compras pela infraestrutura oficial do Mercado Livre com usuários de teste | Duas compras de uma unidade no SKU `OMNI-TEST-001`. Ambas terminaram em `INVOICED` e `CONFIRMED`. Saldo no Hub e via API oficial de 11 para 9 unidades. |
| Lote local de confirmação | 40 pedidos únicos de duas unidades sobre um SKU de venda. Um segundo SKU foi usado para exercitar o rollback. No SKU vendido, o físico passou de 100 para 20 e a disponibilidade final foi 15, com margem de 5 e reserva zero. |
| Idempotência e rejeições | Cinco reentregas duplicadas, dois totais inválidos e dois casos de estoque insuficiente entre as 49 submissões. O caso com mais de um SKU verificou a reversão integral da reserva. |
| Recuperação do ERP simulado | Quatro falhas HTTP 503 na primeira tentativa, recuperadas na segunda. 44 tentativas e 40 recibos para os 40 pedidos. |
| Reinício e reconciliação | Dois SKUs reconstruídos no armazém a partir do Hub e 40 recibos restaurados, sem divergência nos saldos comparados. |

A simulação local exercita o formato Mercado Livre com dados artificiais. O experimento verifica o fluxo funcional, a consistência do estoque e a recuperação nas condições observadas. O ERP é volátil e a confirmação é operacional, sem emissão de documento fiscal. A validação comercial, os testes de escala e os estudos de uso com lojistas ficam fora desse recorte. Integrações Amazon e Shopee e previsão ARIMA são trabalhos futuros.
