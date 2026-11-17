/** Operator-only local PoC transport; redirects and browser-supplied URLs are forbidden. */
export function approvedErpOrigin(value: string, allowedOrigins = process.env.ERP_ALLOWED_ORIGINS ?? ''): string {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('ERP target must be an approved HTTP origin');
  if (['127.0.0.1','localhost'].includes(url.hostname)) return `http://127.0.0.1:${url.port || '80'}`;
  // Only exact operator-approved Compose service origins, never IP ranges, wildcards or browser input.
  if (!/^[a-z][a-z0-9-]*$/.test(url.hostname) || !allowedOrigins.split(',').map(s => s.trim()).includes(url.origin)) throw new Error('ERP service origin requires explicit operator approval');
  return url.origin;
}
