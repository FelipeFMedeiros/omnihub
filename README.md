# Omnihub

O Omnihub é uma prova de conceito de integração *Hub-and-Spoke* para centralizar catálogo, estoque e processamento de pedidos. O projeto foi desenvolvido como trabalho de conclusão de curso em Ciência da Computação na UERN. A integração externa avaliada foi o Mercado Livre com contas de teste. O destino dos pedidos foi um ERP simulado.

## Executar localmente

Os comandos abaixo usam **PowerShell no Windows**, **Bun 1.4+** e **Docker com Compose v2** em execução com contêineres Linux.

```powershell
git clone https://github.com/FelipeFMedeiros/omnihub.git
cd omnihub
bun run docker:setup
bun run docker:up
```

Abra [Omnihub em localhost:3000](http://localhost:3000). A interface e a API compartilham essa porta. As migrations do PostgreSQL são aplicadas na primeira subida e a conta pode ser criada na interface. O setup é executado uma vez por ambiente e gera a configuração privada do Docker com chaves de teste do Turnstile. A autenticação local precisa ter acesso ao serviço Turnstile da Cloudflare.

| Serviço ou comando | Uso |
| --- | --- |
| [Saúde do Hub](http://localhost:3000/health) | Verificar a aplicação e a conexão com o PostgreSQL. |
| [OpenAPI](http://localhost:3000/docs) | Consultar rotas e contratos HTTP. O JSON fica em `/docs/json`. |
| `bun run docker:status` | Consultar contêineres e serviços de inicialização. |
| `bun run docker:logs` | Acompanhar logs. |
| `bun run docker:down` | Parar o ambiente e preservar o volume do banco. |

### Simular o primeiro pedido

1. Crie uma conta. Em **Conexões → Adicionar loja**, escolha **Simular uma loja**. Use **Preparar Mock ERP de teste** para associar o destino ao negócio. Se houver mais de um destino disponível, selecione o Mock ERP preparado.
2. Em **Estoque → Novo produto**, crie um produto **Ativo** com SKU `DEMO-001`, saldo físico **10**, margem de segurança **0** e preço **R$ 19,99**.
3. No detalhe desse produto, use **Vincular anúncio** para associar a loja ao item de teste `MLB1234567890`, deixando a variação vazia. Para este cenário, mantenha a sincronização do vínculo desativada.
4. Em **Conexões**, na seção do Mock ERP, use **Reconciliar ERP** para carregar o saldo inicial do Hub no armazém do simulador.
5. Na loja simulada, clique em **Simular e inspecionar**, selecione **Pago** e execute a simulação. O **Inspetor** abre o processamento e exibe a entrada, a representação canônica e o payload para o ERP.
6. Aguarde a confirmação do ERP. O pedido de duas unidades deve terminar com saldo físico **8** e reserva **0**. Compare o resultado em **Estoque** e a trilha do pedido no **Inspetor**.

O roteiro funciona com dados sintéticos e dispensa credenciais do Mercado Livre. Veja também o desenvolvimento com Vite, os testes com banco isolado e a configuração opcional de OAuth. [Guia de execução](docs/execucao-local.md)

## Arquitetura

```mermaid
flowchart LR
    ML["Mercado Livre ou simulação local"] --> A["Adaptador e validação"]
    A --> IR["Pedido canônico · IR"]
    IR --> PG["Reserva atômica · PostgreSQL"]
    PG --> D["Despacho e confirmação"]
    D --> ERP["Mock ERP"]
    D --> I["Inspetor do Hub"]
    A --> I
    IR --> I
```

O adaptador normaliza o pedido em uma representação intermediária tipada (*IR*). O Hub usa o mesmo contrato para validar os itens, deduplicar pedidos, reservar saldo e emitir o payload do ERP. O despacho ocorre após a transação de reserva. A confirmação registra o faturamento simulado e baixa físico e reservado uma única vez. O painel exibe a execução por etapas e os dados históricos com mascaramento.

| Pasta | Responsabilidade |
| --- | --- |
| [apps/hub-api](apps/hub-api) | API Elysia, autenticação, conexões, pipeline, estoque e sincronização. |
| [apps/web-dashboard](apps/web-dashboard) | Painel React com Visão geral, Estoque, Inspetor e Conexões. |
| [apps/mock-erp](apps/mock-erp) | Simulador de catálogo, armazém e recebimento de pedidos. |
| [packages/canonical-ir](packages/canonical-ir) | Tipos e validação de contratos canônicos. |
| [packages/marketplace-adapters](packages/marketplace-adapters) | Adaptação do Mercado Livre, transporte de teste local e emissão para o ERP. |
| [packages/database](packages/database) | Schema, migrations e acesso ao PostgreSQL. |
| [packages/ui](packages/ui) | Componentes, tokens de tema e catálogo no Storybook. |

## Escopo avaliado no TCC

- **Mercado Livre na API oficial com contas de teste.** Duas compras de uma unidade do mesmo anúncio foram processadas até a confirmação no Mock ERP. O saldo observado no Hub e via API do marketplace passou de 11 para 9.
- **Simulação local.** O lote de confirmação processou 49 submissões e faturou 40 pedidos distintos. A bateria incluiu duplicatas, totais inválidos, insuficiência de estoque e recuperação após falhas HTTP 503 no ERP. A reconciliação restaurou 40 recibos no simulador.
- **Catálogo.** O painel oferece cadastro canônico, importação do Mercado Livre ou Mock ERP e publicação e sincronização conforme as capacidades de cada destino. A referência de importação, a autoridade do estoque físico e o destino dos pedidos são configurações distintas.

A PoC usa um ERP em memória e faturamento simulado. Amazon, Shopee e previsão ARIMA ficam para trabalhos futuros. O desenho permite adicionar adaptadores por código, com implementação e validação próprias para cada canal. Os ensaios avaliam o recorte acadêmico em condições controladas. [Arquitetura, resultados e limites](docs/arquitetura-e-validacao.md)
