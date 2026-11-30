# Painel web

Aplicação React 19 com Vite, Tailwind CSS, Lucide e componentes do [design system](../../packages/ui/README.md).

| Página | Uso |
| --- | --- |
| `/overview` | Acompanhar volumes, estágios do pipeline e disponibilidade. |
| `/inventory` | Cadastrar e importar catálogo, gerir estoque, vincular anúncios e acompanhar sincronizações. |
| `/inspector` | Inspecionar a entrada mascarada, a IR, o payload do ERP e os estados de processamento. |
| `/connections` | Administrar lojas, iniciar OAuth, preparar e reconciliar o Mock ERP e rodar a simulação local. |

O Docker integrado serve a aplicação em `http://localhost:3000`. Com `bun run dev:web` a interface abre em `http://localhost:5173` e usa o proxy do Vite para acessar o Hub. O cliente usa caminhos relativos por padrão. `VITE_HUB_API_URL` e `VITE_TURNSTILE_SITE_KEY` são configurações públicas de build. Mantenha tokens, segredos e dados privados no servidor. [Guia de execução](../../docs/execucao-local.md)

O JWT fica no cookie HttpOnly. O cliente mantém o token CSRF em memória e persiste a preferência de tema no navegador. Durante atualizações de uma mesma consulta, a interface preserva os dados da última coleta e sinaliza erros de atualização. O Inspetor diferencia o estado da reserva do estado de entrega ao ERP.

```powershell
bun run build:web
bun run test:web
```

A suíte Playwright depende da configuração e dos dados do cenário de teste. Consulte o [arquivo de configuração](playwright.config.ts) e os [cenários](tests) antes de executá-la.
