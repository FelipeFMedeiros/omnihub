import { useRef, useState, type FormEvent } from 'react';
import { Link as RouterLink, Navigate, useLocation } from 'react-router-dom';
import { Alert, Button, Card, Field, Input, Logo, ThemeSelect } from '@omnihub/ui';
import { ArrowRight, ShieldCheck } from 'lucide-react';
import { api, errorText } from '../api/client';
import type { Account as AccountContract } from '../api/contracts';
import { useSession } from '../auth';
import { TurnstileWidget } from '../components/TurnstileWidget';
import { validateAccount, type AccountFields } from './account-validation';

export function Account({ register = false }: { register?: boolean }) {
  const session = useSession(), location = useLocation();
  const [token, setToken] = useState<string | null>(null), [epoch, setEpoch] = useState(0), [busy, setBusy] = useState(false), [error, setError] = useState<unknown>();
  const action = register ? 'register' : 'login';
  const formRef = useRef<HTMLFormElement>(null);
  const [values, setValues] = useState<AccountFields>({ name: '', email: '', password: '' });
  const [touched, setTouched] = useState<Partial<Record<keyof AccountFields, boolean>>>({});
  const errors = validateAccount(values, register), valid = Object.keys(errors).length === 0;
  const syncValues = () => {
    if (!formRef.current) return;
    const data = new FormData(formRef.current);
    setValues({ name: String(data.get('name') ?? ''), email: String(data.get('email') ?? ''), password: String(data.get('password') ?? '') });
  };
  const blur = (field: keyof AccountFields) => { syncValues(); setTouched(v => ({ ...v, [field]: true })); };
  const passwordError = touched.password ? errors.password : undefined;
  const blockedReason = busy
    ? 'Enviando com segurança…'
    : !valid
      ? 'Preencha os campos acima para continuar.'
      : !token
        ? 'Conclua a verificação de segurança.'
        : '';
  const next = typeof location.state?.next === 'string' && /^\/(overview|inventory|inspector|connections)([/?]|$)/.test(location.state.next) ? location.state.next as string : '/overview';
  if (session.account) return <Navigate to={next} replace />;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!token || busy) return;
    const form = new FormData(event.currentTarget), challenge = token;
    const current = { name: String(form.get('name') ?? ''), email: String(form.get('email') ?? ''), password: String(form.get('password') ?? '') };
    if (Object.keys(validateAccount(current, register)).length) { setValues(current); setTouched({ name: true, email: true, password: true }); return; }
    setToken(null); setBusy(true); setError(undefined);
    try {
      const account = await api.post<AccountContract>(`/api/auth/${action}`, { email: form.get('email'), password: form.get('password'), ...(register ? { name: form.get('name') } : {}), turnstileToken: challenge });
      session.accept(account);
    } catch (e) { setError(e); } finally { setBusy(false); setEpoch(v => v + 1); }
  }
  return <main className="auth-layout"><section className="auth-intro"><Logo /><div><p className="oh-overline">Sua operação, em sintonia</p><h1>Diferentes canais.<br />Uma visão consistente.</h1><p>Acompanhe seus pedidos, proteja o estoque e entenda cada etapa entre a loja e o ERP.</p></div><p className="intro-foot"><ShieldCheck aria-hidden="true" />Acesso seguro ao seu negócio</p></section><section className="auth-pane"><div className="auth-form"><div className="auth-theme"><ThemeSelect /></div><Card title={register ? 'Crie sua conta' : 'Bem-vindo de volta'} description={register ? 'Seu negócio começa vazio. Depois, conecte suas lojas e vincule os produtos.' : 'Entre para acompanhar sua operação no Omnihub.'}>
    <form ref={formRef} className="stack auth-fields" noValidate onInput={syncValues} onChange={syncValues} onFocusCapture={syncValues} onAnimationStart={syncValues} onSubmit={submit}>{session.expired && <Alert title="Entre para continuar" tone="warning">Sua sessão não está ativa. Os dados privados foram removidos desta tela.</Alert>}{error != null && <Alert title={register ? 'Cadastro não concluído' : 'Entrada não concluída'} tone="danger">{errorText(error)}</Alert>}
      {register && <Field label="Seu nome" required error={touched.name ? errors.name : undefined}><Input name="name" autoComplete="name" required maxLength={120} onBlur={() => blur('name')} /></Field>}
      <Field label="E-mail" required error={touched.email ? errors.email : undefined}><Input type="email" name="email" autoComplete="username" required maxLength={254} onBlur={() => blur('email')} autoCapitalize="none" spellCheck={false} /></Field>
      <Field label="Senha" hint={register && !passwordError ? 'Use de 12 a 128 caracteres.' : undefined} error={passwordError} required><Input type="password" name="password" autoComplete={register ? 'new-password' : 'current-password'} required minLength={register ? 12 : 1} maxLength={128} onBlur={() => blur('password')} /></Field>
      <TurnstileWidget key={`${action}-${epoch}`} action={action} onToken={setToken} />
      <div className="submit-block"><Button type="submit" loading={busy} disabled={!valid || !token} aria-describedby={blockedReason ? 'submit-reason' : undefined}>{register ? 'Criar conta' : 'Entrar'}<ArrowRight size={18} aria-hidden="true" /></Button><p id="submit-reason" className="oh-hint submit-reason" aria-live="polite">{blockedReason}</p></div>
      <p className="auth-switch">{register ? 'Já tem uma conta? ' : 'Primeiro acesso? '}<RouterLink to={register ? '/login' : '/register'} state={{ next }}>{register ? 'Entrar' : 'Criar conta'}</RouterLink></p>
    </form></Card></div></section></main>;
}
