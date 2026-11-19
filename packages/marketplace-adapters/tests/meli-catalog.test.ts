import { describe, expect, test } from 'bun:test';
import {
  AdapterError,
  MeliClient,
  getLocalFixtureCatalogItemsByIds,
  listLocalFixtureCatalogPage,
  normalizeMeliRawItemToCatalogItems,
  type MeliTokens,
} from '../src/index';

const validTokens: MeliTokens = {
  accessToken: 'APP_USR-test-catalog-access-token',
  refreshToken: 'TG-test-catalog-refresh-token',
  expiresAt: Date.now() + 3_600_000,
  userId: '123456789',
};

function sellerProfileResponse(sellerId = 123456789) {
  return Response.json({
    id: sellerId,
    site_id: 'MLB',
    tags: ['test_user'],
    status: { site_status: 'active', list: { allow: true }, buy: { allow: true }, sell: { allow: true } },
  });
}

describe('TASK-020 — Adaptador de leitura de catálogo do Mercado Livre', () => {
  test('usa /items/bulk oficial (nunca /items?ids=), expande variações sem duplicar SKU pai e inclui pausados/encerrados', async () => {
    const requestedUrls: string[] = [];
    const client = new MeliClient({
      clientId: '1000001',
      clientSecret: 'meli-secret-test',
      expectedSellerId: '123456789',
      initialTokens: validTokens,
      transport: async (request) => {
        const url = new URL(request.url);
        requestedUrls.push(`${url.pathname}${url.search}`);
        if (url.pathname === '/users/me') return sellerProfileResponse();
        if (url.pathname === '/users/123456789/items/search') {
          return Response.json({
            seller_id: '123456789',
            results: ['MLB1001', 'MLB1002', 'MLB1003'],
            paging: { total: 3, offset: 0, limit: 20 },
          });
        }
        if (url.pathname === '/items/bulk') {
          return Response.json([
            {
              id: 'MLB1001',
              status_code: 200,
              body: {
                id: 'MLB1001',
                seller_id: 123456789,
                title: 'Mouse Gamer Sem Fio',
                price: 199.9,
                currency_id: 'BRL',
                available_quantity: 12,
                status: 'active',
                seller_custom_field: 'SKU-MOUSE-01',
                thumbnail: 'https://http2.mlstatic.com/D_mouse.jpg',
                variations: [],
              },
            },
            {
              id: 'MLB1002',
              status_code: 200,
              body: {
                id: 'MLB1002',
                seller_id: 123456789,
                title: 'Camiseta Tech',
                price: 89.5,
                currency_id: 'BRL',
                available_quantity: 10,
                status: 'paused',
                seller_custom_field: 'SKU-PAI-NAO-COMPARTILHAR',
                variations: [
                  {
                    id: 9001,
                    price: 89.5,
                    available_quantity: 6,
                    seller_custom_field: 'SKU-CAM-P',
                    attribute_combinations: [{ name: 'Tamanho', value_name: 'P' }],
                  },
                  {
                    id: 9002,
                    price: 94.5,
                    available_quantity: 4,
                    attribute_combinations: [{ name: 'Tamanho', value_name: 'M' }],
                  },
                ],
              },
            },
            {
              id: 'MLB1003',
              status_code: 200,
              body: {
                id: 'MLB1003',
                seller_id: 123456789,
                title: 'Teclado Encerrado',
                price: 250,
                currency_id: 'BRL',
                available_quantity: 0,
                status: 'closed',
                attributes: [{ id: 'SELLER_SKU', value_name: 'SKU-TECLADO-03' }],
                variations: [],
              },
            },
          ]);
        }
        return new Response('not found', { status: 404 });
      },
    });

    const page = await client.listCatalogPage({ limit: 20, offset: 0 });
    expect(requestedUrls.some(u => u.startsWith('/items/bulk?ids='))).toBe(true);
    expect(requestedUrls.some(u => u.startsWith('/items?ids='))).toBe(false);
    expect(page.items.length).toBe(4);
    expect(page.paging.total).toBe(3);
    expect(page.paging.hasMore).toBe(false);

    const mouse = page.items.find(i => i.externalItemId === 'MLB1001')!;
    expect(mouse.priceCents).toBe(19990);
    expect(mouse.externalSku).toBe('SKU-MOUSE-01');
    expect(mouse.stockSemantics).toBe('DECLARED_AVAILABLE');

    const varP = page.items.find(i => i.externalItemId === 'MLB1002' && i.externalVariantId === '9001')!;
    const varM = page.items.find(i => i.externalItemId === 'MLB1002' && i.externalVariantId === '9002')!;
    expect(varP.externalSku).toBe('SKU-CAM-P');
    expect(varP.declaredStock).toBe(6);
    expect(varP.externalStatus).toBe('PAUSED');
    expect(varP.variantLabel).toBe('Tamanho: P');
    // Segunda variação sem SKU próprio NÃO herda SKU do pai!
    expect(varM.externalSku).toBeNull();
    expect(varM.missingFields).toContain('SKU');
    expect(varM.priceCents).toBe(9450);
    expect(varM.declaredStock).toBe(4);

    const closed = page.items.find(i => i.externalItemId === 'MLB1003')!;
    expect(closed.externalStatus).toBe('CLOSED');
    expect(closed.externalSku).toBe('SKU-TECLADO-03');
  });

  test('suporta paginação search_type=scan com scroll_id', async () => {
    const requestedUrls: string[] = [];
    const client = new MeliClient({
      clientId: '1000001',
      clientSecret: 'meli-secret-test',
      expectedSellerId: '123456789',
      initialTokens: validTokens,
      transport: async (request) => {
        const url = new URL(request.url);
        requestedUrls.push(`${url.pathname}${url.search}`);
        if (url.pathname === '/users/me') return sellerProfileResponse();
        if (url.pathname === '/users/123456789/items/search') {
          const scroll = url.searchParams.get('scroll_id');
          if (!scroll) {
            return Response.json({
              seller_id: '123456789',
              scroll_id: 'SCROLL_PAGE_2',
              results: ['MLB2001', 'MLB2002'],
              paging: { total: 3, limit: 2, offset: 0 },
            });
          }
          return Response.json({
            seller_id: '123456789',
            scroll_id: 'SCROLL_END',
            results: ['MLB2003'],
            paging: { total: 3, limit: 2, offset: 0 },
          });
        }
        if (url.pathname === '/items/bulk') {
          const ids = (url.searchParams.get('ids') ?? '').split(',');
          return Response.json(ids.map(id => ({
            id,
            status_code: 200,
            body: { id, seller_id: 123456789, title: `Item ${id}`, price: 50, currency_id: 'BRL', available_quantity: 5, status: 'active', seller_custom_field: `SKU-${id}` },
          })));
        }
        return new Response('not found', { status: 404 });
      },
    });

    const page1 = await client.listCatalogPage({ limit: 2, scanMode: true });
    expect(page1.items.map(i => i.externalItemId)).toEqual(['MLB2001', 'MLB2002']);
    expect(page1.paging.hasMore).toBe(true);
    expect(page1.paging.nextCursor).toBe('SCROLL_PAGE_2');

    const page2 = await client.listCatalogPage({ limit: 2, cursor: page1.paging.nextCursor! });
    expect(page2.items.map(i => i.externalItemId)).toEqual(['MLB2003']);
    expect(page2.paging.hasMore).toBe(false);
    expect(requestedUrls.some(u => u.includes('search_type=scan') && u.includes('scroll_id=SCROLL_PAGE_2'))).toBe(true);
  });

  test('rejeita item de outro seller_id (403 ownership mismatch) e propaga erros 401/403/429', async () => {
    expect(() =>
      normalizeMeliRawItemToCatalogItems(
        { id: 'MLB9999', seller_id: 999999999, title: 'Outro Vendedor', price: 10, currency_id: 'BRL', available_quantity: 1, status: 'active' },
        '123456789',
      ),
    ).toThrow(AdapterError);

    for (const httpStatus of [401, 403, 429] as const) {
      const client = new MeliClient({
        clientId: '1000001',
        clientSecret: 'meli-secret-test',
        expectedSellerId: '123456789',
        initialTokens: validTokens,
        transport: async (request) => {
          const url = new URL(request.url);
          if (url.pathname === '/users/me') return sellerProfileResponse();
          return Response.json({ message: 'upstream error' }, { status: httpStatus });
        },
      });
      await expect(client.listCatalogPage({ limit: 5 })).rejects.toMatchObject({ status: httpStatus });
    }
  });

  test('fallback seguro para GET /items/:id quando /items/bulk retorna 404 e fixture local paginada', async () => {
    const calls: string[] = [];
    const client = new MeliClient({
      clientId: '1000001',
      clientSecret: 'meli-secret-test',
      expectedSellerId: '123456789',
      initialTokens: validTokens,
      transport: async (request) => {
        const url = new URL(request.url);
        calls.push(url.pathname);
        if (url.pathname === '/users/me') return sellerProfileResponse();
        if (url.pathname === '/items/bulk') return new Response('not found', { status: 404 });
        if (url.pathname === '/items/MLB3001') {
          return Response.json({ id: 'MLB3001', seller_id: 123456789, title: 'Item Fallback', price: 75, currency_id: 'BRL', available_quantity: 3, status: 'active', seller_custom_field: 'SKU-FB-1' });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const batch = await client.getCatalogItemsByIds(['MLB3001']);
    expect(calls).toContain('/items/bulk');
    expect(calls).toContain('/items/MLB3001');
    expect(batch.items[0]?.externalSku).toBe('SKU-FB-1');

    const local1 = listLocalFixtureCatalogPage('conn-local-1', { limit: 2, offset: 0 });
    const local2 = listLocalFixtureCatalogPage('conn-local-1', { limit: 2, cursor: local1.paging.nextCursor! });
    expect(local1.items.length).toBe(2);
    expect(local1.paging.hasMore).toBe(true);
    expect(local2.items.length).toBe(2);
    const byId = getLocalFixtureCatalogItemsByIds('conn-local-1', ['MLB2000000001']);
    expect(byId.items.length).toBe(2);
  });
});
