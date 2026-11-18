export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly retryAt: number | null = null) { super(message); this.name = 'ApiError'; }
}
export function retryDeadline(value: string | null, now = Date.now()): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return now + seconds * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(now, date) : null;
}
export function errorText(error: unknown): string {
  if (!(error instanceof ApiError)) return 'Não foi possível acessar o Hub. Confira a conexão e tente novamente.';
  if (error.code === 'AUTH_HTTPS_REQUIRED') return 'Este endereço não corresponde ao modo de acesso configurado. Use o endereço local ou peça ao operador para configurar a origem HTTPS do Hub.';
  if (error.code === 'INVALID_CREDENTIALS') return 'E-mail ou senha inválidos. Confira os dados e tente novamente.';
  if (error.status === 401) return 'Sua sessão terminou. Entre novamente para continuar.';
  if (error.code === 'TURNSTILE_CHALLENGE_FAILED') return 'A verificação de segurança falhou ou venceu. Resolva um novo desafio e envie novamente.';
  if (['ORIGIN_NOT_ALLOWED', 'CSRF_INVALID'].includes(error.code)) return 'A proteção da sessão recusou a ação. Atualize a página e confira o endereço do Hub.';
  if (error.status === 403) return 'Esta sessão não tem autorização para a ação solicitada.';
  if (error.status === 429) return `Limite de solicitações atingido. Tente após ${new Date(error.retryAt ?? Date.now() + 60000).toLocaleTimeString('pt-BR')}.`;
  return error.message;
}

export function sessionErrorTitle(error: unknown): string {
  if (!(error instanceof ApiError) || error.status === 0 || error.status >= 500) return 'Hub indisponível';
  if (error.code === 'AUTH_HTTPS_REQUIRED') return 'Endereço de acesso não configurado';
  if (['ORIGIN_NOT_ALLOWED', 'CSRF_INVALID'].includes(error.code)) return 'Proteção da sessão';
  if (error.status === 429) return 'Aguarde para tentar novamente';
  if (error.status === 403) return 'Acesso não autorizado';
  return 'Não foi possível consultar a sessão';
}

/** One transport for the app. No bearer, JWT or external credential ever enters this client. */
export class ApiClient {
  private csrf: string | null = null;
  private epoch = 0;
  private privateReads = new AbortController();
  private retryAt = 0;
  onUnauthorized?: () => void;
  constructor(readonly baseUrl: string = '', private readonly transport: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> = (input, init) => fetch(input, init)) {
    if (baseUrl === '') return;
    const url = new URL(baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('VITE_HUB_API_URL deve conter somente a origem HTTP do Hub.');
  }
  setSession(csrf: string | null) {
    this.epoch++; this.csrf = csrf; this.privateReads.abort(); this.privateReads = new AbortController();
  }
  get<T>(path: string, signal?: AbortSignal): Promise<T> { return this.request<T>(path, 'GET', undefined, undefined, signal); }
  post<T>(path: string, body?: unknown, challenge?: string): Promise<T> { return this.request<T>(path, 'POST', body, challenge); }
  patch<T>(path: string, body?: unknown, challenge?: string): Promise<T> { return this.request<T>(path, 'PATCH', body, challenge); }
  private async request<T>(path: string, method: string, body?: unknown, challenge?: string, signal?: AbortSignal): Promise<T> {
    if (!path.startsWith('/api/') || path.startsWith('//')) throw new Error('Caminho da API inválido.');
    if (this.retryAt > Date.now()) throw new ApiError(429, 'RATE_LIMITED', 'Aguarde antes de tentar novamente.', this.retryAt);
    const epoch = this.epoch;
    const combined = AbortSignal.any([this.privateReads.signal, ...(signal ? [signal] : []), AbortSignal.timeout(15000)]);
    let response: Response;
    try {
      response = await this.transport(`${this.baseUrl.replace(/\/$/, '')}${path}`, {
        method, credentials: 'include', cache: 'no-store', redirect: 'error', signal: combined,
        headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(method !== 'GET' && this.csrf ? { 'X-CSRF-Token': this.csrf } : {}), ...(challenge ? { 'X-Turnstile-Token': challenge } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      if (combined.aborted && (signal?.aborted || this.privateReads.signal.aborted || epoch !== this.epoch)) throw new DOMException('Leitura cancelada', 'AbortError');
      throw new ApiError(0, 'NETWORK_ERROR', 'Hub indisponível ou resposta fora do prazo.');
    }
    const value: unknown = response.status === 204 ? undefined : await response.json().catch(() => undefined);
    if (!response.ok) {
      const detail = value && typeof value === 'object' && 'error' in value ? value.error : undefined;
      const code = detail && typeof detail === 'object' && 'code' in detail && typeof detail.code === 'string' ? detail.code : 'HTTP_ERROR';
      const message = detail && typeof detail === 'object' && 'message' in detail && typeof detail.message === 'string' ? detail.message : 'O Hub não concluiu a solicitação.';
      const retry = response.status === 429 ? retryDeadline(response.headers.get('Retry-After')) ?? Date.now() + 60000 : null;
      if (retry) this.retryAt = retry;
      if (response.status === 401 && epoch === this.epoch) { this.setSession(null); this.onUnauthorized?.(); }
      throw new ApiError(response.status, code, message, retry);
    }
    if (epoch !== this.epoch) throw new DOMException('Sessão alterada', 'AbortError');
    return value as T;
  }
}
export const api = new ApiClient(import.meta.env?.VITE_HUB_API_URL || '');
