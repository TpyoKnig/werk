import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

import {
  type ExtraTools,
  ok as toolOk,
  Session,
  toolFromDef,
} from '@n8n-werk/core';
import type {CoreEvent} from '@n8n-werk/protocol';
import {previewKey} from '@n8n-werk/protocol/host-api/preview';
import {
  type CloudProvider,
  CloudSandbox,
  localBoxes,
  LocalSandbox,
  type Mount,
  type Sandbox,
} from '@n8n-werk/sandbox';
import {simulateReadableStream} from 'ai';
import {MockLanguageModelV4} from 'ai/test';
import {z} from 'zod';

import {ThemeChoices} from '../src/canvas/canvas-theme.ts';
import {codeGuideTools} from '../src/canvas/code-guide.ts';
import {pageTools} from '../src/canvas/page.ts';
import {readPreviewFileBytes} from '../src/canvas/preview-cas.ts';
import {PAGES_GITIGNORE} from '../src/canvas/preview-files.ts';
import {viewTools} from '../src/canvas/view-tools.ts';
import {displayTools} from '../src/composition/tools.ts';

const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'werk-page-tools-')));
after(() => rmSync(tmp, {recursive: true, force: true}));

function makeDir(...parts: string[]): string {
  const dir = path.join(tmp, ...parts);
  mkdirSync(dir, {recursive: true});

  return dir;
}

function writeHtml(
  dir: string,
  html = '<!doctype html><h1>Hello</h1>',
  file = 'index.html',
): void {
  mkdirSync(dir, {recursive: true});
  writeFileSync(path.join(dir, file), html);
}

function makeProvider(name: string, sandbox: Sandbox, threadId = `t-${name}`) {
  const threadDir = path.join(tmp, 'threads', `${name}-thread`);

  return {
    threadId,
    threadDir,
    provider: pageTools({
      threadId,
      threadDir,
      sandbox,
      projectKey: `p-${name}`,
      choices: new ThemeChoices(path.join(tmp, `${name}-themes.json`)),
    }),
  };
}

function runShowPage(
  provider: ExtraTools,
  input: Record<string, unknown>,
  sandbox: Sandbox,
  callId: string,
) {
  return provider.tools.show_page!.run(
    input as never,
    {
      callId,
      sandbox,
      signal: new AbortController().signal,
    } as never,
  );
}

async function snapshotHtml(
  threadDir: string,
  callId: string,
  file = 'index.html',
) {
  const previewRoot = path.join(threadDir, 'previews', previewKey(callId));
  const dataDir = path.dirname(path.dirname(threadDir));
  const bytes = await readPreviewFileBytes(previewRoot, file, {dataDir});
  assert.ok(bytes, `missing preview file ${file} for ${callId}`);

  return bytes.toString('utf8');
}

const APP_UI_HTML = `
  <div class="sidebar">
    <nav><button>Home</button><button>Settings</button><button>Profile</button></nav>
    <input type="text" placeholder="Search" />
    <select><option>One</option></select>
    <textarea></textarea>
  </div>
`;

test('worktree retarget lifecycle (A -> B -> C -> A) snapshots active checkout, ensures .gitignore without clobbering, and blocks old paths', async () => {
  const mainRepo = makeDir('life-main');
  const wtB = makeDir('life-wt-b');
  const wtC = makeDir('life-wt-c');

  // Pre-seed a custom .gitignore in wtC to verify ensurePagesIgnored does not overwrite it.
  const customIgnore = '# custom\n*\n';
  mkdirSync(path.join(wtC, '.n8n-werk', 'pages'), {recursive: true});
  writeFileSync(
    path.join(wtC, '.n8n-werk', 'pages', '.gitignore'),
    customIgnore,
  );

  const sandbox = new LocalSandbox({root: mainRepo, isolation: 'none'});
  const {threadId, threadDir, provider} = makeProvider('life', sandbox);

  assert.equal(
    existsSync(path.join(mainRepo, '.n8n-werk', 'pages', '.gitignore')),
    true,
  );

  assert.equal(
    existsSync(path.join(wtB, '.n8n-werk', 'pages', '.gitignore')),
    false,
  );

  // 1. Show page in initial checkout A.
  writeHtml(
    path.join(mainRepo, '.n8n-werk', 'pages', threadId, 'demo'),
    '<!doctype html><h1>From Main</h1>',
  );

  const resA = await runShowPage(
    provider,
    {title: 'Main', dir: `.n8n-werk/pages/${threadId}/demo`},
    sandbox,
    'call-a',
  );

  assert.equal(resA.ok, true, resA.output);
  assert.match(await snapshotHtml(threadDir, 'call-a'), /From Main/);

  // 2. Retarget mid-turn to worktree B.
  sandbox.retarget([{name: 'repo', path: wtB}]);
  writeHtml(
    path.join(wtB, '.n8n-werk', 'pages', threadId, 'demo'),
    '<!doctype html><h1>From Worktree B</h1>',
  );

  const resB = await runShowPage(
    provider,
    {title: 'WT B', dir: `.n8n-werk/pages/${threadId}/demo`},
    sandbox,
    'call-b',
  );

  assert.equal(resB.ok, true, resB.output);
  assert.match(await snapshotHtml(threadDir, 'call-b'), /From Worktree B/);
  assert.equal(
    readFileSync(path.join(wtB, '.n8n-werk', 'pages', '.gitignore'), 'utf8'),
    PAGES_GITIGNORE,
  );

  // Old checkout A's absolute path is rejected after moving to B.
  const staleRes = await runShowPage(
    provider,
    {
      title: 'Stale',
      dir: path.join(mainRepo, '.n8n-werk', 'pages', threadId, 'demo'),
    },
    sandbox,
    'call-stale',
  );

  assert.equal(staleRes.ok, false);

  // 3. Retarget to worktree C: preserves existing custom .gitignore.
  sandbox.retarget([{name: 'repo', path: wtC}]);
  writeHtml(
    path.join(wtC, '.n8n-werk', 'pages', threadId, 'demo'),
    '<!doctype html><h1>From Worktree C</h1>',
  );

  const resC = await runShowPage(
    provider,
    {title: 'WT C', dir: `.n8n-werk/pages/${threadId}/demo`},
    sandbox,
    'call-c',
  );

  assert.equal(resC.ok, true, resC.output);
  assert.match(await snapshotHtml(threadDir, 'call-c'), /From Worktree C/);
  assert.equal(
    readFileSync(path.join(wtC, '.n8n-werk', 'pages', '.gitignore'), 'utf8'),
    customIgnore,
  );

  // 4. Retarget back to A (and recover if .gitignore was wiped mid-session, e.g. git clean -fdx).
  rmSync(path.join(mainRepo, '.n8n-werk', 'pages', '.gitignore'));
  sandbox.retarget([{name: 'repo', path: mainRepo}]);
  const resBack = await runShowPage(
    provider,
    {title: 'Back to Main', dir: `.n8n-werk/pages/${threadId}/demo`},
    sandbox,
    'call-back',
  );

  assert.equal(resBack.ok, true, resBack.output);
  assert.match(await snapshotHtml(threadDir, 'call-back'), /From Main/);
  assert.equal(
    readFileSync(
      path.join(mainRepo, '.n8n-werk', 'pages', '.gitignore'),
      'utf8',
    ),
    PAGES_GITIGNORE,
  );
});

test('retarget between .n8n-werk and legacy .n8n-loop workspaces updates pages root, context, and .gitignore', async () => {
  const werkRepo = makeDir('legacy-werk');
  const loopRepo = makeDir('legacy-loop');
  mkdirSync(path.join(loopRepo, '.n8n-loop'), {recursive: true});

  const sandbox = new LocalSandbox({root: werkRepo, isolation: 'none'});
  const {threadId, provider} = makeProvider('legacy', sandbox);
  const section = provider.sections![0]!;

  assert.equal(
    section.context,
    `This thread's pages folder: \`.n8n-werk/pages/${threadId}/\``,
  );

  sandbox.retarget([{name: 'repo', path: loopRepo}], {unrelated: true});

  assert.equal(
    await section.refreshContext?.(),
    `This thread's pages folder: \`.n8n-loop/pages/${threadId}/\``,
  );

  assert.equal(
    existsSync(path.join(loopRepo, '.n8n-loop', 'pages', '.gitignore')),
    true,
  );

  // Building in .n8n-loop succeeds; a folder outside it is rejected naming .n8n-loop.
  writeHtml(path.join(loopRepo, '.n8n-loop', 'pages', threadId, 'demo'));

  const okRes = await runShowPage(
    provider,
    {title: 'Legacy', dir: `.n8n-loop/pages/${threadId}/demo`},
    sandbox,
    'call-legacy-ok',
  );

  assert.equal(okRes.ok, true, okRes.output);

  writeHtml(path.join(loopRepo, 'other-dir'));
  const badRes = await runShowPage(
    provider,
    {title: 'Wrong', dir: 'other-dir'},
    sandbox,
    'call-legacy-bad',
  );

  assert.equal(badRes.ok, false);
  assert.match(badRes.output, new RegExp(`\\.n8n-loop/pages/${threadId}/`));
});

test('single-mount <-> multi-mount transitions update folder prefix, context, and mount enforcement', async () => {
  const single = makeDir('mm-single');
  const appDir = makeDir('mm-app');
  const apiDir = makeDir('mm-api');

  const sandbox = new LocalSandbox({root: single, isolation: 'none'});
  const {threadId, provider} = makeProvider('mm', sandbox);
  const section = provider.sections![0]!;

  assert.equal(
    section.context,
    `This thread's pages folder: \`.n8n-werk/pages/${threadId}/\``,
  );

  // Single -> Multi
  sandbox.retarget(
    [
      {name: 'app', path: appDir},
      {name: 'api', path: apiDir},
    ],
    {unrelated: true},
  );

  assert.equal(
    await section.refreshContext?.(),
    `This thread's pages folder: \`app/.n8n-werk/pages/${threadId}/\``,
  );

  writeHtml(path.join(appDir, '.n8n-werk', 'pages', threadId, 'v1'));
  writeHtml(path.join(apiDir, '.n8n-werk', 'pages', threadId, 'v1'));

  const okMulti = await runShowPage(
    provider,
    {title: 'First mount', dir: `app/.n8n-werk/pages/${threadId}/v1`},
    sandbox,
    'call-mm-ok',
  );

  assert.equal(okMulti.ok, true, okMulti.output);

  // Unprefixed path fails in multi-mount workspace.
  const unprefixed = await runShowPage(
    provider,
    {title: 'Unprefixed', dir: `.n8n-werk/pages/${threadId}/v1`},
    sandbox,
    'call-mm-unprefixed',
  );

  assert.equal(unprefixed.ok, false);

  // Second mount is rejected with the first mount's pages folder hint.
  const secondMount = await runShowPage(
    provider,
    {title: 'Second mount', dir: `api/.n8n-werk/pages/${threadId}/v1`},
    sandbox,
    'call-mm-second',
  );

  assert.equal(secondMount.ok, false);
  assert.match(
    secondMount.output,
    new RegExp(`app/\\.n8n-werk/pages/${threadId}/`),
  );

  // Multi -> Single
  sandbox.retarget([{name: 'single', path: single}], {unrelated: true});
  assert.equal(
    await section.refreshContext?.(),
    `This thread's pages folder: \`.n8n-werk/pages/${threadId}/\``,
  );

  writeHtml(path.join(single, '.n8n-werk', 'pages', threadId, 'v2'));
  const okSingle = await runShowPage(
    provider,
    {title: 'Back to single', dir: `.n8n-werk/pages/${threadId}/v2`},
    sandbox,
    'call-mm-single',
  );

  assert.equal(okSingle.ok, true, okSingle.output);
});

test('boundary checks with swapped ctx.sandbox: rejects outside, sibling thread, traversal, symlink escape; accepts pages root, multi-page, and symlinked worktree', async () => {
  const firstRoot = makeDir('sec-first');
  const secondRoot = makeDir('sec-second');
  const symlinkAlias = path.join(tmp, 'sec-second-link');
  symlinkSync(secondRoot, symlinkAlias);

  const initialSandbox = new LocalSandbox({root: firstRoot, isolation: 'none'});
  const activeSandbox = new LocalSandbox({
    root: symlinkAlias,
    isolation: 'none',
  });

  const {threadId, threadDir, provider} = makeProvider('sec', initialSandbox);

  // Pages root itself + multi-version pages[] work through a symlinked worktree root.
  const rootPages = path.join(secondRoot, '.n8n-werk', 'pages', threadId);
  writeHtml(rootPages, '<!doctype html><h1>Option A</h1>', 'a.html');
  writeHtml(rootPages, '<!doctype html><h1>Option B</h1>', 'b.html');

  const multiRes = await runShowPage(
    provider,
    {
      title: 'Options',
      dir: `.n8n-werk/pages/${threadId}`,
      pages: [
        {file: 'a.html', label: 'A'},
        {file: 'b.html', label: 'B'},
      ],
    },
    activeSandbox,
    'call-sec-multi',
  );

  assert.equal(multiRes.ok, true, multiRes.output);
  assert.match(
    await snapshotHtml(threadDir, 'call-sec-multi', 'a.html'),
    /Option A/,
  );

  assert.match(
    await snapshotHtml(threadDir, 'call-sec-multi', 'b.html'),
    /Option B/,
  );

  // Outside pages folder (inside workspace).
  const distDir = path.join(secondRoot, 'dist');
  writeHtml(distDir);
  const outside = await runShowPage(
    provider,
    {title: 'Outside', dir: 'dist'},
    activeSandbox,
    'call-sec-out',
  );

  assert.equal(outside.ok, false);
  assert.match(outside.output, new RegExp(`\\.n8n-werk/pages/${threadId}/`));

  // Sibling thread's pages folder.
  writeHtml(path.join(secondRoot, '.n8n-werk', 'pages', 'other-thread', 'v1'));
  const sibling = await runShowPage(
    provider,
    {title: 'Sibling', dir: '.n8n-werk/pages/other-thread/v1'},
    activeSandbox,
    'call-sec-sib',
  );

  assert.equal(sibling.ok, false);

  // Traversal via `..`.
  const traversal = await runShowPage(
    provider,
    {title: 'Traversal', dir: `.n8n-werk/pages/${threadId}/../../../dist`},
    activeSandbox,
    'call-sec-trav',
  );

  assert.equal(traversal.ok, false);

  // Page entry escaping `dir` via `..`.
  writeHtml(
    path.join(secondRoot, '.n8n-werk', 'pages', threadId),
    '<p>x</p>',
    'parent.html',
  );

  writeHtml(path.join(rootPages, 'sub'));
  const fileEscape = await runShowPage(
    provider,
    {
      title: 'Escape file',
      dir: `.n8n-werk/pages/${threadId}/sub`,
      pages: [{file: '../parent.html', label: 'Bad'}],
    },
    activeSandbox,
    'call-sec-file-esc',
  );

  assert.equal(fileEscape.ok, false);

  // Symlink inside pages folder pointing outside it.
  const escapeLink = path.join(rootPages, 'escape-link');
  symlinkSync(distDir, escapeLink);
  const symEscape = await runShowPage(
    provider,
    {title: 'Symlink escape', dir: `.n8n-werk/pages/${threadId}/escape-link`},
    activeSandbox,
    'call-sec-sym',
  );

  assert.equal(symEscape.ok, false);
});

test('no-workspace (zero mounts) omits Pages context, rejects dir cleanly, and recovers after retargeting to a folder', async () => {
  const targetDir = makeDir('nomount-target');
  const state: {mounts: readonly Mount[]} = {mounts: []};
  const fakeSandbox = {
    get mounts() {
      return state.mounts;
    },
    resolve(p: string) {
      return path.resolve(state.mounts[0]!.path, p);
    },
  } as unknown as Sandbox;

  const {threadId, provider} = makeProvider('nomount', fakeSandbox);
  const section = provider.sections![0]!;

  assert.equal(section.context, '');
  assert.equal(await section.refreshContext?.(), '');

  const dirRes = await runShowPage(
    provider,
    {title: 'No folder', dir: `.n8n-werk/pages/${threadId}/demo`},
    fakeSandbox,
    'call-nm-dir',
  );

  assert.equal(dirRes.ok, false);
  assert.match(dirRes.output, /no project folder/i);

  // App-UI hint omits folder cleanly without ", undefined,".
  const uiRes = await runShowPage(
    provider,
    {title: 'UI', html: APP_UI_HTML},
    fakeSandbox,
    'call-nm-ui',
  );

  assert.equal(uiRes.ok, false);
  assert.doesNotMatch(uiRes.output, /undefined/);

  // Valid canvas html still works without mounts.
  const canvasRes = await runShowPage(
    provider,
    {title: 'Diagram', html: '<div class="card"><p>Flow A to B</p></div>'},
    fakeSandbox,
    'call-nm-canvas',
  );

  assert.equal(canvasRes.ok, true, canvasRes.output);

  // Now mount a workspace folder on the live sandbox: context and dir previews start working.
  state.mounts = [{name: 'repo', path: targetDir}];
  assert.equal(
    await section.refreshContext?.(),
    `This thread's pages folder: \`.n8n-werk/pages/${threadId}/\``,
  );

  writeHtml(path.join(targetDir, '.n8n-werk', 'pages', threadId, 'demo'));
  const afterMount = await runShowPage(
    provider,
    {title: 'Mounted', dir: `.n8n-werk/pages/${threadId}/demo`},
    fakeSandbox,
    'call-nm-after',
  );

  assert.equal(afterMount.ok, true, afterMount.output);
});

test('show_page canvas app-UI rejection hint uses live ctx.sandbox folder', async () => {
  const singleRoot = makeDir('hint-single');
  const multiA = makeDir('hint-multi-a');
  const multiB = makeDir('hint-multi-b');

  const initialSandbox = new LocalSandbox({
    root: singleRoot,
    isolation: 'none',
  });

  const multiSandbox = new LocalSandbox({
    mounts: [
      {name: 'app', path: multiA},
      {name: 'api', path: multiB},
    ],
    isolation: 'none',
  });

  const {threadId, provider} = makeProvider('hint', initialSandbox);
  const res = await runShowPage(
    provider,
    {title: 'App mockup', html: APP_UI_HTML},
    multiSandbox,
    'call-hint',
  );

  assert.equal(res.ok, false);
  assert.match(res.output, new RegExp(`app/\\.n8n-werk/pages/${threadId}/`));
});

test('CloudSandbox retarget snapshots remote worktree, caches .gitignore per root, and retries after non-zero exit', async () => {
  const boxRoot = makeDir('cloud-boxes');
  const base = localBoxes(boxRoot);

  let gitignoreCalls = 0;
  let failNextGitignore = true;

  const provider: CloudProvider = {
    ...base,
    async exec(id, command, opts) {
      if (command.includes('.gitignore')) {
        gitignoreCalls += 1;

        if (failNextGitignore) {
          failNextGitignore = false;

          return {exitCode: 1, stdout: '', stderr: 'transient error'};
        }
      }

      return base.exec(id, command, opts);
    },
  };

  const sandbox = new CloudSandbox({
    provider,
    repos: [{name: 'repo', origin: async () => null}],
  });

  try {
    await sandbox.ready();
    const {
      threadId,
      threadDir,
      provider: tools,
    } = makeProvider('cloud', sandbox);

    // Retarget to a cloud worktree folder on the same machine.
    const wtRepo = path.posix.join(sandbox.worktreesDir, 'wt-1', 'repo');
    sandbox.retarget([{name: 'repo', path: wtRepo}]);

    // Build a page in the new cloud worktree.
    await sandbox.writeFile(
      `.n8n-werk/pages/${threadId}/demo/index.html`,
      '<!doctype html><h1>Cloud Worktree</h1>',
    );

    // First call: .gitignore command returns exitCode 1 (transient), snapshot still succeeds, cache is NOT poisoned.
    const res1 = await runShowPage(
      tools,
      {title: 'Cloud 1', dir: `.n8n-werk/pages/${threadId}/demo`},
      sandbox,
      'call-cloud-1',
    );

    assert.equal(res1.ok, true, res1.output);
    assert.match(
      await snapshotHtml(threadDir, 'call-cloud-1'),
      /Cloud Worktree/,
    );

    assert.equal(gitignoreCalls, 1);

    // Second call in the same worktree retries .gitignore and succeeds.
    const res2 = await runShowPage(
      tools,
      {title: 'Cloud 2', dir: `.n8n-werk/pages/${threadId}/demo`},
      sandbox,
      'call-cloud-2',
    );

    assert.equal(res2.ok, true, res2.output);
    assert.equal(gitignoreCalls, 2);

    // Third call in the same worktree uses the cache (no extra .gitignore exec).
    const res3 = await runShowPage(
      tools,
      {title: 'Cloud 3', dir: `.n8n-werk/pages/${threadId}/demo`},
      sandbox,
      'call-cloud-3',
    );

    assert.equal(res3.ok, true, res3.output);
    assert.equal(gitignoreCalls, 2);

    // Verify .gitignore was actually written in the cloud worktree.
    const ignoreText = await sandbox.readFile('.n8n-werk/pages/.gitignore');
    assert.equal(ignoreText, PAGES_GITIGNORE);
  } finally {
    await sandbox.destroy().catch(() => {});
  }
});

test('Session end-to-end: mid-turn retarget lets show_page succeed in same turn and refreshes Pages in next turn reminder', async () => {
  const mainRepo = makeDir('e2e-main');
  const wtApp = makeDir('e2e-wt-app');
  const wtApi = makeDir('e2e-wt-api');
  const threadDir = path.join(tmp, 'threads', 'e2e-thread');
  const threadId = 't-e2e-move';
  const sandbox = new LocalSandbox({root: mainRepo, isolation: 'none'});
  const events: CoreEvent[] = [];
  const seenPrompts: string[] = [];

  // Simulated mid-turn worktree/workspace move tool (retargets live sandbox + builds page in new root).
  const moveTool = toolFromDef({
    description: 'Move thread sandbox to another checkout.',
    schema: z.object({}),
    async run() {
      sandbox.retarget(
        [
          {name: 'app', path: wtApp},
          {name: 'api', path: wtApi},
        ],
        {unrelated: true},
      );

      writeHtml(
        path.join(wtApp, '.n8n-werk', 'pages', threadId, 'proto'),
        '<!doctype html><h1>Mid-Turn Prototype</h1>',
      );

      return toolOk('Moved.', 'Moved checkout');
    },
  });

  const display = displayTools({
    guide: codeGuideTools({threadDir}),
    view: viewTools(),
    page: pageTools({
      threadId,
      threadDir,
      sandbox,
      projectKey: 'p-e2e',
      choices: new ThemeChoices(path.join(tmp, 'e2e-themes.json')),
    }),
    directView: false,
  });

  const provider: ExtraTools = {
    ...display,
    tools: {...display.tools, move_checkout: moveTool},
  };

  const usage = {
    inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
    outputTokens: {total: 5, text: 5, reasoning: 0},
  };

  const stepStreams = [
    // Turn 1, step 1: move sandbox mid-turn.
    simulateReadableStream({
      chunks: [
        {
          type: 'tool-input-start' as const,
          id: 'c-move',
          toolName: 'move_checkout',
        },
        {
          type: 'tool-call' as const,
          toolCallId: 'c-move',
          toolName: 'move_checkout',
          input: '{}',
        },
        {
          type: 'finish' as const,
          usage,
          finishReason: {unified: 'tool-calls' as const, raw: 'tool-calls'},
        },
      ],
    }),
    // Turn 1, step 2: call show_page with dir in the NEW retargeted checkout in the SAME turn.
    simulateReadableStream({
      chunks: [
        {
          type: 'tool-input-start' as const,
          id: 'c-show',
          toolName: 'show_page',
        },
        {
          type: 'tool-call' as const,
          toolCallId: 'c-show',
          toolName: 'show_page',
          input: JSON.stringify({
            title: 'Mid-turn proto',
            dir: `app/.n8n-werk/pages/${threadId}/proto`,
          }),
        },
        {
          type: 'finish' as const,
          usage,
          finishReason: {unified: 'tool-calls' as const, raw: 'tool-calls'},
        },
      ],
    }),
    // Turn 1, step 3: finish turn 1.
    simulateReadableStream({
      chunks: [
        {type: 'text-start' as const, id: 'txt-1'},
        {type: 'text-delta' as const, id: 'txt-1', delta: 'Shown.'},
        {type: 'text-end' as const, id: 'txt-1'},
        {
          type: 'finish' as const,
          usage,
          finishReason: {unified: 'stop' as const, raw: 'stop'},
        },
      ],
    }),
    // Turn 2, step 1: reply so we can inspect the refreshed <system_reminder>.
    simulateReadableStream({
      chunks: [
        {type: 'text-start' as const, id: 'txt-2'},
        {type: 'text-delta' as const, id: 'txt-2', delta: 'Ready.'},
        {type: 'text-end' as const, id: 'txt-2'},
        {
          type: 'finish' as const,
          usage,
          finishReason: {unified: 'stop' as const, raw: 'stop'},
        },
      ],
    }),
  ];

  let stepIdx = 0;
  const session = new Session({
    model: new MockLanguageModelV4({
      doStream: async opts => {
        seenPrompts.push(JSON.stringify(opts.prompt));

        return {stream: stepStreams[stepIdx++]!};
      },
    }),
    sandbox,
    loadTools: async () => provider,
    onEvent: e => events.push(e),
  });

  await session.handle({type: 'session.message', text: 'move and show page'});

  const showFinished = events.find(
    (e): e is Extract<CoreEvent, {type: 'tool.finished'}> =>
      e.type === 'tool.finished' && e.callId === 'c-show',
  );

  assert.equal(showFinished?.ok, true);
  assert.match(await snapshotHtml(threadDir, 'c-show'), /Mid-Turn Prototype/);
  assert.equal(
    existsSync(path.join(wtApp, '.n8n-werk', 'pages', '.gitignore')),
    true,
  );

  // Turn 2: context reminder reflects the updated multi-mount # Pages folder.
  await session.handle({type: 'session.message', text: 'next turn'});
  const turn2Prompt = seenPrompts.at(-1) ?? '';
  assert.match(turn2Prompt, new RegExp(`app/\\.n8n-werk/pages/${threadId}/`));
});
