import { createDatabase } from '@omnihub/database';
import { HubError } from '../src/errors';
import {
  applyBusinessProvisioning,
  DEFAULT_TASK018_SCENARIO,
  planBusinessProvisioning,
} from '../src/services/business-provisioning.service';

const args = process.argv.slice(2);
function flag(name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) throw new HubError(422, 'PROVISION_INVALID_ARGUMENT', `Valor obrigatório para ${name}.`);
  return value;
}
function required(name: string): string {
  const value = flag(name);
  if (!value) throw new HubError(422, 'PROVISION_MISSING_ARGUMENT', `Argumento explícito obrigatório: ${name}.`);
  return value;
}
function intFlag(name: string, fallback: number): number {
  const raw = flag(name);
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed)) throw new HubError(422, 'PROVISION_INVALID_ARGUMENT', `${name} deve ser inteiro.`);
  return parsed;
}

const isApply = args.includes('--apply');
const isDryRun = args.includes('--dry-run');
if (isApply && isDryRun) {
  console.error(JSON.stringify({ error: { code: 'PROVISION_CONFLICTING_MODES', message: 'Use --dry-run ou --apply, nunca ambos.' } }));
  process.exit(1);
}

const origin = flag('--erp-origin') ?? DEFAULT_TASK018_SCENARIO.erp.endpointOrigin;
const envAllowed = process.env.ERP_ALLOWED_ORIGINS ?? '';
const allowedErpOrigins = flag('--allowed-erp-origins') ?? [envAllowed, origin].filter(Boolean).join(',');

const { db, client } = createDatabase(process.env.DATABASE_URL, 2);
try {
  const input = {
    workspaceId: required('--workspace'),
    verifiedOwnerId: required('--owner'),
    connectionId: required('--connection'),
    expectedSellerId: required('--expected-seller'),
    erpDestinationId: required('--erp-destination'),
    erpConfigKey: flag('--erp-config-key') ?? DEFAULT_TASK018_SCENARIO.erp.configKey,
    erpEndpointOrigin: origin,
    allowedErpOrigins,
    product: {
      sku: flag('--sku') ?? DEFAULT_TASK018_SCENARIO.product.sku,
      title: flag('--title') ?? DEFAULT_TASK018_SCENARIO.product.title,
      basePriceCents: intFlag('--price-cents', DEFAULT_TASK018_SCENARIO.product.basePriceCents),
      initialStock: intFlag('--initial-stock', DEFAULT_TASK018_SCENARIO.product.initialStock),
      safetyStock: intFlag('--safety-stock', DEFAULT_TASK018_SCENARIO.product.safetyStock),
    },
    allowLocalFixtureForTesting: args.includes('--allow-local-connection'),
  };

  const summary = isApply
    ? await applyBusinessProvisioning(db, input)
    : await planBusinessProvisioning(db, input);
  console.log(JSON.stringify(summary));
} catch (error) {
  const code = error instanceof HubError ? error.code : 'PROVISION_FAILED';
  const message = error instanceof HubError ? error.message : 'Falha na validação ou aplicação do provisionamento.';
  console.error(JSON.stringify({ error: { code, message } }));
  process.exitCode = 1;
} finally {
  await client.end();
}
