import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));

/**
 * Lean public visitor SPA → custom_components/hacls/www/public/
 * Built separately from the Designer (`HACLS_BUILD=1 yarn build`).
 */
export default defineConfig({
  root,
  base: './',
  plugins: [vue()],
  build: {
    outDir: path.resolve(root, '../../custom_components/hacls/www/public'),
    emptyOutDir: true,
    chunkSizeWarningLimit: 600,
  },
});
