/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

function apiModeMarker(): Plugin {
  return {
    name: 'subweb-api-mode-marker',
    generateBundle() {
      const mode = process.env.VITE_API_MODE === 'remote' ? 'remote' : 'mock';
      this.emitFile({ type: 'asset', fileName: '.subweb-api-mode', source: `${mode}\n` });
    },
  };
}

export default defineConfig({
  plugins: [react(), apiModeMarker()],
  worker: { format: 'es' },
  server: {
    port: 5173,
    host: '127.0.0.1',
    proxy: {
      '/api': 'http://127.0.0.1:8080',
      '/health': 'http://127.0.0.1:8080',
      '/ws': { target: 'ws://127.0.0.1:8080', ws: true },
    },
  },
  preview: {
    port: 4173,
    host: '127.0.0.1',
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./vitest.setup.ts'],
    include: ['src/**/*.test.{ts,tsx}', 'tests/unit/**/*.test.{ts,tsx}'],
    css: false,
  },
});
