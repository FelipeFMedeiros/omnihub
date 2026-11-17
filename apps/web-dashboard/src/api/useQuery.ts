import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './client';

export function useQuery<T>(path: string | null, pollMs = 0) {
  const [version, setVersion] = useState(0);
  const [state, setState] = useState<{ key: string | null; data?: T; error?: unknown; busy: boolean; updatedAt?: number }>({ key: path, busy: true });
  const [now, setNow] = useState(Date.now());
  const sequence = useRef(0);
  const reload = useCallback(() => setVersion(v => v + 1), []);
  useEffect(() => {
    if (!path) { setState({ key: path, busy: false }); return; }
    let controller: AbortController | undefined;
    let running = false;
    let disposed = false;
    const run = async () => {
      if (running || disposed) return;
      running = true;
      controller = new AbortController();
      const current = ++sequence.current;
      setState(s => ({ ...(s.key === path ? s : { key: path }), busy: true }));
      try {
        const data = await api.get<T>(path, controller.signal);
        if (!disposed && sequence.current === current) setState({ key: path, data, busy: false, updatedAt: Date.now() });
      } catch (error) {
        if (!disposed && sequence.current === current && !(error instanceof DOMException && error.name === 'AbortError')) setState(s => ({ ...s, error, busy: false }));
      } finally { running = false; }
    };
    void run();
    const tick = () => { setNow(Date.now()); if (!document.hidden && navigator.onLine && pollMs) void run(); };
    const timer = window.setInterval(tick, pollMs || 30000);
    const wake = () => { if (!document.hidden && navigator.onLine && pollMs) void run(); };
    document.addEventListener('visibilitychange', wake); window.addEventListener('online', wake);
    return () => { disposed = true; sequence.current++; controller?.abort(); clearInterval(timer); document.removeEventListener('visibilitychange', wake); window.removeEventListener('online', wake); };
  }, [path, version, pollMs]);
  const matching = state.key === path;
  return { data: matching ? state.data : undefined, error: matching ? state.error : undefined, busy: matching ? state.busy : true,
    updatedAt: matching ? state.updatedAt : undefined, stale: matching && !!state.updatedAt && (now - state.updatedAt > Math.max(pollMs * 3, 90000) || !!state.error), reload };
}
