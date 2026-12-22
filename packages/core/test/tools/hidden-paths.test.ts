import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, realpathSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {LocalSandbox} from '@n8n-werk/sandbox';
import {MockLanguageModelV4} from 'ai/test';

import {listFiles} from '../../src/control/capabilities/tools/list-files.ts';
import {readFile} from '../../src/control/capabilities/tools/read-file.ts';
import {runScriptTool} from '../../src/control/capabilities/tools/run-script.ts';
import {search} from '../../src/control/capabilities/tools/search.ts';
import {Session} from '../../src/control/loop/session.ts';
import {hiddenGlobs} from '../../src/execution/sandbox.ts';
import {callsStep, textStep} from '../helpers.ts';

function ctx(sandbox: LocalSandbox) {
  return {
    sandbox,
    policy: 'yolo' as const,
    signal: new AbortController().signal,
    onOutput: () => {},
    callId: 'test-call',
  };
}

/** A home folder used as a project, holding the app's data folder with its secrets and a worktree. */
function homeProject() {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-home-')));
  const data = path.join(home, 'Library', 'Application Support', 'n8n Werk');
  const worktree = path.join(data, 'worktrees', 'repo', 'feature');
  mkdirSync(worktree, {recursive: true});
  mkdirSync(path.join(data, 'database'));
  writeFileSync(path.join(data, 'auth.json'), 'NEEDLE sk-secret\n');
  writeFileSync(path.join(data, 'auth.json.1.2.tmp'), 'NEEDLE sk-tmp\n');
  writeFileSync(path.join(data, 'database', 'pg'), 'NEEDLE sk-db\n');
  writeFileSync(path.join(worktree, 'code.ts'), 'NEEDLE in code\n');
  writeFileSync(path.join(home, 'notes.txt'), 'NEEDLE in notes\n');
  const sandbox = new LocalSandbox({
    root: home,
    isolation: 'none',
    hidden: [path.join(data, 'auth.json'), path.join(data, 'database')],
  });

  return {home, data, sandbox};
}

test('hiddenGlobs anchors each hidden path under the search folder and skips the rest', () => {
  const sandbox = {hidden: ['/h/Library/n8n Werk/auth.json', '/elsewhere/db']};

  assert.deepEqual(hiddenGlobs(sandbox, '/h'), [
    '-g',
    '!/Library/n8n Werk/auth.json',
    '-g',
    '!/Library/n8n Werk/auth.json.*',
    '-g',
    '!/Library/n8n Werk/auth.json-*',
  ]);

  assert.deepEqual(hiddenGlobs({hidden: ['/h/a[1]*.json']}, '/h').slice(0, 2), [
    '-g',
    '!/a\\[1\\]\\*.json',
  ]);

  assert.deepEqual(hiddenGlobs(sandbox, '/other'), []);
  assert.deepEqual(hiddenGlobs({}, '/h'), []);
});

test('search over a folder that holds the data folder skips its secrets', async () => {
  const {sandbox, data} = homeProject();

  for (const p of [undefined, data, 'Library']) {
    const r = await search.run(
      {pattern: 'NEEDLE', ...(p && {path: p})},
      ctx(sandbox),
    );

    assert.equal(r.ok, true, r.output);
    assert.doesNotMatch(r.output, /sk-/);
    assert.match(r.output, /NEEDLE in code/);
  }

  await assert.rejects(
    search.run(
      {pattern: 'NEEDLE', path: path.join(data, 'auth.json')},
      ctx(sandbox),
    ),
    /n8n Werk's own secrets/,
  );
});

test('list_files leaves the secrets out and read_file refuses them', async () => {
  const {sandbox, data} = homeProject();
  const list = await listFiles.run({}, ctx(sandbox));

  assert.equal(list.ok, true, list.output);
  assert.match(list.output, /notes\.txt/);
  assert.match(list.output, /code\.ts/);
  assert.doesNotMatch(list.output, /auth\.json|database/);

  await assert.rejects(
    readFile.run({path: path.join(data, 'auth.json')}, ctx(sandbox)),
    /n8n Werk's own secrets/,
  );

  const code = await readFile.run(
    {path: path.join(data, 'worktrees', 'repo', 'feature', 'code.ts')},
    ctx(sandbox),
  );

  assert.match(code.output, /NEEDLE in code/);
});

/** A workspace of two folders, one of them the app's database folder (added by hand, or by a parent folder). */
function databaseMounted() {
  const {home, data} = homeProject();
  const db = path.join(data, 'database');

  return new LocalSandbox({
    mounts: [
      {name: 'notes', path: home},
      {name: 'db', path: db},
    ],
    isolation: 'none',
    hidden: [path.join(data, 'auth.json'), db],
  });
}

test('search and list_files over every folder of the workspace skip a folder that is hidden', async () => {
  const sandbox = databaseMounted();
  const found = await search.run({pattern: 'NEEDLE'}, ctx(sandbox));

  assert.equal(found.ok, true, found.output);
  assert.match(found.output, /NEEDLE in notes/);
  assert.doesNotMatch(found.output, /sk-/);

  const list = await listFiles.run({}, ctx(sandbox));

  assert.equal(list.ok, true, list.output);
  assert.match(list.output, /notes\.txt/);
  assert.doesNotMatch(list.output, /\bpg\b|auth\.json/);
});

test("run_script's fs.search over every folder of the workspace skips a folder that is hidden", async () => {
  const sandbox = databaseMounted();
  let step = 0;
  let output = '';
  const model = new MockLanguageModelV4({
    doStream: async () =>
      step++ === 0
        ? callsStep([
            'run_script',
            {
              title: 'search everywhere',
              code: `return {
                matches: await fs.search('NEEDLE', '.'),
                files: await fs.search('NEEDLE', '.', {filesOnly: true}),
              };`,
            },
            'c1',
          ])
        : textStep('done'),
  });

  const session = new Session({
    model,
    sandbox,
    policy: 'yolo',
    watchWorkspace: false,
    loadTools: async () => ({tools: {run_script: runScriptTool()}}),
    onEvent: ev => {
      if (ev.type === 'tool.finished' && ev.callId === 'c1')
        output = ev.output ?? '';
    },
  });

  await session.run('search');

  assert.match(output, /NEEDLE in notes/);
  assert.doesNotMatch(output, /sk-|\bpg\b/);
});
