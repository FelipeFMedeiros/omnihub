import { useEffect, useRef, useState } from 'react';
import { Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { Activity, Boxes, Cable, LogOut, Workflow } from 'lucide-react';
import { Alert, AppShell, Button, ErrorState } from '@omnihub/ui';
import { useSession } from './auth';
import { errorText, sessionErrorTitle } from './api/client';
import { Account } from './pages/Account';
import { DashboardOverview } from './pages/DashboardOverview';
import { InventoryControl } from './pages/InventoryControl';
import { CompilerPipelineInspector } from './pages/CompilerPipelineInspector';
import { Connections } from './pages/Connections';

const items = [{ id: '/overview', label: 'Visão geral', icon: <Activity size={19} aria-hidden="true" /> }, { id: '/inventory', label: 'Estoque', icon: <Boxes size={19} aria-hidden="true" /> }, { id: '/inspector', label: 'Inspetor', icon: <Workflow size={19} aria-hidden="true" /> }, { id: '/connections', label: 'Conexões', icon: <Cable size={19} aria-hidden="true" /> }];
export function App() {
  const session = useSession(), location = useLocation(), navigate = useNavigate();
  const [logoutError, setLogoutError] = useState<unknown>(), [busy, setBusy] = useState(false);
  const previousPath = useRef(location.pathname);
  useEffect(() => {
    document.title = `${items.find(i => i.id === location.pathname)?.label ?? (location.pathname === '/register' ? 'Cadastro' : 'Entrar')} · Omnihub`;
    if (previousPath.current !== location.pathname) { const main = document.getElementById('oh-main-content'); main?.focus({ preventScroll: true }); main?.scrollTo(0, 0); window.scrollTo(0, 0); previousPath.current = location.pathname; }
  }, [location.pathname]);
  if (session.loading) return <main className="center"><p role="status">Consultando sessão…</p></main>;
  if (session.error) return <main className="center"><ErrorState headingLevel={1} title={sessionErrorTitle(session.error)} description={errorText(session.error)} onRetry={session.refresh} /></main>;
  if (!session.account) return <Routes><Route path="/login" element={<Account key="login" />} /><Route path="/register" element={<Account key="register" register />} /><Route path="*" element={<Navigate to="/login" replace state={{ next: location.pathname + location.search }} />} /></Routes>;
  const logout = async () => { setBusy(true); setLogoutError(undefined); try { await session.logout(); } catch (e) { setLogoutError(e); } finally { setBusy(false); } };
  const accountFooter = <div className="account-context"><span className="oh-overline">Seu negócio</span><strong>{session.account.workspace.name}</strong><span className="muted account-name">{session.account.user.name}</span><Button variant="ghost" loading={busy} onClick={logout}><LogOut size={17} aria-hidden="true" />{busy ? 'Saindo…' : 'Sair'}</Button>{logoutError != null && <Alert title="Saída não concluída" tone="danger">{errorText(logoutError)}</Alert>}</div>;
  return <AppShell items={items} activeItem={location.pathname} onNavigate={navigate} title="Central de operações" sidebarFooter={accountFooter}>
    <Routes><Route path="/overview" element={<DashboardOverview />} /><Route path="/inventory" element={<InventoryControl />} /><Route path="/inspector" element={<CompilerPipelineInspector />} /><Route path="/connections" element={<Connections />} /><Route path="*" element={<Navigate to="/overview" replace />} /></Routes>
  </AppShell>;
}
