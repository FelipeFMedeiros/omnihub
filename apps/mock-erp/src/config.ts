export function parseMockWarehouse(raw: string | undefined): ReadonlyMap<string, number> | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(raw) as unknown; }
  catch { throw new Error('MOCK_ERP_WAREHOUSE_JSON invalido.'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('MOCK_ERP_WAREHOUSE_JSON exige objeto JSON de SKU para saldo inteiro.');
  }
  const warehouse = new Map<string, number>();
  for (const [sku, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!sku.trim() || sku !== sku.trim() || sku.length > 100 || typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 2147483647) {
      throw new Error('MOCK_ERP_WAREHOUSE_JSON contem SKU ou saldo invalido.');
    }
    warehouse.set(sku, value);
  }
  return warehouse;
}

export function mockConfig(env: NodeJS.ProcessEnv = process.env) {
  const port = Number(env.MOCK_ERP_PORT ?? 3002), host = env.MOCK_ERP_HOST ?? '127.0.0.1';
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !['127.0.0.1', '0.0.0.0'].includes(host)) throw new Error('Mock ERP listener invalido.');
  const hubWebhookUrl = env.HUB_ERP_WEBHOOK_URL ?? 'http://127.0.0.1:3000/api/webhooks/erp-stock';
  const callback = new URL(hubWebhookUrl);
  const loopback = ['localhost', '127.0.0.1'].includes(callback.hostname);
  const approved = /^[a-z][a-z0-9-]*$/.test(callback.hostname) && (env.HUB_ERP_ALLOWED_ORIGINS ?? '').split(',').map(s => s.trim()).includes(callback.origin);
  if (callback.protocol !== 'http:' || callback.username || callback.password || callback.search || callback.hash || !/^\/api\/webhooks\/erp-stock(?:\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?$/i.test(callback.pathname) || (!loopback && !approved)) throw new Error('Callback ERP exige Hub local ou servico explicitamente permitido.');
  const warehouse = parseMockWarehouse(env.MOCK_ERP_WAREHOUSE_JSON);
  return { port, host, hubWebhookUrl, ...(warehouse ? { warehouse } : {}) };
}
