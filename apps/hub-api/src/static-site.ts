import { readdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export const UI_ROUTES = ['/', '/login', '/register', '/overview', '/inventory', '/inspector', '/connections'] as const;
const mime: Readonly<Record<string, string>> = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.avif': 'image/avif', '.woff': 'font/woff', '.woff2': 'font/woff2' };
export type StaticSite = (request: Request) => Response;

/** Snapshot only public build bytes at startup. No filesystem lookup uses request input. */
export async function loadStaticSite(directory: string): Promise<StaticSite> {
  const root = await realpath(resolve(directory));
  const files = new Map<string, { bytes: Uint8Array; type: string; immutable: boolean }>();
  const contained = (path: string) => { const rel = relative(root, path); return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`); };
  async function walk(dir: string, prefix = ''): Promise<void> {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      if (item.name.startsWith('.')) continue;
      const path = join(dir, item.name), url = `${prefix}/${item.name}`;
      const real = await realpath(path);
      if (!contained(real)) throw new Error('Static build contains an escaping symlink.');
      // Directories through symlinks are not walked, including cycles.
      if (item.isDirectory()) { await walk(path, url); continue; }
      if (!item.isFile()) continue;
      const extension = /\.[a-z0-9]+$/.exec(item.name)?.[0] ?? '';
      const type = url === '/index.html' ? 'text/html; charset=utf-8' : mime[extension];
      if (type) files.set(url, { bytes: new Uint8Array(await readFile(real)), type, immutable: url.startsWith('/assets/') && /-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/.test(item.name) });
    }
  }
  await walk(root);
  if (!files.has('/index.html')) throw new Error('Static build requires index.html.');
  return request => {
    const pathname = new URL(request.url).pathname;
    let path: string;
    try { path = decodeURIComponent(pathname); } catch { path = ''; }
    const valid = path !== '' && !/[\\\x00-\x1f%]/.test(path) && !path.split('/').some(part => part.startsWith('.') || part === '..');
    const canonical = path.replace(/\/$/, '') || '/';
    const shell = valid && UI_ROUTES.some(route => route === canonical);
    const file = valid ? files.get(shell ? '/index.html' : path) : undefined;
    if (!['GET', 'HEAD'].includes(request.method) || !file || (!shell && path === '/index.html')) return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Rota não encontrada.' } }), { status: 404, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
    return new Response(request.method === 'HEAD' ? null : file.bytes, { headers: {
      'Content-Type': file.type, 'Content-Length': String(file.bytes.byteLength),
      'Cache-Control': shell ? 'private, no-store' : file.immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer',
    } });
  };
}
