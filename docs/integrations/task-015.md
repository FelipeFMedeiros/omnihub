# TASK-015 — Docker e origem única

Atualização operacional de17/11: a troca explícita/reversível entre Local e
HttpsDev e a revisão visual estão no [guia TASK016/017](task-016-017.md).
A imagem TASK015 aprovada continua preservada; a configuração atual seleciona
imagem própria TASK016/017 e origem HTTPS de desenvolvimento, aprovadas pelo QA.
As observações de túnel recusado abaixo documentam o perfil loopback da TASK015.

TASK-015 implementada na develop e aprovada pelo QA independente Antigravity
(Gemini 4 Hydrogen, Medium): 13 critérios aprovados, 297 testes Bun e quatro
testes Chrome, além de tipagem, build, migrations e ensaios reais Docker.
TASK-006 continua em revisão visual, com OAuth público pendente.
A base TASK-006 foi preservada no commit `c9f23b53d5dab058410261df20ae9483776367b7`,
filho de `5a17d8d18fd04e633e34e8e56075e07d00976dd3`. O snapshot QA foi conferido
antes da cópia (218 hashes, 42 caminhos alterados/novos), sem mudar sua worktree.
O commit normalizou CRLF para LF; o inventário registra cada arquivo.

## Executar sem Bun/Node no host

Na raiz, Docker Desktop/Compose e PowerShell são suficientes. Na primeira vez:

```powershell
powershell -NoProfile -File docker/setup.ps1
docker compose --env-file docker/.env.docker -f docker/compose.integrated.yml up -d --build --wait
```

Abra **http://localhost:3000/register** para uma conta comum vazia. Não há seed
no boot. O setup não lê `.env`, grant legado, chaves TASK-014 ou banco existente.
Ele recusa substituir sua configuração privada caso ela já exista. Para outra
instalação, escolha `-ConfigPath`, `-PrivateDirectory`, `-AppPort` e um projeto
Compose diferente com `-p`; mantenha o mesmo conjunto em todos os comandos.

O build usa Bun **1.4.0**, lockfile único congelado e Vite otimizado. A imagem
executa como `bun` (UID1000), com dependências de produção dos workspaces;
não instala nem compila ao iniciar. O migrador usa Drizzle ORM, SQL e metadados
versionados; não depende de drizzle-kit no runtime. Banco saudável e migrations
concluídas precedem o Hub. O Mock ERP é outro serviço HTTP. Somente3000 é
publicada, em127.0.0.1; banco e ERP não têm porta de host por padrão.

## Demonstração sintética opt-in

```powershell
docker compose --env-file docker/.env.docker -f docker/compose.integrated.yml run --rm fixture
docker compose --env-file docker/.env.docker -f docker/compose.integrated.yml restart app
```

A conta está em `output/task-015/private/synthetic-account.json`, arquivo local
ignorado. Abra-o localmente para obter email/senha; não copie para Git, cofre,
chat ou capturas. A fixture cria loja LOCAL_FIXTURE, três produtos e mapping
sintéticos, além de destino ERP exclusivo. Repetir preserva IDs e saldos, sem
nova autorização, pedido ou atualização de estoque em marketplace oficial.
O restart carrega o registro de destinos montado somente para leitura no app.
O provisionador escreve apenas conta e destinos, em montagens explícitas.

## Operação e persistência

```powershell
docker compose --env-file docker/.env.docker -f docker/compose.integrated.yml ps -a
docker compose --env-file docker/.env.docker -f docker/compose.integrated.yml logs --tail 100 app mock-erp migrate
docker compose --env-file docker/.env.docker -f docker/compose.integrated.yml up -d --build --wait
docker compose --env-file docker/.env.docker -f docker/compose.integrated.yml down
```

Parar/recriar mantém o volume `omnihub-task015_data` e os segredos externos.
Nunca use `down -v` para esta operação. Guarde separadamente backup do banco
e `output/task-015/private/connection-keys.json`; perder a chave impede abrir
credenciais cifradas. O setup nunca regenera chaves para uma instalação existente.
O app valida o keyring montado read-only, inclusive na demo sem app oficial.
Migrador e Mock ERP recebem apenas seus respectivos arquivos de ambiente;
nenhum deles monta o keyring. O Mock ERP continua um simulador em memória:
seu warehouse/recibos de demonstração reiniciam com o processo, conforme contrato
anterior. Saldos canônicos, reservas, fila e orçamento ERP persistem no PostgreSQL.
Uma falha após3 tentativas mantém reserva e exige conciliação, sem reset no boot.

Falha de migration impede iniciar o app. Para investigar, examine o exit do
migrador e corrija a configuração/SQL; depois repita `up`. Health mede somente
conexão SQL, sem atestar saúde de marketplace. ERP perdido depois do startup é
tratado pelo retry persistente; banco perdido faz `/health` retornar503.

## Mercado Livre oficial no Docker

A instalação inicial permite simulações locais. A chave de criptografia é
montada/validada, mas OAuth oficial só é habilitado quando a aplicação e
`CONNECTION_KEYS_FILE` também estão configurados. `MELI_NOT_CONFIGURED` é uma
recusa local do Hub antes de chamar o Mercado Livre; não significa secret
recusado pelo provedor. Alterar apenas o `.env` da raiz não muda o container.

Com a origem HTTPS já selecionada por `docker:origin`, preencha no `.env` local
somente os valores da aplicação necessários: `MELI_APP_ID`, `MELI_CLIENT_SECRET`
e `MELI_REDIRECT_URI`. O callback deve ser exatamente a origem selecionada mais
`/api/oauth/meli/callback`, igual ao cadastro salvo no DevCenter. Em seguida:

```powershell
# Validar sem escrever arquivos/recriar o app
powershell -NoProfile -File docker/configure-meli.ps1 -Check
# Aplicar e recriar somente app; não precisa rebuild para credenciais
bun run docker:meli
# Outra fonte privada já existente
bun run docker:meli -EnvFile C:/caminho/privado/mercado-livre.env
```

O helper é exclusivo de desenvolvimento. Ele copia apenas essas três variáveis
para `runtime.env` no diretório apontado por `docker/.env.docker`, define
`CONNECTIONS_ENABLED=true` e `CONNECTION_KEYS_FILE=/run/secrets/connection-keys`.
Usa o keyring Docker existente, preserva bytes do arquivo, salva backup privado
do runtime e não importa `MELI_REFRESH_TOKEN`, grants, chaves ou dados do banco
legado. Os valores não aparecem na saída nem são argumentos de linha de comando.
São aceitos valores literais de uma linha, com aspas opcionais; não há expansão
de expressões/env. `-ConfigPath` seleciona outra configuração Docker existente.

Depois de trocar o túnel, selecione a nova origem, altere `MELI_REDIRECT_URI` na
fonte privada e salve redirect/notificações no DevCenter; execute `docker:meli`
novamente. Não rode setup/seed/fixture para esta operação nem regenere o keyring.
O configurador não altera o painel externo. `docker:up` reutiliza a configuração
já aplicada, sem reimportar automaticamente o `.env`.

Configurar o servidor não conecta uma loja. Inicie OAuth em Conexões, autorize
com o vendedor de teste e confirme o retorno na mesma sessão do Hub. Um início
`200` comprova preparo da tentativa, não a validade do secret/grant ou a identidade
oficial: essas verificações acontecem após a autorização no provedor.

O callback aceita também o salto HTTP do terminador TLS quando o host coincide
com o redirect e a origem HTTPS canônica configurados. Cabeçalhos forwarded
não escolhem o host permitido. State, PKCE, validade, uso único, sessão iniciadora
e confirmação explícita continuam exigidos; o grant usa o redirect HTTPS exato.

Teste do configurador com dados sintéticos: `powershell -NoProfile -File
docker/tests/meli-config.test.ps1` (não toca o Docker real nem o banco).

## HTTP e configuração pública

`/`, `/login`, `/register`, `/overview`, `/inventory`, `/inspector`, `/connections`
e uma barra final opcional servem o shell somente em GET/HEAD. Query strings
de SKU/processingId seguem para o React. Não há aliases adicionais. Rotas API,
`/health` e `/docs` têm precedência. Outros caminhos/métodos retornam404, sem
HTML em lugar de JS/JSON. `index.html` não é uma rota pública direta.

O servidor captura somente bytes compilados autorizados no startup, verifica
contenção de symlinks, rejeita paths privados/dotfiles/maps/fontes TS e usa MIME
explícito. Shell: `private, no-store`; assets Vite com hash: immutable por1ano;
outros arquivos permitidos: no-cache. O bootstrap de tema precede CSS. Áreas
privadas continuam CSR; sem SSR, SSG, SEO, sitemap ou dados privados no HTML.

O cliente usa `/api/...` na origem aberta. `VITE_HUB_API_URL` é override explícito
para desenvolvimento; vazio usa origem atual. Vite5173 encaminha `/api` para
localhost3000 com HMR. A imagem sempre constrói com API relativa. A sitekey
`VITE_TURNSTILE_SITE_KEY` é pública e entra no build; trocar sitekey requer rebuild.
Trocar origem pública não requer rebuild do transporte. Segredos entram apenas
no runtime; `.dockerignore` usa uma allowlist de fontes/manifests necessários.

## HTTPS, túnel e segurança

A demo otimizada usa `NODE_ENV=development`, origem loopback e dummy oficial
Turnstile; **siteverify continua no endpoint oficial real**. O build otimizado
não muda as regras de produção. A configuração local recusa autenticação pelo
domínio do túnel (403), mesmo que o shell abra; isso evita anunciar acesso HTTPS
funcional sem configuração coerente.

Para HTTPS, configure no arquivo privado `runtime.env` `PUBLIC_HUB_URL`,
`PUBLIC_DASHBOARD_URL` e `CORS_ORIGINS` com a mesma origem HTTPS. Para produção,
use `NODE_ENV=production`, secret real Turnstile e sitekey real no `.env.docker`,
com domínio cadastrado no provedor. Rebuild para a sitekey e recrie o app.
JWT issuer usa PUBLIC_HUB_URL; cookie fica HttpOnly/SameSite=Lax/Secure. Origin,
CSRF e desafio novo continuam exigidos. `TRUSTED_PROXY_IPS` aceita somente IPs
exatos de peers efetivamente conhecidos; padrão vazio ignora headers de proxy.
Não confie em toda a bridge Docker nem em XFF recebido de peer desconhecido.

O túnel informado `https://exports-laden-load-dodge.trycloudflare.com` aponta
para3000; atualizar DevCenter não comprova OAuth. Novo OAuth público permanece
gate TASK-006. Não foram importados grants nem credenciais oficiais. Habilitar
OAuth exige configuração privada completa da TASK-014 e `CONNECTION_KEYS_FILE`
apontando ao mesmo `/run/secrets/connection-keys`, sem regenerar/importar chaves.

`ERP_ALLOWED_ORIGINS=http://mock-erp:3002` e
`HUB_ERP_ALLOWED_ORIGINS=http://app:3000` autorizam somente origens HTTP exatas
de serviços com nome simples. Sem essas opções, somente loopback é aceito.
URLs do browser não configuram destinos: a UI seleciona IDs vinculados ao
workspace. Callbacks incluem destinationId e HMAC do corpo bruto. Redirects,
userinfo, query e paths arbitrários continuam recusados; HTTP permanece fora
das transações. Migration0009 amplia apenas o formato SQL do endpoint para
nomes internos; a autorização efetiva continua no registro privado do operador.

## Alternativa de desenvolvimento e verificação

O Compose legado `docker/docker-compose.yml` segue banco-only com `.env` da raiz:
`bun run docker:db:up`, depois `db:migrate`, `dev:api`, `dev:mock`, `dev:web`.
Não reutilize o volume/DSN legado na demo integrada. Não execute duas APIs3000.
Tooling explícito do banco Docker integrado usa `-f docker/compose.tools.yml`
além do Compose integrado (porta loopback55435, configurável); remova o override
ao voltar ao padrão. Testes destrutivos exigem banco separado com test/verify.

Checks: `bun run typecheck`, `bun test`, `bun run build:web`; smoke real da imagem:
`bun --no-env-file apps/hub-api/scripts/docker-verify.ts --synthetic-demo`.
Depois de repetir fixture/restart/recreate, acrescente `--persistence` ao smoke.
Testes de navegador: a partir da raiz,
`bun --no-env-file apps/web-dashboard/node_modules/@playwright/test/cli.js test --config apps/web-dashboard/playwright.integrated.config.ts`.
O smoke cria contas/pedidos exclusivamente sintéticos e consome estoque da demo.
Não é benchmark, ensaio de carga ou prova de desempenho/overselling.

Evidências reais e limites desta execução ficam em `output/task-015/dev/`,
com handoff, manifesto completo, diff e comandos/exit/duração. O cofre recebe
somente o recorte público sanitizado, sem credenciais, cookies ou payloads PII.
