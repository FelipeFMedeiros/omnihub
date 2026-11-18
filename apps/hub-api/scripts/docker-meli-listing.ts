import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { connections, createDatabase, products, spokeMappings, workspaces } from '@omnihub/database';
import { AdapterError, isSafeMeliTestListingTitle, type MeliTestItemAttributeInput } from '@omnihub/marketplace-adapters';
import { and, eq } from 'drizzle-orm';
import { HubError } from '../src/errors';
import { ConnectionCredentialStore } from '../src/services/connection-credentials';
import { CredentialCipher } from '../src/services/credential-cipher';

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

const action = required('--action');
const workspaceId = required('--workspace');
const ownerId = required('--owner');
const connectionId = required('--connection');
const expectedSellerId = required('--expected-seller');

for (const name of ['MELI_APP_ID', 'MELI_CLIENT_SECRET', 'MELI_REDIRECT_URI', 'PUBLIC_HUB_URL', 'PUBLIC_DASHBOARD_URL', 'CONNECTION_KEYS_FILE']) {
  if (!process.env[name] || /SUBSTITUIR|PLACEHOLDER/i.test(process.env[name]!)) {
    console.error(JSON.stringify({ error: { code: 'MELI_NOT_CONFIGURED', message: `Variável obrigatória ausente no container: ${name}.` } }));
    process.exit(1);
  }
}

const { db, client: pgClient } = createDatabase(process.env.DATABASE_URL, 2);
try {
  const [workspace] = await db.select().from(workspaces).where(and(
    eq(workspaces.id, workspaceId),
    eq(workspaces.kind, 'ACCOUNT'),
    eq(workspaces.ownerId, ownerId),
  ));
  if (!workspace) throw new HubError(409, 'MELI_OP_TARGET_MISMATCH', 'Workspace/proprietário não conferem.');

  const [connection] = await db.select().from(connections).where(and(
    eq(connections.workspaceId, workspaceId),
    eq(connections.id, connectionId),
  ));
  if (!connection || connection.platform !== 'MERCADO_LIVRE' || connection.transportMode !== 'OFFICIAL_TEST_USER' || connection.state !== 'ACTIVE' || connection.credentialState !== 'CONNECTED') {
    throw new HubError(409, 'MELI_OP_CONNECTION_INVALID', 'Conexão oficial Mercado Livre ACTIVE/CONNECTED não encontrada.');
  }
  if (connection.externalAccountId !== expectedSellerId) {
    throw new HubError(409, 'MELI_OP_SELLER_MISMATCH', 'Vendedor vinculado diverge de --expected-seller.');
  }

  const cipher = await CredentialCipher.fromFile(process.env.CONNECTION_KEYS_FILE!);
  const store = new ConnectionCredentialStore(db, cipher, {
    clientId: process.env.MELI_APP_ID!,
    clientSecret: process.env.MELI_CLIENT_SECRET!,
    redirectUri: process.env.MELI_REDIRECT_URI!,
    publicHubUrl: process.env.PUBLIC_HUB_URL!,
    returnUrl: new URL('/connections', process.env.PUBLIC_DASHBOARD_URL!).toString(),
  });

  const context = { workspaceId };
  let output: unknown;

  if (action === 'inspect-seller') {
    output = await store.use(context, connectionId, async (meli) => {
      const capabilities = await meli.inspectSellerCapabilities();
      return {
        checkedAt: new Date().toISOString(),
        custodyMode: 'hub_connection_credential_store_lease',
        seller: capabilities,
        recommendedTitleField: capabilities.userProductSeller ? 'family_name' : 'title',
      };
    });
  } else if (action === 'predict-category') {
    const query = required('--query');
    output = await store.use(context, connectionId, async (meli) => ({
      checkedAt: new Date().toISOString(),
      query,
      predictions: await meli.predictCategories(query),
    }));
  } else if (action === 'inspect-category') {
    const categoryId = required('--category');
    output = await store.use(context, connectionId, async (meli) => ({
      checkedAt: new Date().toISOString(),
      category: await meli.inspectCategory(categoryId),
    }));
  } else if (action === 'inspect-item') {
    const itemId = required('--item-id');
    output = await store.use(context, connectionId, async (meli) => ({
      checkedAt: new Date().toISOString(),
      item: await meli.inspectItem(itemId),
    }));
  } else if (action === 'dry-run-publish' || action === 'publish') {
    const sku = flag('--sku') ?? 'SKU-MELI-TESTE-01';
    const [product] = await db.select().from(products).where(and(eq(products.workspaceId, workspaceId), eq(products.sku, sku)));
    if (!product) throw new HubError(404, 'CANONICAL_PRODUCT_NOT_FOUND', `Produto canônico ${sku} ainda não provisionado neste negócio.`);
    const available = Math.max(0, product.currentStock - product.reservedStock - product.safetyStock);
    if (available < 1) throw new HubError(409, 'INSUFFICIENT_CANONICAL_STOCK', 'Saldo disponível insuficiente para publicar anúncio de teste.');

    const existingMappings = await db.select().from(spokeMappings).where(and(
      eq(spokeMappings.workspaceId, workspaceId),
      eq(spokeMappings.connectionId, connectionId),
    ));
    if (existingMappings.length > 0 && !args.includes('--allow-existing-mapping')) {
      throw new HubError(409, 'LISTING_ALREADY_MAPPED', 'A conexão oficial já possui anúncio mapeado; não publique duplicata.');
    }

    const title = flag('--title') ?? 'Item de Teste - Por Favor, Não Ofertar';
    if (!isSafeMeliTestListingTitle(title)) {
      throw new HubError(422, 'INVALID_TEST_TITLE', 'Título precisa conter explicitamente Item de Teste e Não Ofertar.');
    }
    const categoryId = flag('--category') ?? 'MLB3530';
    const listingTypeId = (flag('--listing-type') ?? 'gold_special') as 'gold_special' | 'free' | 'gold_pro';
    const price = Number((product.basePriceCents / 100).toFixed(2));
    const attributesRaw = flag('--attributes-json');
    const attributes: MeliTestItemAttributeInput[] = attributesRaw ? JSON.parse(attributesRaw) as MeliTestItemAttributeInput[] : [];
    const pictureUrl = flag('--picture-url');

    output = await store.use(context, connectionId, async (meli) => {
      const [capabilities, category] = await Promise.all([
        meli.inspectSellerCapabilities(),
        meli.inspectCategory(categoryId),
      ]);
      const providedIds = new Set(attributes.map(a => a.id));
      const missingRequiredAttributes = category.requiredAttributes.filter(req => !providedIds.has(req.id));
      const plan = {
        checkedAt: new Date().toISOString(),
        mode: action === 'publish' ? 'PUBLISH' : 'DRY_RUN_PUBLISH',
        custodyMode: 'hub_connection_credential_store_lease',
        canonicalSku: product.sku,
        canonicalAvailableStock: available,
        priceBrl: price,
        titleOrFamilyName: title,
        fieldSelected: capabilities.userProductSeller ? 'family_name' : 'title',
        category: {
          id: category.categoryId,
          name: category.name,
          listingAllowed: category.listingAllowed,
          missingRequiredAttributes,
        },
      };
      if (action === 'dry-run-publish') return plan;
      if (!args.includes('--confirm-publish')) {
        throw new HubError(422, 'CONFIRMATION_REQUIRED', 'Passe --confirm-publish para publicar o anúncio de teste.');
      }
      if (!category.listingAllowed || missingRequiredAttributes.length > 0) {
        throw new HubError(422, 'CATEGORY_REQUIREMENTS_UNMET', 'Categoria bloqueada ou atributos obrigatórios ausentes; revise dry-run-publish.');
      }
      const published = await meli.publishTestItem({
        title,
        categoryId,
        price,
        availableQuantity: available,
        listingTypeId,
        ...(pictureUrl ? { pictureUrls: [pictureUrl] } : {}),
        ...(attributes.length ? { attributes } : {}),
      });
      return { ...plan, published };
    });
  } else if (action === 'pause') {
    if (!args.includes('--confirm-pause')) {
      throw new HubError(422, 'CONFIRMATION_REQUIRED', 'Passe --confirm-pause para pausar o anúncio de teste.');
    }
    const itemId = required('--item-id');
    output = await store.use(context, connectionId, async (meli) => ({
      pausedAt: new Date().toISOString(),
      result: await meli.pauseTestItem(itemId),
    }));
  } else {
    throw new HubError(422, 'MELI_OP_UNKNOWN_ACTION', 'Ações: inspect-seller, predict-category, inspect-category, inspect-item, dry-run-publish, publish, pause.');
  }

  const reportPath = flag('--report');
  if (reportPath) {
    const resolved = resolve(reportPath);
    await mkdir(dirname(resolved), { recursive: true });
    await writeFile(resolved, JSON.stringify(output, null, 2) + '\n', { flag: 'wx' });
  }
  console.log(JSON.stringify(output, null, 2));
} catch (error) {
  const code = error instanceof HubError || error instanceof AdapterError ? error.code : 'MELI_LISTING_OP_FAILED';
  const message = error instanceof HubError || error instanceof AdapterError ? error.message : 'Falha na operação oficial custodiada.';
  console.error(JSON.stringify({ error: { code, message } }));
  process.exitCode = 1;
} finally {
  await pgClient.end();
}
