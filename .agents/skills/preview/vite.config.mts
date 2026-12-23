// Builds a static preview of desktop renderer components with the app's own aliases, React and Tailwind setup.
// Copy next to a preview's `src/` folder (index.html + main.tsx) and build from apps/desktop:
//   pnpm exec vite build --config <preview-dir>/vite.config.mts
// The output goes to <preview-dir>/out, ready for show_page.
import {createRequire} from 'node:module';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
// Pages live in .n8n-loop/pages/<thread>/<name>, four levels below the repository root.
const desktop = path.resolve(here, '../../../../apps/desktop');
// The plugins are the desktop app's dependencies, so they resolve from there.
const require = createRequire(path.join(desktop, 'package.json'));
const load = async (name: string) =>
  (await import(pathToFileURL(require.resolve(name)).href)).default;

const tailwindcss = await load('@tailwindcss/vite');
const react = await load('@vitejs/plugin-react');
const {defineConfig} = await import(
  pathToFileURL(require.resolve('vite')).href
);

// PREVIEW_OUT must be a plain "out" or "out-*" folder name, because the build empties it first.
const previewOutDir = () => {
  const name = process.env.PREVIEW_OUT ?? 'out';
  if (!/^out(-[\w.-]+)?$/.test(name))
    throw new Error(
      `PREVIEW_OUT must be "out" or start with "out-" (got "${name}"); the build empties that folder.`,
    );

  return path.join(here, name);
};

export default defineConfig({
  root: path.join(here, 'src'),
  base: './',
  resolve: {
    alias: {
      '@': path.join(desktop, 'src/renderer/src'),
      '@shared': path.join(desktop, '../../packages/protocol/src/host-api'),
    },
  },
  plugins: [
    {
      // Tailwind scans for classes from Vite's root, which here is a git-ignored preview folder, so it would find none
      // and the build would have no utilities. Point it at the renderer's components and the preview's own files.
      name: 'tailwind-sources',
      enforce: 'pre',
      transform(code: string, id: string) {
        if (!id.split('?')[0]!.endsWith('/renderer/src/styles/index.css'))
          return null;
        const sources = [
          path.join(desktop, 'src/renderer/src'),
          path.join(here, 'src'),
        ];

        return `${code}\n${sources.map(s => `@source ${JSON.stringify(s)};`).join('\n')}\n`;
      },
    },
    {
      // Packages imported from the preview's own files resolve as if from the renderer, where they're installed.
      name: 'resolve-from-desktop',
      enforce: 'pre',
      resolveId(id: string, importer: string | undefined, options: object) {
        if (!importer?.startsWith(here) || /^[./]|^@\/|^@shared|^\0/.test(id))
          return null;

        return this.resolve(
          id,
          path.join(desktop, 'src/renderer/src/main.tsx'),
          {...options, skipSelf: true},
        );
      },
    },
    {
      // Optional: PREVIEW_STRIP=<file suffix>:<regex> removes matching lines from one real source file, so a build
      // shows the UI without a change. Builds the "before" of a before/after pair from the working tree.
      name: 'strip-for-before',
      enforce: 'pre',
      transform(code: string, id: string) {
        const [suffix, pattern] = (process.env.PREVIEW_STRIP ?? '').split(
          /:(.*)/s,
        );

        if (!suffix || !pattern || !id.split('?')[0]!.endsWith(suffix))
          return null;

        return code.replace(new RegExp(pattern, 'gm'), '');
      },
    },
    react(),
    tailwindcss(),
  ],
  build: {
    // PREVIEW_OUT names another output folder, so one source can be built twice (see "Before and after" in SKILL.md).
    outDir: previewOutDir(),
    emptyOutDir: true,
    chunkSizeWarningLimit: 10_000,
  },
});
