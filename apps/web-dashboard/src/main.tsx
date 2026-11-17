import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { ThemeProvider, ToastProvider } from '@omnihub/ui';
import '@omnihub/ui/styles.css';
import './styles.css';
import { SessionProvider } from './auth';
import { App } from './App';

createRoot(document.getElementById('root')!).render(<StrictMode><ThemeProvider><ToastProvider><BrowserRouter><SessionProvider><App /></SessionProvider></BrowserRouter></ToastProvider></ThemeProvider></StrictMode>);
