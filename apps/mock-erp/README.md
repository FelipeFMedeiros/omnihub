# Mock ERP

Simulador Elysia para cadastrar catálogo de teste, acompanhar saldo físico e confirmar pedidos com recibo idempotente. Implementa o contrato de destino do Hub e simula latência e falhas conforme a configuração. O recibo representa o faturamento da PoC, sem emissão fiscal.

Em **Conexões → Preparar Mock ERP de teste**, o Hub cria uma instância em memória isolada para o negócio. **Reconciliar ERP** carrega o armazém a partir do saldo do Hub e restaura recibos confirmados após um reinício, quando o negócio não tem processamento pendente. Dados de catálogo exclusivos da instância precisam ser cadastrados de novo.

Também há um servidor avulso em `http://127.0.0.1:3002`, iniciado por `bun run dev:mock` com os tokens gerados por `bun run setup:local`. No Compose integrado, seu contêiner fica na rede interna. O painel usa as APIs do Hub para consultar e gerir o destino gerenciado. [Execução local](../../docs/execucao-local.md)

```powershell
bun test apps/mock-erp/tests
```
