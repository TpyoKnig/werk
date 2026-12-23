// Builds a frozen copy of the app into .stable/ and launches it. The copy keeps running while the
// agent edits the source, unlike `dev`, which relaunches on every main/preload change.
import {spawn, spawnSync} from 'node:child_process';
import {mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const stable = join(root, '.stable');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

if (!process.argv.includes('--no-build')) {
  rmSync(stable, {recursive: true, force: true});
  mkdirSync(stable, {recursive: true});
  const build = spawnSync(
    'npx',
    ['electron-vite', 'build', '--outDir', join(stable, 'out')],
    {
      cwd: root,
      stdio: 'inherit',
    },
  );

  if (build.status !== 0) process.exit(build.status ?? 1);
  // What phones load with mobile access on.
  const web = spawnSync(
    'npx',
    [
      'vite',
      'build',
      '-c',
      'vite.web.config.ts',
      '--outDir',
      join(stable, 'out', 'web'),
    ],
    {cwd: root, stdio: 'inherit'},
  );

  if (web.status !== 0) process.exit(web.status ?? 1);
  // productName decides the userData directory, so the snapshot shares data with installed builds.
  writeFileSync(
    join(stable, 'package.json'),
    JSON.stringify({
      name: pkg.name,
      productName: pkg.productName,
      version: pkg.version,
      main: './out/main/index.js',
    }),
  );
}

const electron = createRequire(import.meta.url)('electron');
const env = {...process.env};
delete env.ELECTRON_RENDERER_URL;
spawn(electron, [stable], {cwd: root, stdio: 'inherit', env}).on('exit', code =>
  process.exit(code ?? 0),
);
