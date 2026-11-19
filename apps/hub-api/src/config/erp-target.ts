import { createHash } from 'node:crypto';

const MANAGED_MOCK_ORIGIN_PATTERN = /^http:\/\/managed-erp-[0-9a-f]{12}:3002$/;

export function managedMockErpSlug(workspaceId: string): string {
  return createHash('sha256').update(`omnihub:managed-mock-erp:${workspaceId}`).digest('hex').slice(0, 12);
}

export function managedMockErpConfigKey(workspaceId: string): string {
  return `MOCK-ERP-${managedMockErpSlug(workspaceId).toUpperCase()}`;
}

export function managedMockErpOrigin(workspaceId: string): string {
  return `http://managed-erp-${managedMockErpSlug(workspaceId)}:3002`;
}

export function isManagedMockErpOrigin(value: string): boolean {
  return MANAGED_MOCK_ORIGIN_PATTERN.test(value);
}

/** Operator-only local PoC transport; redirects and browser-supplied URLs are forbidden. */
export function approvedErpOrigin(value: string, allowedOrigins = process.env.ERP_ALLOWED_ORIGINS ?? ''): string {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('ERP target must be an approved HTTP origin');
  if (['127.0.0.1','localhost'].includes(url.hostname)) return `http://127.0.0.1:${url.port || '80'}`;
  // Only exact operator-approved Compose service origins, never IP ranges, wildcards or browser input.
  if (!/^[a-z][a-z0-9-]*$/.test(url.hostname) || !allowedOrigins.split(',').map(s => s.trim()).includes(url.origin)) throw new Error('ERP service origin requires explicit operator approval');
  return url.origin;
}

export function approvedErpOriginForDestination(
  value: string,
  providerKind: 'OPERATOR_EXTERNAL' | 'MANAGED_MOCK_TEMPLATE',
  allowedOrigins = process.env.ERP_ALLOWED_ORIGINS ?? '',
): string {
  if (providerKind === 'MANAGED_MOCK_TEMPLATE') {
    if (!isManagedMockErpOrigin(value)) {
      throw new Error('Managed Mock ERP origin does not match server template');
    }
    return value;
  }
  return approvedErpOrigin(value, allowedOrigins);
}
