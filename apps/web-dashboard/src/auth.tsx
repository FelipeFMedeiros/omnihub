import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from './api/client';
import type { Account } from './api/contracts';

interface SessionState { account: Account | null; loading: boolean; expired: boolean; error: unknown; accept: (account: Account) => void; logout: () => Promise<void>; refresh: () => void }
const SessionContext = createContext<SessionState | null>(null);
export function SessionProvider({ children }: { children: ReactNode }) {
  const [account, setAccount] = useState<Account | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>();
  const [expired, setExpired] = useState(false);
  const [version, setVersion] = useState(0);
  const hadSession = useRef(false);
  useEffect(() => {
    api.onUnauthorized = () => { setAccount(null); setExpired(hadSession.current); hadSession.current = false; setLoading(false); };
    return () => { api.onUnauthorized = undefined; };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setError(undefined);
    api.get<Account>('/api/auth/session', controller.signal).then(a => { api.setSession(a.csrfToken); hadSession.current = true; setAccount(a); setExpired(false); }).catch(e => {
      if (e?.name !== 'AbortError' && e?.status !== 401) setError(e);
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [version]);
  useEffect(() => {
    if (!account) return;
    const expire = () => { api.setSession(null); hadSession.current = false; setAccount(null); setExpired(true); };
    const timer = window.setTimeout(expire, Math.max(0, Date.parse(account.expiresAt) - Date.now()));
    return () => clearTimeout(timer);
  }, [account]);
  const accept = (a: Account) => { api.setSession(a.csrfToken); hadSession.current = true; setAccount(a); setExpired(false); setError(undefined); };
  const logout = async () => { await api.post<void>('/api/auth/logout'); api.setSession(null); hadSession.current = false; setAccount(null); setExpired(false); };
  return <SessionContext.Provider value={{ account, loading, expired, error, accept, logout, refresh: () => setVersion(v => v + 1) }}>{children}</SessionContext.Provider>;
}
export function useSession() { const session = useContext(SessionContext); if (!session) throw new Error('SessionProvider ausente.'); return session; }
