# Adaptadores de marketplace

Interfaces e tradutores entre os canais e a representação intermediária do Omnihub. A integração implementada é o Mercado Livre, com um transporte para a API oficial com contas de teste e um transporte determinístico local. O pacote também emite pedidos da IR no formato legado aceito pelo Mock ERP.

## Mercado Livre

- O aviso `orders_v2` identifica um recurso. O cliente consulta o pedido no host oficial com OAuth e verifica vendedor e vínculos dos recursos antes da normalização.
- O parser converte dinheiro para centavos e normaliza documentos, CEP e UF. O SKU vem de um vínculo explícito entre item, variação e produto canônico. A tradução é independente de banco e rede.
- A política estrita do parser exige os dados completos. O runtime oficial de conexões habilita uma política explícita para documento ou e-mail ausentes e entrega combinada. Um 403 na consulta de faturamento pode gerar documento nulo com `ACCESS_DENIED`. E-mail ausente fica nulo com `NOT_PROVIDED`. Entrega combinada exige `no_shipping` sem recurso de envio. O contrato e o Mock ERP preservam essas condições.
- O adaptador lê catálogo, publica anúncios e aplica alterações de catálogo e saldo quando o anúncio e o canal permitem. A validação de revisão remota protege alterações concorrentes. Reconciliação e idempotência de operações pertencem ao Hub.
- O fluxo oficial pelo painel usa OAuth com state e PKCE. Seu grant pertence à instalação e à conexão do Omnihub. [Configuração do ambiente oficial](../../docs/execucao-local.md#mercado-livre-com-contas-de-teste)

## Testes

```powershell
bun test packages/marketplace-adapters/tests
```

A suíte usa transporte injetado e dados sintéticos para os contratos do canal. Consulte a [proveniência das fixtures](tests/fixtures/README.md) e os [resultados da avaliação da PoC](../../docs/arquitetura-e-validacao.md#resultados-observados).
