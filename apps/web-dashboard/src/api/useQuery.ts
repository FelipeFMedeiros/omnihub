import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './client';

/** retainKey groups refresh URLs for the same data scope, never other filters/accounts. */
export function useQuery<T>(path: string | null, pollMs = 0, retainKey?: string) {
  const [version, setVersion] = useState(0);
  const [state, setState] = useState<{ key: string | null; retainKey?: string; data?: T; error?: unknown; busy: boolean; updatedAt?: number }>({ key: path, retainKey, busy: !!path });
  const [now, setNow] = useState(Date.now());
  const sequence = useRef(0);
  const reload = useCallback(() => setVersion(v => v + 1), []);
  useEffect(() => {
    if (!path) { setState({ key: path, retainKey, busy: false }); return; }
    let controller: AbortController | undefined;
    let running = false;
    let disposed = false;
    let lastSuccessAt = 0;
    const run = async () => {
      if (running || disposed) return;
      running = true;
      controller = new AbortController();
      const current = ++sequence.current;
      setState(s => {
        const keep = s.retainKey === retainKey && (s.key === path || retainKey !== undefined);
        return { key: path, retainKey, data: keep ? s.data : undefined,
          error: keep ? s.error : undefined, updatedAt: keep ? s.updatedAt : undefined, busy: true };
      });
      try {
        const data = await api.get<T>(path, controller.signal);
        if (!disposed && sequence.current === current) {
          lastSuccessAt = Date.now();
          setState({ key: path, retainKey, data, busy: false, updatedAt: lastSuccessAt });
        }
      } catch (error) {
        if (!disposed && sequence.current === current && !(error instanceof DOMException && error.name === 'AbortError')) setState(s => ({ ...s, error, busy: false }));
      } finally { running = false; }
    };
    void run();
    const tick = () => { setNow(Date.now()); if (!document.hidden && navigator.onLine && pollMs) void run(); };
    const timer = window.setInterval(tick, pollMs || 30000);
    const wake = () => {
      if (document.hidden || !navigator.onLine) return;
      if (pollMs || (lastSuccessAt > 0 && Date.now() - lastSuccessAt > 15000)) void run();
    };
    document.addEventListener('visibilitychange', wake); window.addEventListener('online', wake);
    return () => { disposed = true; sequence.current++; controller?.abort(); clearInterval(timer); document.removeEventListener('visibilitychange', wake); window.removeEventListener('online', wake); };
  }, [path, version, pollMs, retainKey]);
  const matching = state.key === path && state.retainKey === retainKey;
  const visible = !!path && state.retainKey === retainKey && (matching || retainKey !== undefined);
  const pollStale = pollMs > 0 && !!state.updatedAt && (now - state.updatedAt > Math.max(pollMs * 3, 90000));
  return { data: visible ? state.data : undefined, error: visible ? state.error : undefined, busy: matching ? state.busy : !!path,
    updatedAt: visible ? state.updatedAt : undefined, stale: visible && !!state.updatedAt && (pollStale || !!state.error), reload };
}
