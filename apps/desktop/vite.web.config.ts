import {copyFileSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import {defineConfig} from 'vite';

const root = path.dirname(fileURLToPath(import.meta.url));
const appVersion = (
  JSON.parse(readFileSync(path.resolve(root, 'package.json'), 'utf8')) as {
    version?: string;
  }
).version;

/**
 * The web client: the desktop renderer built for a browser, talking to its host over HTTP (`src/web.tsx`). A cloud host
 * serves `out/web` when started with `N8N_LOOP_WEB_DIR` pointing at it; the desktop app ships it, and serves it to
 * phones when mobile access is on (Settings → Mobile).
 */
export default defineConfig({
  root: path.resolve(root, 'src/renderer'),
  // The home-screen icons and manifest, which only the web client needs.
  publicDir: path.resolve(root, 'src/renderer/public-web'),
  base: '/',
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
  },
  resolve: {
    alias: {'@': path.resolve(root, 'src/renderer/src')},
  },
  plugins: [
    react(),
    tailwindcss(),
    {
      name: 'copy-third-party-notices',
      writeBundle({dir}) {
        copyFileSync(
          path.resolve(root, '../../THIRD_PARTY_NOTICES.txt'),
          path.resolve(dir ?? 'out/web', 'THIRD_PARTY_NOTICES.txt'),
        );
      },
    },
  ],
  build: {
    outDir: path.resolve(root, 'out/web'),
    emptyOutDir: true,
    minify: true,
    sourcemap: true,
    rollupOptions: {
      input: path.resolve(root, 'src/renderer/web.html'),
    },
  },
});
