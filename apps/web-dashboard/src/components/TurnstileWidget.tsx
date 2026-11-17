import { useEffect, useRef, useState } from 'react';
import { Button, useTheme } from '@omnihub/ui';

interface Turnstile { render: (element: HTMLElement, options: Record<string, unknown>) => string; remove: (id: string) => void }
declare global { interface Window { turnstile?: Turnstile } }

/** Script is declarative in index.html; no token survives a form submission/remount. */
export function TurnstileWidget({ action, cdata, onToken }: { action: 'login' | 'register' | 'domain_mutation'; cdata?: string; onToken: (token: string | null) => void }) {
  const container = useRef<HTMLDivElement>(null);
  const callback = useRef(onToken); callback.current = onToken;
  const { preference } = useTheme();
  const [error, setError] = useState(false);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let widget: string | undefined, stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const begin = Date.now();
    callback.current(null); setError(false);
    const render = () => {
      if (stopped) return;
      if (!import.meta.env.VITE_TURNSTILE_SITE_KEY || Date.now() - begin > 20000) { setError(true); return; }
      if (!window.turnstile || !container.current) { timer = setTimeout(render, 100); return; }
      try {
        widget = window.turnstile.render(container.current, { sitekey: import.meta.env.VITE_TURNSTILE_SITE_KEY, action, ...(cdata ? { cData: cdata } : {}),
          theme: preference === 'system' ? 'auto' : preference, language: 'pt-br', size: 'flexible',
          callback: (token: string) => { if (!stopped) { setError(false); callback.current(token); } },
          'expired-callback': () => callback.current(null),
          'error-callback': () => { callback.current(null); setError(true); },
          'timeout-callback': () => { callback.current(null); setError(true); },
        });
      } catch { setError(true); }
    };
    render();
    return () => { stopped = true; clearTimeout(timer); if (widget !== undefined) window.turnstile?.remove(widget); };
  }, [action, cdata, preference, version]);
  return <div className="challenge"><div ref={container} />{error && <div role="alert"><p>Verificação de segurança indisponível. Confira sua conexão.</p><Button variant="secondary" onClick={() => setVersion(v => v + 1)}>Renovar verificação</Button></div>}</div>;
}
