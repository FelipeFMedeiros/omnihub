import { useRef, useState, type FormEvent } from 'react';
import { Alert, Button, Dialog, Field, Input, useToast } from '@omnihub/ui';
import { ArrowRight, FlaskConical, Store } from 'lucide-react';
import { api, errorText } from '../api/client';
import type { Mode } from '../api/contracts';
import { useSession } from '../auth';
import { TurnstileWidget } from './TurnstileWidget';

export function AddShopDialog({ close, created }: { close: () => void; created: () => void }) {
  const { account } = useSession(), toast = useToast();
  const opener = useRef(document.activeElement as HTMLElement | null);
  const [name, setName] = useState(''), [touched, setTouched] = useState(false), [mode, setMode] = useState<Mode>('LOCAL_FIXTURE');
  const [token, setToken] = useState<string | null>(null), [epoch, setEpoch] = useState(0), [busy, setBusy] = useState(false), [error, setError] = useState<unknown>();
  const valid = name.trim().normalize('NFC').length > 0 && name.trim().normalize('NFC').length <= 120;
  const local = mode === 'LOCAL_FIXTURE';
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setTouched(true); if (!valid || !token || busy) return;
    const challenge = token; setToken(null); setBusy(true); setError(undefined);
    try {
      await api.post('/api/v1/connections', { name: name.trim(), platform: 'MERCADO_LIVRE', transportMode: mode }, challenge);
      toast({ title: local ? 'Loja simulada criada' : 'Conexão de teste criada', description: local ? 'Vincule os anúncios em Estoque antes de simular um pedido.' : 'Autorize o vendedor na página Conexões para continuar.', tone: 'success' });
      created(); close();
    } catch (e) { setError(e); } finally { setBusy(false); setEpoch(v => v + 1); }
  }
  return <Dialog open dismissDisabled={busy} onOpenChange={open => { if (!open && !busy) close(); }} onCloseAutoFocus={event => { if (opener.current?.isConnected) { event.preventDefault(); opener.current.focus(); } }} title="Adicionar loja Mercado Livre" description="Dê um nome à loja e escolha como deseja experimentar o fluxo.">
    <form className="stack" noValidate onSubmit={submit}>
      <Field label="Nome da loja" required hint="Um nome para identificar esta loja no seu negócio." error={touched && !valid ? 'Informe um nome com até 120 caracteres.' : undefined}><Input name="name" required maxLength={120} value={name} onChange={event => setName(event.target.value)} onBlur={() => setTouched(true)} placeholder="Ex.: Loja principal" disabled={busy} /></Field>
      <fieldset className="environment-options" disabled={busy} aria-describedby="environment-hint"><legend className="oh-label">Como você quer começar?</legend>{([
        { value: 'LOCAL_FIXTURE', title: 'Simular uma loja', description: 'Experimente com dados sintéticos, sem acessar uma API externa.', Icon: FlaskConical },
        { value: 'OFFICIAL_TEST_USER', title: 'Conectar vendedor de teste', description: 'Use a API oficial Mercado Livre com um vendedor de teste MLB.', Icon: Store },
      ] as const).map(({ value, title, description, Icon }) => <label className="environment-option" key={value}><input type="radio" name="transportMode" value={value} checked={mode === value} onChange={() => setMode(value)} /><Icon size={22} aria-hidden="true" /><span><strong>{title}</strong><span>{description}</span></span></label>)}</fieldset>
      <p className="environment-hint oh-hint" id="environment-hint">{local ? 'A simulação percorre o pipeline local real, incluindo reserva de estoque e Mock ERP. Depois de criar, vincule os anúncios aos produtos em Estoque.' : 'Depois de criar a conexão, autorize o vendedor no Mercado Livre. A autorização precisa estar habilitada pelo operador. Produtos e saldos não são importados automaticamente.'}</p>
      {error != null && <Alert title="Loja não adicionada" tone="danger">{errorText(error)}</Alert>}
      {account && <TurnstileWidget key={epoch} action="domain_mutation" cdata={account.csrfToken} onToken={setToken} />}
      <p className="oh-hint" id="shop-submit-reason" aria-live="polite">{busy ? 'Criando sua conexão…' : !valid ? 'Informe o nome da loja para continuar.' : !token ? 'Conclua a verificação de segurança para continuar.' : 'A criação não importa produtos nem saldos.'}</p>
      <div className="actions dialog-actions"><Button variant="secondary" onClick={close} disabled={busy}>Cancelar</Button><Button type="submit" disabled={!valid || !token} loading={busy} aria-describedby="shop-submit-reason">{local ? 'Criar loja simulada' : 'Preparar conexão de teste'}<ArrowRight size={16} aria-hidden="true" /></Button></div>
    </form>
  </Dialog>;
}
