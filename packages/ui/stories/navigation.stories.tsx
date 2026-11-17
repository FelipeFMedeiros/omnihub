import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { Boxes, ChartNoAxesCombined, LogOut, Workflow } from 'lucide-react';
import { AppShell, Breadcrumb, Button, Card, Pagination, Tabs } from '../src';
import { DocPage, Usage } from './docs';

function NavigationDemo() {
  const [area, setArea] = useState('overview'); const [page, setPage] = useState(0);
  return <DocPage category="Navegação" title="Sempre saiba onde você está." lead="A estrutura acompanha o tamanho da tela. A mesma navegação lateral se torna um menu recolhível no celular."><AppShell activeItem={area} onNavigate={setArea} items={[{ id:'overview',label:'Visão geral',icon:<ChartNoAxesCombined size={18} aria-hidden="true" /> },{ id:'inventory',label:'Estoque',icon:<Boxes size={18} aria-hidden="true" /> },{ id:'pipeline',label:'Fluxo de pedidos',icon:<Workflow size={18} aria-hidden="true" /> }]}>
    <div className="catalog-stack"><Breadcrumb items={[{ label:'Operação',href:'#oh-main-content' },{ label:area === 'inventory' ? 'Estoque' : area === 'pipeline' ? 'Fluxo de pedidos' : 'Visão geral' }]} /><Card title="Uma estrutura compartilhada" description="Selecione uma área no menu para atualizar a localização."><Tabs label="Detalhes de navegação" items={[{ id:'summary',label:'Resumo',content:<p>A localização atual é indicada no menu e no breadcrumb.</p> },{ id:'history',label:'Histórico',content:<p>Abas podem ser percorridas com as setas do teclado.</p> },{ id:'future',label:'Indisponível',disabled:true,content:null }]} /><Pagination hasPrevious={page>0} hasNext={page<2} label={`Conjunto ilustrativo ${page+1}`} onPrevious={() => setPage(value => value-1)} onNext={() => setPage(value => value+1)} /></Card></div>
  </AppShell><Usage>{`<Pagination hasPrevious={offset > 0} hasNext={hasMore}\n  onPrevious={previous} onNext={next} label="Produtos" />`}</Usage></DocPage>;
}
const meta = { title: 'Navegação/Shell, abas e paginação', id: 'navegacao' } satisfies Meta;
export default meta;
export const Estrutura: StoryObj<typeof meta> = { name: 'Estrutura interativa', render: () => <NavigationDemo /> };
function IndependentPagination() {
  const [products, setProducts] = useState(0), [mappings, setMappings] = useState(0);
  return <DocPage category="Navegação" title="Listas com navegação independente" lead="Dados ilustrativos. Nomeie cada navegação para distinguir as listas com leitor de tela."><Card title="Produtos ilustrativos"><Pagination navigationLabel="Paginação de produtos" label={`Conjunto ${products + 1}`} hasPrevious={products > 0} hasNext={products < 2} onPrevious={() => setProducts(p => p - 1)} onNext={() => setProducts(p => p + 1)} /></Card><Card title="Vínculos ilustrativos"><Pagination navigationLabel="Paginação de vínculos" label={`Conjunto ${mappings + 1}`} hasPrevious={mappings > 0} hasNext={mappings < 2} onPrevious={() => setMappings(p => p - 1)} onNext={() => setMappings(p => p + 1)} /></Card></DocPage>;
}
export const PaginacoesIndependentes: StoryObj<typeof meta> = { name: 'Paginações independentes', render: () => <IndependentPagination /> };
function FooterDemo() {
  const [busy, setBusy] = useState(false), [complete, setComplete] = useState(false);
  return <AppShell items={[{id:'overview', label:'Visão geral', icon:<ChartNoAxesCombined size={18} aria-hidden="true" />}]} activeItem="overview" onNavigate={() => {}} sidebarFooter={<div className="oh-stack"><strong>Negócio ilustrativo</strong><span className="oh-hint">Conta sintética do catálogo</span><Button variant="ghost" loading={busy} onClick={() => { setBusy(true); setTimeout(() => { setBusy(false); setComplete(true); }, 500); }}><LogOut size={16} aria-hidden="true" />Sair do exemplo</Button>{complete && <p role="status">Saída demonstrada; nenhuma sessão real foi alterada.</p>}</div>}><Card title="Contexto na navegação"><p>Abra o menu no celular para acessar o mesmo rodapé. O slot recebe conteúdo e ações da aplicação, sem importar conta ou transporte HTTP no pacote UI.</p></Card></AppShell>;
}
export const Rodape: StoryObj<typeof meta> = { name: 'Rodapé de conta ilustrativa', render: () => <FooterDemo /> };
