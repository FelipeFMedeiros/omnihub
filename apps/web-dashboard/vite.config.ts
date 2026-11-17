import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { readFileSync } from 'node:fs';

export default defineConfig({
  server: { proxy: { '/api': 'http://localhost:3000' } },
  build: { sourcemap: false },
  plugins: [
    { name: 'omnihub-theme-bootstrap', transformIndexHtml: () => [{ tag: 'script', children: readFileSync(new URL('../../packages/ui/src/theme-init.js', import.meta.url), 'utf8'), injectTo: 'head-prepend' }] },
    react(), tailwind(),
  ],
});
