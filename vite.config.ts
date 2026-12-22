import {defineConfig} from 'vite';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';

const root = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root,
  base: './',
  build: {
    rollupOptions: {
      input: {
        main: resolve(root, 'index.html'),
        desktop: resolve(root, 'desktop.html'),
      },
    },
    outDir: resolve(root, 'dist/web'),
    emptyOutDir: true,
    target: 'chrome128',
    sourcemap: false,
    assetsInlineLimit: 0,
  },
  server: {
    host: '127.0.0.1',
    port: 5174,
    strictPort: true,
    fs: {allow: [root]},
  },
});
