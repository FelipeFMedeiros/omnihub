# TASK-006 · dashboard conectado

Implementação local sobre develop `5a17d8d18fd04e633e34e8e56075e07d00976dd3`.
Entrega de desenvolvimento em worktree, sem commit/merge/push. A TASK-006
permanece in-progress até QA independente e revisão manual do autor.

O novo workspace `apps/web-dashboard` consome os contratos TASK-005/013/014,
com cookies HttpOnly, credentials:include, Origin/CSRF e Turnstile declarativo.
Não há bearer de operador, token externo, senha persistida ou bypass no runtime
frontend. A configuração VITE contém somente origem da API e sitekey pública.
Biblioteca, marca, fontes e tokens são compartilhados; bootstrap do tema é
injetado no head antes dos estilos. A preferência de tema é a única persistência
em localStorage.

Rotas públicas: `/login`, `/register`. Rotas autenticadas: `/overview`,
`/inventory`, `/inspector`, `/connections`. Queries restauram offset, SKU,
processingId e etapa. Nenhuma mutação é retomada após reload/erro.
Os intervalos e estados estão no [README da aplicação](../../apps/web-dashboard/README.md).

## Extensões mínimas de contrato

[OpenAPI completo](task-006.openapi.json), gerado dos handlers reais. Sem alteração
de schema/migration ou semântica de reserva/despacho.

`GET /api/v1/dashboard/processings/:id` acrescenta:

- `reservationState`: NONE sem pedido ligado, ACTIVE enquanto reservado,
  RELEASED para cancelado, CONSUMED após faturamento/expedição/entrega. É estado
  **atual do pedido ligado**, assim como dispatchState e attempts; os snapshots
  continuam históricos e não são alterados pelo estado atual.
- `transformations`: descritores publicados por `@omnihub/marketplace-adapters`,
  com id/label/description e JSON pointers `paths.raw/canonical/erp` sobre as
  projeções públicas. Sem snapshot canônico persistido, lista vazia. Descritores
  de CPF/CEP/UF apontam para regiões mascaradas; nenhum valor pessoal é exposto.
  Ausência de snapshot ERP não recebe pointers ERP. O browser apenas destaca
  linhas do JSON recebido, sem resolver SKU, normalizar PII ou emitir payload.

CORS expõe `Retry-After`, permitindo que o cliente cross-origin obedeça o limite.
A autorização e as flags dos cookies não mudaram. Testes regressivos cobrem
exposição do header, estados da reserva e preservação de snapshot histórico.

`Pagination` da biblioteca aceita `navigationLabel` para distinguir as várias
listas da tela de estoque por tecnologia assistiva. História e teste dedicados
foram adicionados; o padrão anterior permanece disponível.

## Conexões e OAuth

UI aceita várias lojas Mercado Livre e modo LOCAL_FIXTURE/OFFICIAL_TEST_USER;
mostra estado, medição, horário/latência ou ausência, e ERP permitido por ID.
Amazon/Shopee e ARIMA permanecem indisponíveis. Criação não importa produtos,
saldos ou vínculos. Disable preserva histórico e reservas, explicando que um
despacho já iniciado pode concluir. Uma conexão local desabilitada exige nova
loja local; o backend não publica endpoint de reativação local.

OAuth start/reconnect ocorre somente após clique, confirmação e desafio novo.
A UI valida a origem oficial da URL de autorização antes de navegar. Callback
HTTPS permanece no endpoint TASK-014, guarda pendência privada sem cookie e
retorna 303 para `/connections`. UI consulta a tentativa da sessão e confirma
somente PENDING, com botão e desafio novos. Outra sessão recebe null; expiração,
falha e resultado confirmado têm estados próprios. Código/token de callback não
é lido nem renderizado no frontend. Redirect cadastrado, SameSite e Secure não
foram alterados para contornar hosts.

Ambiente local usa CONNECTIONS_ENABLED sem chave/app oficial: chamadas oficiais
retornam MELI_NOT_CONFIGURED, com recuperação explícita. O fluxo OAuth de backend
é verificado com transporte injetado na baseline TASK-014 e a UI com um harness
HTTP de apresentação identificado nos testes. **Novo OAuth público HTTPS →
localhost não foi executado pelo desenvolvimento local**; depende de janela
coordenada com usuário e configuração privada, sem reutilizar o grant principal.

## Evidências e reprodução

`output/task-006/HANDOFF-current.md` lista revisão, snapshot completo/manifesto,
diff, verificações reais, configuração pública, serviços/handles, dados e limites.
O log datado no cofre e sua pasta dev preservam somente fonte/evidências públicas.
Os testes UI usam serviços reais para conta, estoque/ledger, simulação e falha
ERP com reserva ativa. Casos de rede/401/403 e apresentação OAuth são harnesses
explicitamente separados. Modo dummy ainda chama siteverify oficial; não
comprova eficácia antibot em produção. Capturas usam dados sintéticos mascarados.

Não houve k6/benchmark, Amazon/Shopee executáveis, ARIMA, pedido/anúncio/PUT
oficiais ou avaliação de usabilidade. Revisão manual do autor e QA independente
não são inferidos a partir dos testes do desenvolvedor.
