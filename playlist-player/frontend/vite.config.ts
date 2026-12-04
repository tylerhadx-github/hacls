import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

export default defineConfig({
  plugins: [vue()],
  server: {
    port: 5174,
    proxy: {
      '/api': {
        target: 'http://localhost:5000',
        changeOrigin: true
      }
    }
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    chunkSizeWarningLimit: 1000, // three-vendor is ~0.7 MB minified by design
    rollupOptions: {
      output: {
        // Keep three.js (large, rarely changes) out of the main bundle.
        manualChunks(id: string) {
          if (id.includes('node_modules/three/') || id.includes('node_modules/three\\')) {
            return 'three-vendor'
          }
        }
      }
    }
  }
})

