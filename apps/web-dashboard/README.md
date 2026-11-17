# Omnihub · dashboard conectado

TASK016/017: [modos Local/HttpsDev, reversão e contratos de interface](../../docs/integrations/task-016-017.md).

React 19, Vite 7, Tailwind 4, Lucide e `@omnihub/ui`. Execute os comandos na raiz
do monorepo; o lockfile é único. Configuração pública em `.env.example` desta
aplicação: `VITE_HUB_API_URL` e `VITE_TURNSTILE_SITE_KEY`.

```powershell
bun install
bun run dev:api
# Outro terminal:
bun run dev:mock
# Outro terminal:
bun run dev:web
```

No modo [Docker integrado](../../docs/integrations/task-015.md), interface e API
usam http://localhost:3000, sem Vite/preview. O cliente usa caminhos relativos
por padrão; no desenvolvimento5173 o proxy Vite encaminha `/api` ao Hub.
`VITE_HUB_API_URL` continua disponível como override público explícito.

Se o túnel mudar, use `bun run docker:origin -PublicOrigin https://SEU-DOMINIO`,
sem barra final. Esse atalho altera as origens no runtime privado do Docker;
o `.env` da raiz pertence ao desenvolvimento Bun e não configura esse container.

## Rolagem, detalhes e carregamento

O shell ocupa o viewport; cabeçalho e sidebar permanecem visíveis e o conteúdo
principal tem rolagem própria. A sidebar também pode rolar se seu conteúdo não
couber. Ao navegar entre áreas, foco e rolagem do conteúdo voltam ao início.

Os detalhes das métricas usam o Popover do design system, com Escape, retorno
de foco e links acessíveis; abrir um detalhe não aumenta o cartão ou a página.
Skeletons aparecem no primeiro carregamento ou em uma troca efetiva de filtro.
Durante polling/refresh, os dados ficam montados e a indicação de atualização
não ocupa espaço novo no layout. O botão mantém um único ícone durante loading.

`useQuery` aceita uma chave de retenção opcional. No overview ela inclui negócio
e período: Atualizar pode mover a janela temporal conservando os últimos dados
enquanto consulta, mas mudar o período/negócio não exibe dados do escopo anterior.
O horário mostrado continua sendo o da coleta dos valores visíveis. Falhas
mantêm esses valores com aviso; não são apresentadas como uma coleta nova.

Interface com HMR: http://localhost:5173. Hub: http://localhost:3000. Mock ERP:
http://127.0.0.1:3002. Preserve localhost em UI/API para cookies do mesmo site.
`/overview`, `/inventory`, `/inspector` e `/connections` aceitam navegação direta;
o Hub integrado serve o shell privado nessas rotas e em `/`, `/login`, `/register`,
somente GET/HEAD, com 404 real para os outros caminhos. O retorno OAuth usa
`/connections` sem parâmetros privados.

JWT fica somente no cookie HttpOnly. O cliente mantém CSRF e metadados da conta
em memória. `localStorage` guarda exclusivamente o tema. Turnstile é carregado
declarativamente no HTML, validado pelo backend e renovado a cada mutação; POST
nunca é repetido automaticamente. Login/cadastro usam actions próprias e o
restante usa `domain_mutation` com cdata da sessão. Logout segue seu contrato
CSRF sem desafio adicional.

Leituras são canceladas ao desmontar, trocar consulta ou perder a sessão.
Overview e conectividade consultam a cada 30 s; execuções e lojas a cada 15 s;
trace e tentativa OAuth a cada 5 s. Polling pausa em aba oculta/offline, não
desafia e não repete POST. Estoque, ledger e mapeamentos usam atualização manual.
Overview conserva a janela exibida durante polling; Atualizar move seu fim até
agora. Erro de atualização preserva os dados com aviso. Resposta com mais de
90 s sem atualização é identificada como possivelmente desatualizada; medição
antiga de conectividade tem aviso próprio. `429` respeita Retry-After antes de
qualquer nova chamada; não infere disponibilidade por `/health`.

Paginação usa limit/offset sem total. Mapeamentos têm paginação própria. Não há
busca global. `availableStock` vem do servidor; `availableAfter` do ledger não
desconta segurança. Snapshots Raw/IR/ERP são históricos e mascarados, da mesma
execução. Metadados de transformação vêm do adaptador, sem parser no browser.
Reserva e entrega são estados separados; ERP esgotado não libera reserva.

Amazon/Shopee e ARIMA são explicitamente indisponíveis. A simulação usa apenas
LOCAL_FIXTURE/Mercado Livre e fixture do servidor, nunca o webhook M2M.

```powershell
bun run typecheck
bun test
bun run build:web
bun run test:web
```

Playwright requer os três serviços e o setup local dedicado abaixo. Cenários de
falha de rede/403/401 e apresentação OAuth usam interceptação HTTP explícita
somente no harness de testes. Login/cadastro/desafios, dados, reserva, estoque,
ledger, simulação e rejeições reais usam os serviços conectados. A suíte de
domínio cobre callback HTTPS sem cookie, confirmação pela mesma sessão, replay
e isolamento com transporte externo injetado; isso não substitui OAuth público.

## Ambiente exclusivo da TASK-006

Somente na worktree desta tarefa, com PostgreSQL existente em 127.0.0.1:55432:

```powershell
bun run task006:setup
bun --env-file=.env apps/hub-api/scripts/prepare-task006-scenario.ts --task006-local-scenario
bun --env-file=.env apps/hub-api/scripts/verify-task006.ts
```

Setup cria/reutiliza exclusivamente `omnihub_task006_dev` e
`omnihub_task006_test_db`, aplica migrations existentes e provisiona uma conta
sintética, três SKUs, loja local, vínculo e ERP dedicado. Não altera saldos
existentes ao repetir. Cria `.env` somente se ausente; lê apenas a configuração
de conexão do PostgreSQL local para derivar os novos destinos. Nunca carrega
grant ou chave Mercado Livre. Cadastro normal continua vazio.

Credencial sintética: `output/task-006/private/synthetic-account.json`, ignorada
pelo Git. Nunca copiar esse arquivo, `.env` ou `private/` para evidências públicas.
O preparador mantém uma execução ERP EXHAUSTED com reserva ACTIVE, retornando
um URL sanitizado em `output/task-006/local-scenario.json`. A sequência ERP usa
503/503/503 reais; depois permanece determinística sem falha aleatória no
laboratório. Não usar esses scripts em bancos ou contas compartilhadas.

Guia de contratos e limites: [TASK-006](../../docs/integrations/task-006.md).
