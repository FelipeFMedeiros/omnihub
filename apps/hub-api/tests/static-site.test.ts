import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadStaticSite, UI_ROUTES, type StaticSite } from '../src/static-site';
import { approvedErpOrigin } from '../src/config/erp-target';
import { mockConfig } from '../../mock-erp/src/config';

describe('integrated private dashboard', () => {
  let root: string, serve: StaticSite;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'omnihub-static-'));
    await mkdir(join(root, 'assets'));
    for (const [name, bytes] of [['index.html', '<html>theme bootstrap</html>'], ['assets/main-AbCd1234.js','export {}'], ['assets/style-AbCd1234.css','body{}'], ['assets/app.js.map','private map'], ['.env','secret'], ['private.ts','secret']] as const) await writeFile(join(root,name),bytes);
    serve = await loadStaticSite(root);
  });
  afterAll(async () => { await rm(root, { recursive: true, force: true }); });
  test('documented deep links, queries and HEAD have private shell', async () => {
    for (const path of UI_ROUTES) for (const method of ['GET','HEAD']) {
      const response = serve(new Request(`http://localhost${path}?sku=SKU&processingId=123`, { method }));
      expect(response.status).toBe(200); expect(response.headers.get('cache-control')).toBe('private, no-store'); expect(response.headers.get('content-type')).toContain('text/html');
      expect(await response.text()).toBe(method === 'HEAD' ? '' : '<html>theme bootstrap</html>');
    }
  });
  test('missing resources, disallowed methods, private extensions and path tricks never return shell', async () => {
    for (const path of ['/api/missing','/assets/missing.js','/absent','/.env','/private.ts','/assets/app.js.map','/index.html','/assets/%252e%252e/.env','/assets/%5c.env','/assets/%00foo','/%ZZ']) {
      const response = serve(new Request(`http://localhost${path}`)); expect(response.status).toBe(404); expect(response.headers.get('content-type')).toContain('application/json');
    }
    expect(serve(new Request('http://localhost/login',{method:'POST'})).status).toBe(404);
    expect(serve(new Request('http://localhost/overview/')).status).toBe(200);
  });
  test('JS and CSS have real MIME and content hash cache; later disk changes cannot leak', async () => {
    const response=serve(new Request('http://localhost/assets/main-AbCd1234.js'));
    expect(response.headers.get('content-type')).toContain('text/javascript'); expect(response.headers.get('cache-control')).toContain('immutable');
    expect(serve(new Request('http://localhost/assets/style-AbCd1234.css')).headers.get('content-type')).toContain('text/css');
    await writeFile(join(root,'assets/main-AbCd1234.js'),'replaced private bytes');
    expect(await response.text()).toBe('export {}');
  });
  test('an escaping symlink causes startup failure', async () => {
    const outside = await mkdtemp(join(tmpdir(),'omnihub-outside-'));
    try {
      // Directory junction works without Windows symlink privilege; Linux tests exercise the same boundary.
      await symlink(outside, join(root,'escape'), process.platform === 'win32' ? 'junction' : 'dir');
      await expect(loadStaticSite(root)).rejects.toThrow('escaping symlink');
    } finally { await rm(join(root,'escape'), { recursive: true, force: true }); await rm(outside,{recursive:true,force:true}); }
  });
});

test('internal HTTP endpoints require exact operator origins and retain SSRF restrictions', () => {
  expect(approvedErpOrigin('http://mock-erp:3002','http://mock-erp:3002')).toBe('http://mock-erp:3002');
  expect(approvedErpOrigin('http://localhost:3002','')).toBe('http://127.0.0.1:3002');
  for (const value of ['http://mock-erp:3003','http://evil','http://169.254.169.254','http://mock-erp:3002/path','http://user@mock-erp:3002','https://mock-erp:3002','http://mock-erp:3002/?x=y']) expect(() => approvedErpOrigin(value,'http://mock-erp:3002')).toThrow();
  const env = { HUB_ERP_WEBHOOK_URL:'http://app:3000/api/webhooks/erp-stock/12345678-1234-1234-1234-123456789012',HUB_ERP_ALLOWED_ORIGINS:'http://app:3000',MOCK_ERP_HOST:'0.0.0.0' };
  expect(mockConfig(env).host).toBe('0.0.0.0');
  expect(() => mockConfig({...env,HUB_ERP_ALLOWED_ORIGINS:''})).toThrow();
  expect(() => mockConfig({...env,HUB_ERP_WEBHOOK_URL:env.HUB_ERP_WEBHOOK_URL+'?target=evil'})).toThrow();
});
