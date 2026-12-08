import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const designerSrc = path.resolve(root, '../src');

/**
 * Public visitor SPA → custom_components/hacls/www/public/
 * Includes the view-only 3D house (shared designer house services + three).
 * Built separately from the Designer (`yarn build:public`).
 */
export default defineConfig({
  root,
  base: './',
  plugins: [vue()],
  resolve: {
    alias: {
      '@designer': designerSrc,
    },
  },
  build: {
    outDir: path.resolve(root, '../../custom_components/hacls/www/public'),
    emptyOutDir: true,
    chunkSizeWarningLimit: 1000,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/three')) return 'three-vendor';
        },
      },
    },
  },
});
