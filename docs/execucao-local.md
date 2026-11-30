# Guia de execução

Para iniciar com a interface e a API integradas, siga o [README principal](../README.md#executar-localmente). Execute os comandos na raiz do repositório em PowerShell.

## Instalação integrada com Docker

- A porta **3000** do host precisa estar livre. O Compose publica a aplicação em loopback. PostgreSQL e o contêiner Mock ERP usam a rede interna.
- A primeira subida precisa de acesso às imagens e às dependências. Aguarde o estado saudável. O serviço `migrate` deve terminar com código 0.
- Reexecute `bun run docker:up` após atualizar o código. O volume PostgreSQL e a configuração privada são reutilizados. O setup inicial cria `docker/.env.docker` e `output/task-015/private/`. Preserve esses arquivos localmente, incluindo o chaveiro usado para abrir conexões OAuth já autorizadas.
- O Mock ERP preparado pelo painel tem catálogo, armazém e recibos em memória por negócio. Use **Conexões → Reconciliar ERP** para carregar o armazém inicial ou recompor armazém e recibos confirmados após um reinício, quando não houver operações em curso. Itens de catálogo que existiam apenas em memória precisam ser recriados ou republicados.
- Use `http://localhost:3000` de forma consistente. A proteção de sessão usa endereços de origem exatos. O modo HTTPS de teste é configurado no runtime privado do Docker.

## Desenvolvimento com Vite e API separados

Inicie o banco, crie a configuração local e aplique as migrations. A cópia do exemplo é necessária apenas quando `.env` ainda não existe.

```powershell
bun install --frozen-lockfile
if (!(Test-Path .env)) { Copy-Item .env.example .env }
bun run setup:local
bun run docker:db:up
```

Quando o banco estiver saudável:

```powershell
bun run db:migrate
```

Em terminais separados, rode `bun run dev:api`, `bun run dev:mock` e `bun run dev:web`. Abra `http://localhost:5173`. O proxy Vite encaminha as requisições ao Hub em `http://localhost:3000`. A instância avulsa do Mock ERP usa a porta 3002. Para exercitar Conexões e o simulador por negócio com a configuração padrão, use a instalação integrada.

O seed técnico é opcional (`bun run db:seed`). O roteiro pelo painel tem a vantagem de criar dados no negócio da conta logada. Consulte o [guia do painel](../apps/web-dashboard/README.md) e a [vitrine de componentes](../packages/ui/README.md).

## Verificação automatizada

A suíte de integração exige um PostgreSQL isolado do ambiente que você usa pelo painel. Com o banco de desenvolvimento do exemplo já em execução, crie **uma vez** o banco `omnihub_test_db` e confira se `TEST_DATABASE_URL` aponta para ele.

```powershell
docker compose --env-file .env -f docker/docker-compose.yml exec -T db createdb -U omnihub omnihub_test_db
bun run typecheck
bun --env-file=.env test
bun run build:web
```

Os testes aplicam as migrations necessárias ao banco de teste. Sem `TEST_DATABASE_URL`, os testes de integração com PostgreSQL são pulados. Os testes do adaptador usam fixtures e transporte injetado. A suíte de navegador do painel também está disponível em `apps/web-dashboard/tests/`, com o ambiente e o servidor definidos na [configuração Playwright](../apps/web-dashboard/playwright.config.ts).

## Mercado Livre com contas de teste

Esse modo exige um aplicativo habilitado para testes no DevCenter, vendedor e comprador de teste e um endereço HTTPS que encaminhe ao Hub local. A integração usa a API oficial com identidades de teste. Logins, segredos e tokens ficam no ambiente privado do operador.

1. Suba o Docker e configure um túnel HTTPS para `http://localhost:3000`.
2. Cadastre no DevCenter o redirect exato `https://SEU-DOMINIO/api/oauth/meli/callback` e o URL de notificações `https://SEU-DOMINIO/api/webhooks/meli`. Configure Authorization Code, Refresh Token, PKCE e o tópico de pedidos `orders_v2`.
3. Preencha `MELI_APP_ID`, `MELI_CLIENT_SECRET` e `MELI_REDIRECT_URI` no `.env` privado na raiz. Use `.env.example` como referência. Em seguida, aplique a origem e as credenciais ao contêiner.

   ```powershell
   bun run docker:origin -PublicOrigin https://SEU-DOMINIO
   bun run docker:meli
   ```

4. Abra a origem HTTPS. Em **Conexões → Adicionar loja**, selecione **Conectar vendedor de teste**. Inicie a autorização no navegador com o vendedor de teste e confirme o retorno na mesma sessão do Hub.
5. Prepare o Mock ERP do negócio. Em **Estoque**, pré-visualize a importação dos anúncios do vendedor e revise as decisões de SKU e saldo inicial antes de confirmar. Reconcile o ERP para carregar o armazém. Com anúncio mapeado, saldo disponível e conexão ativa, faça uma compra com o comprador de teste e acompanhe-a no **Inspetor**.

Se o túnel mudar, atualize o DevCenter e `MELI_REDIRECT_URI` antes de reaplicar os dois comandos. Um `502` na rota `/health` indica que a origem pública ainda não alcança a aplicação. Um `403` na sessão pode indicar divergência entre a origem do navegador e a configurada no Hub. O modo local pode ser restaurado com `powershell -NoProfile -File docker/access-mode.ps1 -Mode Local -Recreate`. Use o túnel somente durante os ensaios com dados e contas de teste.
