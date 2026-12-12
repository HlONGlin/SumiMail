import { defineConfig } from 'vite';

export default defineConfig({
  root: 'web',
  build: { outDir: '../public', emptyOutDir: true, target: 'es2022', modulePreload: { polyfill: false } },
});
