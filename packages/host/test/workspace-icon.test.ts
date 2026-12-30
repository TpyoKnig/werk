import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {after, test, type TestContext} from 'node:test';

import type {WorkspaceInput} from '@n8n-werk/protocol/host-api/inputs';
import sharp from 'sharp';

import type {AppContext} from '../src/app-context.ts';
import {passthroughImages} from '../src/env.ts';
import {connectInMemory, createHost} from '../src/index.ts';
import {sharpImages} from '../src/node/images.ts';
import {findWorkspaceIcons, logoIn} from '../src/workspace-icon/find-icon.ts';
import {
  findRepoLogo,
  linkedIcons,
  rankLogos,
} from '../src/workspace-icon/repo-logo.ts';
import {testEnv} from './host-env.ts';

const dirs: string[] = [];
after(() => dirs.forEach(d => rmSync(d, {recursive: true, force: true})));

const temp = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'werk-icon-')));
  dirs.push(dir);

  return dir;
};

const svg = (mark: string, box = '0 0 16 16') =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box}"><title>${mark}</title><circle cx="8" cy="8" r="6" fill="#e44"/></svg>`;

const png = (width: number, height = width) =>
  sharp({create: {width, height, channels: 4, background: '#3b82f6'}})
    .png()
    .toBuffer();

/** A real image that can't be compressed: about 3 bytes for every pixel. */
const noise = (side: number) =>
  sharp(randomBytes(side * side * 3), {
    raw: {width: side, height: side, channels: 3},
  })
    .png()
    .toBuffer();

function put(dir: string, files: Record<string, string | Buffer>) {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), {recursive: true});
    writeFileSync(join(dir, file), content);
  }
}

const git = (dir: string, ...args: string[]) =>
  execFileSync('git', args, {cwd: dir, stdio: 'pipe'});

/** A repository at `dir` with `files` tracked; `origin` is its remote. */
function repo(
  dir: string,
  files: Record<string, string | Buffer>,
  origin?: string,
) {
  mkdirSync(dir, {recursive: true});
  git(dir, 'init', '-q', '-b', 'main');
  put(dir, files);
  git(dir, 'add', '-A');
  if (origin) git(dir, 'remote', 'add', 'origin', origin);

  return dir;
}

/** What an icon's data URL holds, as text. */
const decoded = (url: string | null | undefined) =>
  Buffer.from(url?.split(',')[1] ?? '', 'base64').toString();

async function until(what: string, done: () => boolean) {
  for (let i = 0; i < 400; i++) {
    if (done()) return;
    await new Promise(r => setTimeout(r, 10));
  }

  assert.fail(`Timed out waiting for ${what}`);
}

test('the logo that stands for the whole repository comes first', () => {
  // This repository's.
  assert.deepEqual(
    rankLogos([
      'apps/desktop/resources/icon.png',
      'apps/desktop/resources/icon.svg',
      'apps/desktop/src/renderer/src/assets/logo.svg',
      'docs/assets/readme-icon.svg',
    ]),
    ['apps/desktop/resources/icon.svg', 'apps/desktop/resources/icon.png'],
  );

  // An integration's icon deep in the source isn't the project's, and an .ico can't be shown.
  assert.deepEqual(
    rankLogos([
      'docs/public/favicon.png',
      'public/apple-touch-icon.png',
      'public/favicon.ico',
      'public/favicon.png',
      'src/apps/linear/icon.svg',
    ]),
    [
      'public/apple-touch-icon.png',
      'public/favicon.png',
      'docs/public/favicon.png',
    ],
  );

  assert.deepEqual(
    rankLogos([
      'apps/admin/public/icon.svg',
      'apps/web/public/Logo.PNG',
      'packages/button/icon.svg',
      'packages/desktop/build/icon.png',
      'website/art/favicon.svg',
    ]),
    [
      'packages/desktop/build/icon.png',
      'apps/web/public/Logo.PNG',
      'apps/admin/public/icon.svg',
    ],
  );
});

test("a page's icon links lead to files of the repository only", () => {
  const html = `
    <!-- <link rel="icon" href="/old.png"> --><!-- <!-- <link rel="icon" href="/older.png"> -->
    <link rel="stylesheet" href="/style.css">
    <link rel="icon" href="https://cdn.example.com/a.png">
    <link rel="icon" href="data:image/png;base64,AAAA">
    <link rel="icon" type="image/svg+xml" href="/vite.svg">
    <link rel='shortcut icon' href='%PUBLIC_URL%/brand/mark.png?v=2'>`;

  assert.deepEqual(linkedIcons(html, 'src/index.html'), [
    'src/brand/mark.png',
    'public/brand/mark.png',
    'static/brand/mark.png',
    'brand/mark.png',
  ]);
});

test('a logo is scaled down, and an SVG is kept as it is', async () => {
  const big = repo(temp(), {'assets/logo.png': await png(1024)});
  const url = await findRepoLogo(big, sharpImages);
  const {width} = await sharp(
    Buffer.from(url!.split(',')[1]!, 'base64'),
  ).metadata();

  assert.equal(width, 128);

  const vector = repo(temp(), {
    'apps/desktop/resources/icon.svg': svg('mine'),
  });

  assert.match(decoded(await findRepoLogo(vector, sharpImages)), /mine/);
});

test('a logo that would not show well is passed over for the next one', async () => {
  const good = {'public/favicon.svg': svg('good')};

  for (const [why, files] of Object.entries<Record<string, string | Buffer>>({
    'a wide wordmark': {'logo.png': await png(400, 80)},
    'a wide vector': {'logo.svg': svg('wide', '0 0 400 80')},
    'a dot': {'icon.png': await png(1)},
    'the page color': {
      'icon.svg': svg('mono').replace('#e44', 'currentColor'),
    },
    'no namespace': {'icon.svg': '<svg viewBox="0 0 16 16"></svg>'},
    'not an image': {'icon.png': 'version https://git-lfs.github.com/spec/v1'},
    'a cut off image': {'icon.png': (await png(64)).subarray(0, 60)},
    'a huge file': {'icon.png': await noise(1000)},
    'more pixels than fit in memory': {'icon.png': await png(5000)},
    'a huge vector': {
      'icon.svg': svg('x'.repeat(200_000)),
    },
  })) {
    const dir = repo(temp(), {...files, ...good});
    for (const images of [sharpImages, passthroughImages])
      assert.match(decoded(await findRepoLogo(dir, images)), /good/, why);
    rmSync(join(dir, 'public'), {recursive: true});
    assert.equal(await findRepoLogo(dir, sharpImages), null, why);
  }
});

test('a vector that could freeze the app each time it is drawn is passed over', async () => {
  const more = {'public/favicon.svg': svg('good')};
  const twice = (i: number, of: string) => `<g id="a${i}">${of}${of}</g>`;
  const doubling = Array.from({length: 30}, (_, i) =>
    twice(i + 1, `<use href="#a${i}"/>`),
  ).join('');

  for (const [why, inside] of Object.entries({
    'shapes that double each other': `${twice(0, '<path/>')}${doubling}`,
    'the same under a prefix': '<x:use xmlns:x="http://www.w3.org/2000/svg"/>',
    masks: '<mask id="m"/><path mask="url(#m)"/>',
    filters: '<filter id="f"/>',
    'an image of its own': '<image href="https://example.com/a.svg"/>',
    'an image inside a style': '<path style="mask:url(data:image/svg+xml,)"/>',
    'one that is hidden': '<path style="mask:url(d\\61ta:image/svg+xml,)"/>',
    'or hidden otherwise': '<path style="mask:url(d&#97;ta:image/svg+xml,)"/>',
    'endless dashes': '<path stroke-dasharray="1e-5"/>',
    'a style sheet': '<style>path{fill:red}</style>',
    scripts: '<script>alert(1)</script>',
    pages: '<foreignObject><iframe/></foreignObject>',
    'text kept from this check': '<![CDATA[<!--]]><use href="#a"/><!---->',
  })) {
    const dir = repo(temp(), {
      'icon.svg': svg('bad').replace('</svg>', `${inside}</svg>`),
      ...more,
    });

    assert.match(
      decoded(await findRepoLogo(dir, passthroughImages)),
      /good/,
      why,
    );
  }

  const entities = repo(temp(), {
    'icon.svg': `<!DOCTYPE svg [<!ENTITY a "aaaa">]>${svg('&a;')}`,
  });

  assert.equal(await findRepoLogo(entities, passthroughImages), null);

  // What drawing apps put around a plain one is fine.
  const drawn = repo(temp(), {
    'icon.svg': `<?xml version="1.0"?><!-- Made by hand --><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">${svg('drawn')}`,
  });

  assert.match(decoded(await findRepoLogo(drawn, passthroughImages)), /drawn/);
});

test('a file made to be slow to read does not hold up the host', async () => {
  const fill = (text: string, size: number) =>
    text.repeat(Math.ceil(size / text.length)).slice(0, size);

  for (const junk of ['<!--', '<svg ', '<link ', '?', ' viewBox="1']) {
    // As large as each may be and still be looked into.
    const dir = repo(temp(), {
      'icon.svg': `<svg xmlns="http://www.w3.org/2000/svg" ${fill(junk, 140_000)}`,
      'index.html': `<link rel="icon" href="${fill(junk, 250_000)}\n">`,
    });

    const started = performance.now();
    assert.equal(await findRepoLogo(dir, passthroughImages), null);
    assert.ok(performance.now() - started < 1000, junk);
  }
});

test('a logo under its own name is found through the page that links to it', async () => {
  const dir = repo(temp(), {
    'index.html': '<link rel="icon" href="/acme.svg">',
    'public/acme.svg': svg('acme'),
  });

  assert.match(decoded(await findRepoLogo(dir, passthroughImages)), /acme/);
});

test('nothing is read through a link that leads out of the repository', async t => {
  const outside = temp();
  put(outside, {
    'secret.svg': svg('secret'),
    'index.html': '<link rel="icon" href="/inside.svg">',
  });

  const dir = temp();

  try {
    symlinkSync(join(outside, 'secret.svg'), join(dir, 'icon.svg'));
    symlinkSync(join(outside, 'index.html'), join(dir, 'index.html'));
  } catch {
    return t.skip('needs permission to make symlinks');
  }

  // Neither by a link's target, nor by a path that climbs out.
  repo(dir, {
    'inside.svg': svg('inside'),
    'src/index.html': `<link rel="icon" href="../../${outside.split(/[\\/]/).at(-1)}/secret.svg">`,
  });

  assert.equal(await findRepoLogo(dir, passthroughImages), null);

  // A link that stays inside is fine.
  symlinkSync(join(dir, 'inside.svg'), join(dir, 'logo.svg'));
  git(dir, 'add', '-A');
  assert.match(decoded(await findRepoLogo(dir, passthroughImages)), /inside/);
});

test('files git does not track are not searched', async () => {
  const dir = repo(temp(), {'.gitignore': 'build\n', 'README.md': '# Hi\n'});
  put(dir, {'build/icon.svg': svg('output')});
  assert.equal(await findRepoLogo(dir, passthroughImages), null);
});

/**
 * A host whose raster logos are held back until `release`, with `held` of them so far, for what happens during a look.
 * Fails the test when anything is asked of the network.
 */
async function hostWith(t: TestContext) {
  const home = temp();
  const fetched = t.mock.method(globalThis, 'fetch', () =>
    Promise.reject(new Error('Nothing is asked of the network.')),
  );

  let release!: () => void;
  let released!: Promise<void>;
  const state = {held: 0};

  const hold = () => {
    state.held = 0;
    released = new Promise<void>(r => (release = r));
  };

  hold();

  const host = await createHost({
    env: {
      ...testEnv(join(home, 'data')),
      homeDir: home,
      mcp: 'disabled',
      images: {
        ...passthroughImages,
        dataUrl: async file => {
          state.held++;
          await released;

          return passthroughImages.dataUrl(file);
        },
      },
    },
    loadCatalog: false,
  });

  const client = connectInMemory(
    host.dispatcher(() => ({}) as never),
    host.events,
  );

  t.after(async () => {
    release();
    client.close();
    await host.dispose(100);
    assert.equal(fetched.mock.callCount(), 0);
  });

  const {store} = host.context;
  const icon = (name: string) =>
    store.workspaces.find(w => w.name === name)?.icon;

  /** Waits until the look for `name`'s icon is over, whatever came of it. */
  const settled = (name: string) =>
    until(`${name}'s icon`, () => {
      const workspace = store.workspaces.find(w => w.name === name);

      return !!workspace && !store.awaitsIcon(workspace.id);
    });

  const create = async (
    name: string,
    dir: string,
    more: Partial<WorkspaceInput> = {},
  ) => {
    await client.invoke('createWorkspace', {
      name,
      sources: [{kind: 'folder', path: dir}],
      ...more,
    });

    return store.workspaces.find(w => w.name === name)!;
  };

  /** Waits until a logo is held back. */
  const looking = () => until('the look', () => state.held > 0);

  return {
    home,
    host,
    client,
    icon,
    settled,
    create,
    hold,
    looking,
    release: () => release(),
  };
}

test('importing gives each workspace its logo, else a random icon', async t => {
  const {home, client, icon, settled, looking, release} = await hostWith(t);
  const at = (name: string) => join(home, 'Projects', name);
  const vector = {'public/favicon.svg': svg('own logo')};
  const github = 'git@github.com:acme/x.git';
  repo(at('vector'), vector, github);
  repo(at('raster'), {'icon.png': await png(64)}, github);
  // Its owner's picture on GitHub isn't the project's.
  repo(at('no-logo'), {'README.md': 'x'}, github);
  repo(at('no-remote'), vector);
  mkdirSync(at('plain'));
  put(at('plain'), vector);
  const names = ['vector', 'raster', 'no-logo', 'no-remote', 'plain'];

  put(home, {
    '.claude.json': JSON.stringify({
      projects: Object.fromEntries(names.map(n => [at(n), {}])),
    }),
  });

  // The import is over before the logos are found.
  const result = await client.invoke('runImport', {
    connections: [],
    projects: names.map(at),
    skills: [],
  });

  assert.deepEqual([result.projects, result.problems], [names.length, []]);
  const started = Object.fromEntries(names.map(n => [n, icon(n)]));
  await looking();

  // Windows see the default icon meanwhile, never a random one that then turns into another.
  const shown = async (name: string) =>
    (await client.invoke('getAppState')).workspaces.find(w => w.name === name)
      ?.icon;

  assert.ok(icon('raster')?.glyph);
  assert.equal(await shown('raster'), undefined);

  release();
  await Promise.all(names.map(settled));

  for (const name of ['vector', 'no-remote'])
    assert.match(decoded(icon(name)?.image), /own logo/, name);
  assert.match(icon('raster')?.image ?? '', /^data:image\/png;base64,/);

  for (const name of ['no-logo', 'plain']) {
    assert.ok(icon(name)?.glyph, name);
    assert.equal(icon(name)?.image, undefined, name);
    assert.deepEqual(icon(name), started[name], name);
  }

  for (const name of names) assert.deepEqual(await shown(name), icon(name));
});

test('an icon the user picked is never replaced', async t => {
  const {home, client, create, icon, settled, hold, looking, release} =
    await hostWith(t);

  const dir = repo(join(home, 'x'), {'icon.png': await png(64)});
  const sources = [{kind: 'folder' as const, path: dir}];
  const mine = {glyph: 'rocket', color: 'blue' as const};

  // Picked, or reset to the default, in the form that makes the workspace.
  await create('picked', dir, {icon: mine});
  await create('default', dir, {icon: null});
  await settled('picked');
  await settled('default');
  assert.deepEqual(icon('picked'), mine);
  assert.equal(icon('default'), undefined);

  // Picked during the look: another icon, none, or the very one it would fall back to.
  for (const name of ['another', 'none', 'same']) {
    hold();
    const {id} = await create(name, dir);
    const pick = {another: mine, none: null, same: icon(name)!}[name];
    await looking();
    await client.invoke('updateWorkspace', id, {name, sources, icon: pick});
    release();
    await new Promise(r => setTimeout(r, 50));
    assert.deepEqual(icon(name), pick ?? undefined, name);
  }

  // A change to something else meanwhile isn't a pick.
  hold();
  const {id} = await create('before', dir);
  await looking();
  await client.invoke('updateWorkspace', id, {name: 'renamed', sources});
  release();
  await settled('renamed');
  assert.ok(icon('renamed')?.image);
});

test('a pick made in another copy of the app on the same data is kept', async t => {
  const {home, host, create, icon, settled, looking, release} =
    await hostWith(t);

  const dir = repo(join(home, 'x'), {'icon.png': await png(64)});
  const {id} = await create('shared', dir);
  await looking();
  // As a refresh from disk brings it in: the saved icon changes without a call here.
  host.context.store.workspace(id)!.icon = {glyph: 'rocket', color: 'blue'};
  release();
  await settled('shared');
  assert.deepEqual(icon('shared'), {glyph: 'rocket', color: 'blue'});
});

test('a workspace that is a repository with no folder here, as in the cloud, keeps its random icon', async t => {
  const {host, client} = await hostWith(t);
  const {store} = host.context;
  const url = 'https://github.com/acme/api.git';
  const {id, icon} = store.createWorkspace(
    {name: 'api', sources: [{kind: 'repo', url}]},
    {findsIcon: true},
  );

  await findWorkspaceIcons(host.context, [id]);
  assert.ok(icon?.glyph);
  const {workspaces} = await client.invoke('getAppState');
  assert.deepEqual(workspaces.find(w => w.id === id)?.icon, icon);
});

test('the form is told the icon a workspace would get, before there is one', async t => {
  const {home, host, client, create, icon, settled} = await hostWith(t);
  const suggest = (path: string) => client.invoke('suggestWorkspaceIcon', path);
  const logo = {'icon.svg': svg('own logo')};
  const withLogo = repo(join(home, 'with-logo'), logo);
  const without = repo(join(home, 'without'), {'README.md': 'x'});
  const plain = join(home, 'plain');
  put(plain, logo);

  assert.match(decoded(await suggest(withLogo)), /own logo/);
  for (const dir of [without, plain, join(home, 'gone')])
    assert.equal(await suggest(dir), null, dir);
  assert.equal(host.context.store.workspaces.length, 0);

  // The same one it gets when it's made without the form.
  await create('made', withLogo);
  await settled('made');
  assert.equal(icon('made')?.image, await suggest(withLogo));

  // A server looks in folders inside its root only, and a cloud host in none.
  const from = (env: object, path = withLogo) =>
    logoIn({env: {...host.context.env, ...env}} as AppContext, path);

  assert.ok(await from({foldersRoot: home}));
  assert.equal(await from({foldersRoot: plain}), null);
  assert.equal(await from({cloudOnly: true}), null);

  try {
    symlinkSync(withLogo, join(plain, 'link'));
  } catch {
    return t.skip('needs permission to make symlinks');
  }

  // Nor through a link inside its root that leads out of it.
  assert.equal(await from({foldersRoot: plain}, join(plain, 'link')), null);
});
