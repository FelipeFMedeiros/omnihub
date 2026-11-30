# Aplicações

| Aplicação | Responsabilidade | Desenvolvimento |
| --- | --- | --- |
| [Hub API](hub-api) | API Elysia, sessões, conexões e OAuth, catálogo, estoque, pipeline de pedidos e OpenAPI. | `bun run dev:api` (3000) |
| [Painel web](web-dashboard/README.md) | React e Vite para operar e inspecionar o Hub. | `bun run dev:web` (5173) |
| [Mock ERP](mock-erp/README.md) | Simulador de catálogo, armazém e confirmação de pedidos. | `bun run dev:mock` (3002) |

Os comandos são executados na raiz do monorepo. No Docker integrado, o Hub serve o painel e a API na porta 3000. [Guia de execução](../docs/execucao-local.md)
