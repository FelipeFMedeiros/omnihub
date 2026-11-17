export function mockConfig(env: NodeJS.ProcessEnv = process.env) {
  const port = Number(env.MOCK_ERP_PORT ?? 3002), host = env.MOCK_ERP_HOST ?? '127.0.0.1';
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !['127.0.0.1', '0.0.0.0'].includes(host)) throw new Error('Mock ERP listener invalido.');
  const hubWebhookUrl = env.HUB_ERP_WEBHOOK_URL ?? 'http://127.0.0.1:3000/api/webhooks/erp-stock';
  const callback = new URL(hubWebhookUrl);
  const loopback = ['localhost', '127.0.0.1'].includes(callback.hostname);
  const approved = /^[a-z][a-z0-9-]*$/.test(callback.hostname) && (env.HUB_ERP_ALLOWED_ORIGINS ?? '').split(',').map(s => s.trim()).includes(callback.origin);
  if (callback.protocol !== 'http:' || callback.username || callback.password || callback.search || callback.hash || !/^\/api\/webhooks\/erp-stock(?:\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?$/i.test(callback.pathname) || (!loopback && !approved)) throw new Error('Callback ERP exige Hub local ou servico explicitamente permitido.');
  return { port, host, hubWebhookUrl };
}
