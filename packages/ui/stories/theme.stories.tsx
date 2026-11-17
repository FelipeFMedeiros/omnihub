import type { Meta, StoryObj } from '@storybook/react-vite';
import { Card, useTheme } from '../src';
import { DocPage, Usage } from './docs';
const meta = { title: 'Fundamentos/Tema', id: 'fundamentos-tema' } satisfies Meta;
export default meta;
function ThemeDemo() {
  const { preference } = useTheme();
  return <DocPage category="Fundamentos" title="O tema acompanha você." lead="Escolha Sistema, Claro ou Escuro no controle acima. As setas percorrem as opções; a escolha é salva neste navegador."><Card title="Preferência explícita"><p role="status">Preferência selecionada: {preference === 'system' ? 'Sistema' : preference === 'dark' ? 'Escuro' : 'Claro'}</p><p className="oh-hint">Sistema acompanha a aparência do dispositivo. O bootstrap aplica a escolha antes da primeira pintura. O mesmo ThemeSelect atende o acesso, o shell e o catálogo.</p></Card><Usage>{`<ThemeProvider><ThemeSelect /></ThemeProvider>`}</Usage></DocPage>;
}
export const Interativo: StoryObj<typeof meta> = { render: () => <ThemeDemo /> };
