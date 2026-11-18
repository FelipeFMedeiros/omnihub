import { createMockErp } from './app';
import { mockConfig } from './config';
const { port, host, hubWebhookUrl, warehouse } = mockConfig();
createMockErp({ adminToken: process.env.MOCK_ERP_ADMIN_TOKEN ?? '', webhookSecret: process.env.ERP_WEBHOOK_SECRET ?? '', hubWebhookUrl,
  ...(warehouse ? { warehouse } : {}),
  chaos: { minMs: Number(process.env.MOCK_ERP_LATENCY_MS ?? 250), maxMs: Number(process.env.MOCK_ERP_MAX_LATENCY_MS ?? 600), failureRate: Number(process.env.MOCK_ERP_FAILURE_RATE ?? 0.05) },
}).listen({ hostname: host, port });
console.log(`Mock ERP local em http://${host}:${port}`);
