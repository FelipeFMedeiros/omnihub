import { describe, expect, test } from 'bun:test';
import {
  configureLocalFixtureFaultsForTesting,
  extractMeliErrorDiagnostics,
  findLocalFixtureCatalogItemsBySku,
  inspectLocalFixtureCategory,
  MeliClient,
  mutateLocalFixtureItemForTesting,
  predictLocalFixtureCategories,
  publishLocalFixtureCatalogItem,
  resetLocalFixtureStoreForTesting,
  updateLocalFixtureCatalogItem,
  updateLocalFixtureStock,
} from '../src';

describe('TASK-021 — Adaptador Mercado Livre (publicação, descoberta por SKU, atualização e conflito)', () => {
  test('MeliClient.findCatalogItemsBySku e updateListingFields (clássico, User Products, sold_quantity, conflito e descrição)', async () => {
    const sellerId = '222333444';
    const calls: string[] = [];
    let itemState: Record<string, unknown> = {
      id: 'MLB55112233',
      seller_id: Number(sellerId),
      title: 'Item de Teste - Não Ofertar Clássico',
      price: 100,
      currency_id: 'BRL',
      available_quantity: 5,
      sold_quantity: 0,
      status: 'active',
      seller_custom_field: 'SKU-ADAPT-21',
      pictures: [{ id: 'p1', secure_url: 'https://cdn.example.com/p1.png' }],
      variations: [],
    };
    const descState: { text: string | null } = { text: null };

    const client = new MeliClient({
      clientId: '99887766',
      clientSecret: 'test-client-secret-adapt-21',
      expectedSellerId: sellerId,
      initialTokens: {
        accessToken: 'APP_USR-adapt-21-token',
        refreshToken: 'TG-adapt-21-refresh',
        userId: sellerId,
        expiresAt: Date.now() + 3_600_000,
      },
      transport: async (request) => {
        const url = new URL(request.url);
        calls.push(`${request.method} ${url.pathname}${url.search}`);
        if (url.pathname === '/users/me') {
          return Response.json({
            id: Number(sellerId),
            site_id: 'MLB',
            tags: ['test_user'],
            status: { site_status: 'active', sell: { allow: true } },
          });
        }
        if (url.pathname === `/users/${sellerId}/items/search`) {
          return Response.json({
            seller_id: sellerId,
            results: [itemState.id],
            paging: { total: 1, limit: 50, offset: 0 },
          });
        }
        if (url.pathname === '/items/bulk') {
          return Response.json([{ id: itemState.id, status_code: 200, body: itemState }]);
        }
        if (url.pathname === `/items/${itemState.id}` && request.method === 'GET') {
          return Response.json(itemState);
        }
        if (url.pathname === `/items/${itemState.id}` && request.method === 'PUT') {
          const body = await request.json() as Record<string, unknown>;
          itemState = {
            ...itemState,
            ...(body.title ? { title: body.title } : {}),
            ...(body.family_name ? { family_name: body.family_name } : {}),
            ...(body.price !== undefined ? { price: body.price } : {}),
            ...(body.status ? { status: body.status } : {}),
          };
          return Response.json(itemState);
        }
        if (url.pathname === `/items/${itemState.id}/description`) {
          const body = await request.json() as { plain_text: string };
          if (request.method === 'PUT' && descState.text === null) {
            return Response.json({ error: 'not_found' }, { status: 404 });
          }
          descState.text = body.plain_text;
          return Response.json({ plain_text: descState.text });
        }
        return new Response('not found', { status: 404 });
      },
    });

    // 1) Descoberta por SKU via /items/bulk oficial
    const found = await client.findCatalogItemsBySku('SKU-ADAPT-21');
    expect(found.length).toBe(1);
    expect(found[0]!.externalItemId).toBe('MLB55112233');
    const rev1 = found[0]!.remoteRevision;

    // 2) Atualização de preço + título + descrição (PUT 404 -> fallback POST)
    const upd1 = await client.updateListingFields('MLB55112233', {
      title: 'Item de Teste - Não Ofertar v2',
      priceCents: 14990,
      description: 'Descrição oficial atualizada em texto plano.',
      expectedRemoteRevision: rev1,
    });
    expect(upd1.outcome).toBe('APPLIED');
    if (upd1.outcome === 'APPLIED') {
      expect(upd1.appliedFields).toContain('title');
      expect(upd1.appliedFields).toContain('basePriceCents');
      expect(upd1.appliedFields).toContain('description');
    }
    expect(descState.text).toBe('Descrição oficial atualizada em texto plano.');
    expect(calls.some(c => c.startsWith('POST /items/MLB55112233/description'))).toBe(true);

    // 3) Conflito externo: alteração externa no ML detectada ANTES de qualquer PUT!
    const putCountBeforeConflict = calls.filter(c => c.startsWith('PUT /items/MLB55112233')).length;
    itemState = { ...itemState, price: 250 };
    const conflictRes = await client.updateListingFields('MLB55112233', {
      priceCents: 18000,
      expectedRemoteRevision: upd1.outcome === 'APPLIED' ? upd1.remoteRevision : rev1,
    });
    expect(conflictRes.outcome).toBe('CONFLICT');
    expect(calls.filter(c => c.startsWith('PUT /items/MLB55112233')).length).toBe(putCountBeforeConflict);

    // 4) Com sold_quantity > 0 e forceOverwrite=true: protege título com warning TITLE_LOCKED_BY_SALES mas aplica preço!
    itemState = { ...itemState, sold_quantity: 2, status: 'under_review' };
    const forced = await client.updateListingFields('MLB55112233', {
      title: 'Título Bloqueado Por Vendas',
      priceCents: 18000,
      targetStatus: 'active',
      expectedRemoteRevision: 'stale-rev',
      forceOverwrite: true,
    });
    expect(forced.outcome).toBe('APPLIED');
    if (forced.outcome === 'APPLIED') {
      expect(forced.warnings).toContain('TITLE_LOCKED_BY_SALES');
      expect(forced.warnings).toContain('STATUS_TRANSITION_BLOCKED_UNDER_REVIEW');
      expect(forced.appliedFields).toContain('basePriceCents');
      expect(forced.appliedFields).not.toContain('title');
      expect(forced.appliedFields).not.toContain('status');
    }
  });

  test('Simulação local isolada por conexão: predição, publicação, timeout ambíguo e conflito', () => {
    const connA = 'local-conn-a';
    const connB = 'local-conn-b';
    resetLocalFixtureStoreForTesting(connA);
    resetLocalFixtureStoreForTesting(connB);

    const preds = predictLocalFixtureCategories('Camiseta Algodão');
    expect(preds[0]?.categoryId).toBe('MLB31447');
    const cat = inspectLocalFixtureCategory('MLB9198');
    expect(cat.requiredAttributes.some(a => a.id === 'BRAND')).toBe(true);

    const pubA = publishLocalFixtureCatalogItem(connA, {
      sku: 'SKU-ISO-LOCAL',
      title: 'Produto Local A',
      priceCents: 9900,
      availableQuantity: 7,
      categoryId: 'MLB9198',
    });
    expect(findLocalFixtureCatalogItemsBySku(connA, 'SKU-ISO-LOCAL').length).toBe(1);
    expect(findLocalFixtureCatalogItemsBySku(connB, 'SKU-ISO-LOCAL').length).toBe(0);

    // Timeout após criação deixa o anúncio criado para reconciliação
    configureLocalFixtureFaultsForTesting(connA, 'TIMEOUT_AFTER_CREATE');
    expect(() =>
      publishLocalFixtureCatalogItem(connA, {
        sku: 'SKU-TIMEOUT-LOCAL',
        title: 'Produto Timeout',
        priceCents: 5000,
        availableQuantity: 3,
        categoryId: 'MLB9198',
      }),
    ).toThrow();
    expect(findLocalFixtureCatalogItemsBySku(connA, 'SKU-TIMEOUT-LOCAL').length).toBe(1);

    // Mutação externa gera conflito
    mutateLocalFixtureItemForTesting(connA, pubA.item.externalItemId, '', { priceCents: 11100 });
    const conflict = updateLocalFixtureCatalogItem(connA, pubA.item.externalItemId, {
      priceCents: 12000,
      expectedRemoteRevision: pubA.item.remoteRevision,
    });
    expect(conflict.outcome).toBe('CONFLICT');

    // Atualização de estoque atualiza saldo isolado
    const stocked = updateLocalFixtureStock(connA, pubA.item.externalItemId, '', 4);
    expect(stocked?.declaredStock).toBe(4);

    resetLocalFixtureStoreForTesting(connA);
    resetLocalFixtureStoreForTesting(connB);
  });

  test('User Products (family_id): atualiza preço em PUT /items/:id e family_name em PUT /user-products-families/:id + diagnóstico de cause numérico', async () => {
    const sellerId = '3840049918';
    const itemPuts: Record<string, unknown>[] = [];
    const familyPuts: Array<{ path: string; body: Record<string, unknown> }> = [];
    let itemState: Record<string, unknown> = {
      id: 'MLB5582890445',
      seller_id: Number(sellerId),
      title: 'Item De Teste - Por Favor, Não Ofertar! Bloco Metálico',
      family_name: 'Item De Teste - Por Favor, Não Ofertar! Bloco Metálico',
      family_id: 4821750752170833,
      user_product_id: 'MLBU5977846130',
      tags: ['test_item', 'user_product_listing'],
      price: 11,
      currency_id: 'BRL',
      available_quantity: 11,
      sold_quantity: 0,
      status: 'active',
      seller_custom_field: 'OMNI-TEST-001',
      pictures: [{ id: 'p1', secure_url: 'https://http2.mlstatic.com/D_648920-MLB120155841328_112026-O.webp' }],
      variations: [],
    };

    const client = new MeliClient({
      clientId: '99887766',
      clientSecret: 'test-client-secret-up-21',
      expectedSellerId: sellerId,
      initialTokens: {
        accessToken: 'APP_USR-up-21-token',
        refreshToken: 'TG-up-21-refresh',
        userId: sellerId,
        expiresAt: Date.now() + 3_600_000,
      },
      transport: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === '/users/me') {
          return Response.json({
            id: Number(sellerId),
            site_id: 'MLB',
            tags: ['test_user', 'user_product_seller'],
            status: { site_status: 'active', sell: { allow: true } },
          });
        }
        if (url.pathname === '/items/MLB5582890445' && request.method === 'GET') {
          return Response.json(itemState);
        }
        if (url.pathname === '/items/MLB5582890445' && request.method === 'PUT') {
          const body = await request.json() as Record<string, unknown>;
          itemPuts.push(body);
          if ('family_name' in body || 'title' in body) {
            return Response.json(
              { cause: 374, message: 'BODY_INVALID_FIELDS', error: 'The field family name is invalid', status: 400 },
              { status: 400 },
            );
          }
          if (body.price !== undefined) itemState = { ...itemState, price: body.price };
          return Response.json(itemState);
        }
        if (url.pathname === '/user-products-families/4821750752170833' && request.method === 'PUT') {
          const body = await request.json() as Record<string, unknown>;
          familyPuts.push({ path: url.pathname, body });
          itemState = { ...itemState, family_name: body.family_name, title: body.family_name };
          return Response.json({ family_id: 4821750752170833, family_name: body.family_name }, { status: 201 });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const result = await client.updateListingFields('MLB5582890445', {
      title: 'Item De Teste - Por Favor, Não Ofertar! Bloco Metálico novo',
      priceCents: 1200,
      forceOverwrite: true,
    });

    expect(result.outcome).toBe('APPLIED');
    if (result.outcome === 'APPLIED') {
      expect(result.appliedFields).toContain('basePriceCents');
      expect(result.appliedFields).toContain('title');
    }
    expect(itemPuts).toEqual([{ price: 12 }]);
    expect(familyPuts).toEqual([{
      path: '/user-products-families/4821750752170833',
      body: { family_name: 'Item De Teste - Por Favor, Não Ofertar! Bloco Metálico novo' },
    }]);

    // Verifica preservação de cause numérico e erro descritivo em extractMeliErrorDiagnostics
    const diag = extractMeliErrorDiagnostics(
      400,
      { cause: 374, message: 'BODY_INVALID_FIELDS', error: 'The field family name is invalid', status: 400 },
      { logicalEndpoint: '/items/:id' },
    );
    expect(diag.externalMessage).toBe('BODY_INVALID_FIELDS: The field family name is invalid');
    expect(diag.causes).toEqual([
      { type: 'error', causeId: 374, code: 'cause_374', references: [], message: 'The field family name is invalid' },
    ]);
  });
});
