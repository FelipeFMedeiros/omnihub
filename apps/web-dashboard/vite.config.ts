import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { readFileSync } from 'node:fs';

export default defineConfig({
  plugins: [
    { name: 'omnihub-theme-bootstrap', transformIndexHtml: () => [{ tag: 'script', children: readFileSync(new URL(import.meta.resolve('@omnihub/ui/theme-init.js')), 'utf8'), injectTo: 'head-prepend' }] },
    react(), tailwind(),
  ],
});
