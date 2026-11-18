import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createDatabase } from '@omnihub/database';
import { AdapterError, type MeliTestItemAttributeInput } from '@omnihub/marketplace-adapters';
import { HubError } from '../src/errors';
import { ConnectionCredentialStore } from '../src/services/connection-credentials';
import { CredentialCipher } from '../src/services/credential-cipher';
import { executeMeliListingOperatorAction, type MeliListingOperatorAction } from '../src/services/meli-listing-ops.service';

const args = process.argv.slice(2);
function flag(name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) throw new HubError(422, 'MELI_OP_INVALID_ARGUMENT', `Valor obrigatório para ${name}.`);
  return value;
}
function required(name: string): string {
  const value = flag(name);
  if (!value) throw new HubError(422, 'MELI_OP_MISSING_ARGUMENT', `Argumento explícito obrigatório: ${name}.`);
  return value;
}
function parseJsonAttributes(raw: string | undefined, flagName: string): MeliTestItemAttributeInput[] {
  if (!raw?.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) throw new Error('Expected array');
    return parsed as MeliTestItemAttributeInput[];
  } catch {
    throw new HubError(422, 'MELI_OP_INVALID_JSON', `JSON inválido em ${flagName}.`);
  }
}

const action = required('--action') as MeliListingOperatorAction;
const workspaceId = required('--workspace');
const ownerId = required('--owner');
const connectionId = required('--connection');
const expectedSellerId = required('--expected-seller');

for (const name of ['MELI_APP_ID', 'MELI_CLIENT_SECRET', 'MELI_REDIRECT_URI', 'PUBLIC_HUB_URL', 'PUBLIC_DASHBOARD_URL', 'CONNECTION_KEYS_FILE']) {
  if (!process.env[name] || /SUBSTITUIR|PLACEHOLDER/i.test(process.env[name]!)) {
    console.error(JSON.stringify({ error: { code: 'MELI_NOT_CONFIGURED', status: 503, message: `Variável obrigatória ausente no container: ${name}.` } }));
    process.exit(1);
  }
}

const { db, client: pgClient } = createDatabase(process.env.DATABASE_URL, 2);
try {
  const cipher = await CredentialCipher.fromFile(process.env.CONNECTION_KEYS_FILE!);
  const store = new ConnectionCredentialStore(db, cipher, {
    clientId: process.env.MELI_APP_ID!,
    clientSecret: process.env.MELI_CLIENT_SECRET!,
    redirectUri: process.env.MELI_REDIRECT_URI!,
    publicHubUrl: process.env.PUBLIC_HUB_URL!,
    returnUrl: new URL('/connections', process.env.PUBLIC_DASHBOARD_URL!).toString(),
  });

  const limitRaw = flag('--limit');
  const offsetRaw = flag('--offset');
  const attributes = parseJsonAttributes(flag('--attributes-json'), '--attributes-json');
  const saleTerms = parseJsonAttributes(flag('--sale-terms-json'), '--sale-terms-json');
  const syncEnabledRaw = flag('--sync-enabled');
  if (syncEnabledRaw !== undefined && syncEnabledRaw !== 'Y' && syncEnabledRaw !== 'N') {
    throw new HubError(422, 'MELI_OP_INVALID_ARGUMENT', '--sync-enabled deve ser Y ou N.');
  }

  const output = await executeMeliListingOperatorAction(db, store, {
    action,
    workspaceId,
    ownerId,
    connectionId,
    expectedSellerId,
    ...(flag('--query') ? { query: flag('--query')! } : {}),
    ...(flag('--category') ? { categoryId: flag('--category')! } : {}),
    ...(flag('--item-id') ? { itemId: flag('--item-id')! } : {}),
    ...(flag('--order-id') ? { orderId: flag('--order-id')! } : {}),
    ...(flag('--variation-id') ? { variationId: flag('--variation-id')! } : {}),
    ...(flag('--sku') ? { sku: flag('--sku')! } : {}),
    ...(flag('--title') ? { title: flag('--title')! } : {}),
    ...(flag('--listing-type') ? { listingTypeId: flag('--listing-type') as 'gold_special' | 'free' | 'gold_pro' } : {}),
    ...(flag('--condition') ? { condition: flag('--condition') as 'new' | 'used' } : {}),
    ...(attributes.length ? { attributes } : {}),
    ...(saleTerms.length ? { saleTerms } : {}),
    ...(flag('--shipping-mode') ? { shippingMode: flag('--shipping-mode') as 'me2' | 'custom' | 'not_specified' } : {}),
    ...(flag('--picture-url') ? { pictureUrl: flag('--picture-url')! } : {}),
    useAppTestPicture: args.includes('--use-app-test-picture'),
    allowMissingPictures: args.includes('--allow-missing-pictures'),
    allowExistingMapping: args.includes('--allow-existing-mapping'),
    allowDuplicateItem: args.includes('--allow-duplicate-item'),
    skipValidate: args.includes('--skip-validate'),
    confirmPublish: args.includes('--confirm-publish'),
    confirmActivate: args.includes('--confirm-activate'),
    confirmPause: args.includes('--confirm-pause'),
    ...(flag('--status') ? { statusFilter: flag('--status') as 'active' | 'paused' | 'under_review' | 'payment_required' | 'inactive' | 'closed' } : {}),
    ...(limitRaw ? { limit: Number(limitRaw) } : {}),
    ...(offsetRaw ? { offset: Number(offsetRaw) } : {}),
    ...(syncEnabledRaw ? { syncEnabled: syncEnabledRaw } : {}),
  });

  const reportPath = flag('--report');
  if (reportPath) {
    const resolved = resolve(reportPath);
    await mkdir(dirname(resolved), { recursive: true });
    await writeFile(resolved, JSON.stringify(output, null, 2) + '\n', { flag: 'wx' });
  }
  console.log(JSON.stringify(output, null, 2));
} catch (error) {
  const code = error instanceof HubError || error instanceof AdapterError ? error.code : 'MELI_LISTING_OP_FAILED';
  const status = error instanceof HubError || error instanceof AdapterError ? error.status : 500;
  const message = error instanceof HubError || error instanceof AdapterError ? error.message : 'Falha na operação oficial custodiada.';
  const diagnostics = error instanceof AdapterError && error.diagnostics ? error.diagnostics : undefined;
  console.error(JSON.stringify({
    error: {
      code,
      status,
      message,
      ...(diagnostics ? { diagnostics } : {}),
    },
  }));
  process.exitCode = 1;
} finally {
  await pgClient.end();
}
