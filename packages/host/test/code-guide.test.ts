import assert from 'node:assert/strict';
import {
  mkdtemp,
  mkdir,
  readdir,
  rm,
  symlink,
  writeFile,
  unlink,
} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';

import {
  CodeGuideInput,
  GuideDiagram,
  MAX_GUIDE_FILE_BYTES,
  SHOW_CODE_GUIDE,
} from '@n8n-werk/protocol/host-api/code-guide';
import {previewKey} from '@n8n-werk/protocol/host-api/preview';
import {LocalSandbox} from '@n8n-werk/sandbox';

import {
  codeGuideTools,
  diagramPage,
  readCodeGuide,
} from '../src/canvas/code-guide.ts';
import {readPreviewFileBytes} from '../src/canvas/preview-cas.ts';
import {connectInMemory, createHost} from '../src/index.ts';
import {artifactsIn} from '../src/threads/artifacts.ts';
import {testEnv} from './host-env.ts';

const reference = (path = 'entry.ts', startLine = 1, endLine = 2) => ({
  path,
  startLine,
  endLine,
  title: 'Start the agent',
  comment: 'This creates the agent.',
});

const input = {
  title: 'Agent harness',
  question: 'What harness does Rokura use?',
  summary: 'Its own runtime.',
  references: [reference()],
};

async function setup(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), 'loop-guide-'));
  t.after(() => rm(base, {recursive: true, force: true}));
  const root = join(base, 'project');
  const threadDir = join(base, 'thread');
  await mkdir(root);
  await writeFile(
    join(root, 'entry.ts'),
    'const agent = createAgent();\nagent.run();\n',
  );

  const sandbox = new LocalSandbox({root, isolation: 'none'});
  const tool = codeGuideTools({threadDir}).tools[SHOW_CODE_GUIDE]!;

  const run = (
    raw: unknown = input,
    callId = 'call_1',
    executionSandbox = sandbox,
    signal = new AbortController().signal,
  ) => {
    const parsed = tool.spec.parse(raw);
    if (!parsed.ok) throw new Error(parsed.error);

    return tool.run(parsed.input, {
      sandbox: executionSandbox,
      callId,
      signal,
      onOutput: () => {},
    });
  };

  return {base, root, threadDir, sandbox, tool, run};
}

test('a guide saves full files once and keeps the original evidence after edits or deletion', async t => {
  const {root, threadDir, run} = await setup(t);
  const result = await run({
    ...input,
    references: [
      reference(),
      {...reference('./entry.ts', 2, 2), title: 'Run it'},
    ],
  });

  assert.equal(result.ok, true, result.output);
  assert.doesNotMatch(result.output, /createAgent/);
  await writeFile(join(root, 'entry.ts'), 'changed');
  const guide = await readCodeGuide(threadDir, 'call_1');
  assert.equal(guide.files.length, 1);
  assert.equal(guide.files[0]!.path, 'project/entry.ts');
  assert.equal(
    guide.files[0]!.text,
    'const agent = createAgent();\nagent.run();\n',
  );

  assert.deepEqual(
    guide.references.map(r => r.file),
    [0, 0],
  );

  assert.deepEqual(
    guide.references.map(r => r.title),
    ['Start the agent', 'Run it'],
  );

  assert.equal(guide.question, input.question);
  await unlink(join(root, 'entry.ts'));
  assert.deepEqual(await readCodeGuide(threadDir, 'call_1'), guide);
});

const boxes = {
  type: 'diagram' as const,
  direction: 'lr' as const,
  groups: [{label: 'Host', nodes: ['tool']}],
  nodes: [
    {id: 'agent', label: 'Agent', kind: 'start' as const},
    {
      id: 'tool',
      label: 'Tool',
      path: 'entry.ts',
      note: 'Saves </script> safely',
    },
  ],
  edges: [{from: 'agent', to: 'tool', label: 'calls'}],
  steps: [{text: 'The agent calls the tool.', edges: [['agent', 'tool']]}],
};

test('a step diagram must only use the nodes or actors it declares', () => {
  assert.equal(GuideDiagram.safeParse(boxes).success, true);
  assert.equal(
    GuideDiagram.safeParse({
      type: 'sequence',
      actors: ['UI', 'Host'],
      messages: [{from: 'UI', to: 'Host', label: 'show_code_guide'}],
    }).success,
    true,
  );

  for (const bad of [
    {...boxes, edges: [{from: 'agent', to: 'missing'}]},
    {...boxes, groups: [{label: 'Host', nodes: ['missing']}]},
    {...boxes, steps: [{text: 'x', nodes: ['missing']}]},
    {...boxes, nodes: [...boxes.nodes, {id: 'tool', label: 'Again'}]},
    {...boxes, nodes: []},
    {
      type: 'sequence',
      actors: ['UI', 'Host'],
      messages: [{from: 'UI', to: 'DB', label: 'x'}],
    },
    {
      type: 'sequence',
      actors: ['UI', 'UI'],
      messages: [{from: 'UI', to: 'UI', label: 'x'}],
    },
    {type: 'mermaid', code: 'graph TD'},
  ]) {
    const parsed = GuideDiagram.safeParse(bad);
    assert.equal(parsed.success, false, JSON.stringify(bad));
  }

  const unknown = GuideDiagram.safeParse({
    ...boxes,
    edges: [{from: 'agent', to: 'missing'}],
  });

  assert.match(unknown.error?.issues[0]?.message ?? '', /node "missing"/);
});

test('a step diagram is saved in the snapshot and as a kit page for that step only', async t => {
  const {threadDir, run} = await setup(t);
  const result = await run({
    ...input,
    references: [
      reference(),
      {...reference('entry.ts', 2, 2), title: 'Run it', diagram: boxes},
    ],
  });

  assert.equal(result.ok, true, result.output);
  const guide = await readCodeGuide(threadDir, 'call_1');
  assert.equal(guide.references[0]!.diagram, undefined);
  assert.deepEqual(guide.references[1]!.diagram, boxes);

  const dir = join(threadDir, 'previews', previewKey('call_1'));
  assert.equal(await readPreviewFileBytes(dir, 'step-1.html'), null);
  const page = (await readPreviewFileBytes(dir, 'step-2.html'))!.toString();
  assert.match(page, /window\.canvas|canvas = /);
  assert.match(page, /canvas\.diagram\('#step-diagram', \{"direction":"lr"/);
  // The note's text can't end the page's script early.
  assert.doesNotMatch(page, /Saves <\/script>/);
  assert.match(page, /Saves \\u003c\/script>/);
});

test('diagramPage escapes HTML tags in step captions', () => {
  const page = diagramPage('Caption escaping', {
    type: 'diagram',
    nodes: [{id: 'a', label: 'A'}],
    steps: [{text: 'Renders <UserCard> & <Badge>', nodes: ['a']}],
  });

  assert.match(page, /Renders &lt;UserCard&gt; &amp; &lt;Badge&gt;/);
  assert.doesNotMatch(page, /<UserCard>/);
});

test('a duplicate call with different diagrams leaves existing previews intact', async t => {
  const {threadDir, run} = await setup(t);
  const firstDiagram: GuideDiagram = {
    type: 'diagram',
    nodes: [{id: 'a', label: 'Original Node'}],
  };

  const secondDiagram: GuideDiagram = {
    type: 'diagram',
    nodes: [{id: 'b', label: 'Replacement Node'}],
  };

  assert.equal(
    (
      await run({
        ...input,
        references: [{...reference(), diagram: firstDiagram}],
      })
    ).ok,
    true,
  );

  assert.equal(
    (
      await run({
        ...input,
        references: [{...reference(), diagram: secondDiagram}],
      })
    ).ok,
    false,
  );

  const dir = join(threadDir, 'previews', previewKey('call_1'));
  const previewBytes = await readPreviewFileBytes(dir, 'step-1.html');
  assert.ok(previewBytes);
  const previewHtml = previewBytes.toString();
  assert.match(previewHtml, /Original Node/);
  assert.doesNotMatch(previewHtml, /Replacement Node/);
});

test('a guide without diagrams writes no preview folder', async t => {
  const {threadDir, run} = await setup(t);
  assert.equal((await run()).ok, true);
  await assert.rejects(readdir(join(threadDir, 'previews')), /ENOENT/);
});

test('new versions capture new contents without overwriting an earlier call', async t => {
  const {root, threadDir, run} = await setup(t);
  assert.equal((await run()).ok, true);
  await writeFile(join(root, 'entry.ts'), 'new\nversion\n');
  assert.equal((await run({...input, group: 'harness'}, 'call_2')).ok, true);
  assert.notEqual(
    (await readCodeGuide(threadDir, 'call_1')).files[0]!.text,
    (await readCodeGuide(threadDir, 'call_2')).files[0]!.text,
  );

  assert.equal((await run()).ok, false);
  assert.match(
    (await readCodeGuide(threadDir, 'call_1')).files[0]!.text,
    /createAgent/,
  );
});

test('line ranges must be positive, ordered, non-empty and within the saved file', async t => {
  const {run, threadDir} = await setup(t);
  for (const refs of [
    [],
    [reference('entry.ts', 0, 2)],
    [reference('entry.ts', 2, 1)],
    [reference('entry.ts', 1.5, 2)],
    [reference('entry.ts', 1, 201)],
  ])
    assert.equal(
      CodeGuideInput.safeParse({...input, references: refs}).success,
      false,
    );
  const result = await run({
    ...input,
    references: [reference('entry.ts', 1, 3)],
  });

  assert.equal(result.ok, false);
  assert.match(result.output, /outside.*2 lines/);
  await assert.rejects(readCodeGuide(threadDir, 'call_1'), /ENOENT/);
});

test('files outside the sandbox and escaping symlinks cannot be captured', async t => {
  const {base, root, run} = await setup(t);
  await writeFile(join(base, 'private.ts'), 'private\n');
  for (const path of ['../private.ts', join(base, 'private.ts')])
    assert.equal(
      (await run({...input, references: [reference(path, 1, 1)]})).ok,
      false,
    );
  await symlink(join(base, 'private.ts'), join(root, 'escape.ts'));
  assert.equal(
    (await run({...input, references: [reference('escape.ts', 1, 1)]})).ok,
    false,
  );
});

test('large and binary files fail without publishing a partial guide', async t => {
  const {root, threadDir, run} = await setup(t);
  await writeFile(join(root, 'large.ts'), 'x'.repeat(MAX_GUIDE_FILE_BYTES + 1));
  await writeFile(join(root, 'binary.ts'), 'x\0y');

  for (const path of ['large.ts', 'binary.ts']) {
    const result = await run({
      ...input,
      references: [reference(), reference(path, 1, 1)],
    });

    assert.equal(result.ok, false);
    await assert.rejects(readCodeGuide(threadDir, 'call_1'), /ENOENT/);
  }
});

test('valid source can contain a Unicode replacement character', async t => {
  const {root, threadDir, run} = await setup(t);
  const text = 'const replacement = "\uFFFD";\nagent.run();\n';
  await writeFile(join(root, 'entry.ts'), text);
  assert.equal((await run()).ok, true);
  assert.equal((await readCodeGuide(threadDir, 'call_1')).files[0]!.text, text);
});

test('the total snapshot size is bounded across files', async t => {
  const {root, run} = await setup(t);
  const references = [];

  for (let i = 0; i < 6; i++) {
    const path = `file-${i}.ts`;
    await writeFile(join(root, path), 'x'.repeat(MAX_GUIDE_FILE_BYTES));
    references.push(reference(path, 1, 1));
  }

  const result = await run({...input, references});
  assert.equal(result.ok, false);
  assert.match(result.output, /5 MB/);
});

test('an aborted call does not save a guide', async t => {
  const {run, sandbox, threadDir} = await setup(t);
  const controller = new AbortController();
  controller.abort();
  assert.equal(
    (await run(input, 'call_1', sandbox, controller.signal)).ok,
    false,
  );

  await assert.rejects(readCodeGuide(threadDir, 'call_1'));
});

test('multi-folder references retain their mount names', async t => {
  const {base, root, run, threadDir} = await setup(t);
  const other = join(base, 'other');
  await mkdir(other);
  await writeFile(join(other, 'entry.ts'), 'other file\n');
  const sandbox = new LocalSandbox({
    mounts: [
      {name: 'api', path: root},
      {name: 'web', path: other},
    ],
    isolation: 'none',
  });

  assert.equal(
    (
      await run(
        {
          ...input,
          references: [
            reference('api/entry.ts'),
            reference('web/entry.ts', 1, 1),
          ],
        },
        'call_1',
        sandbox,
      )
    ).ok,
    true,
  );

  assert.deepEqual(
    (await readCodeGuide(threadDir, 'call_1')).files.map(f => f.path),
    ['api/entry.ts', 'web/entry.ts'],
  );
});

test('cloud source is read through the sandbox, never the host filesystem', async t => {
  const {sandbox, run, threadDir} = await setup(t);
  let reads = 0;
  const remote = new Proxy(sandbox, {
    get(target, key) {
      if (key === 'locate')
        return () => [
          {
            mount: {name: 'cloud', path: '/remote/repo'},
            abs: '/remote/repo/entry.ts',
          },
        ];
      if (key === 'stat') return async () => ({size: 12, mtimeMs: 0});

      if (key === 'readFile')
        return async () => {
          reads++;

          return 'remote\nfile\n';
        };

      return Reflect.get(target, key);
    },
  });

  assert.equal((await run(input, 'call_1', remote)).ok, true);
  const guide = await readCodeGuide(threadDir, 'call_1');
  assert.equal(reads, 1);
  assert.equal(guide.files[0]!.text, 'remote\nfile\n');
  assert.equal(guide.files[0]!.path, 'cloud/entry.ts');
});

test('a remote client can retrieve saved guides and cannot name arbitrary paths', async t => {
  const {base, sandbox} = await setup(t);
  const host = await createHost({
    env: testEnv(join(base, 'data')),
    loadCatalog: false,
  });

  const client = connectInMemory(
    host.dispatcher(() => ({}) as never),
    host.events,
    {remote: true},
  );

  try {
    await client.invoke('createProject', {
      name: 'demo',
      sources: [{kind: 'folder', path: sandbox.mounts[0]!.path}],
    });

    const workspace = await client.invoke('getWorkspace');
    const project = workspace.projects.find(p => p.name === 'demo')!;
    const meta = host.context.store.createThread(project.id, 'Guide');
    const tool = codeGuideTools({
      threadDir: host.context.store.attachmentsDir(meta.id),
    }).tools[SHOW_CODE_GUIDE]!;

    const parsed = tool.spec.parse(input);
    assert.ok(parsed.ok);
    assert.equal(
      (
        await tool.run(parsed.input, {
          sandbox,
          callId: 'call_1',
          signal: new AbortController().signal,
          onOutput: () => {},
        })
      ).ok,
      true,
    );

    assert.equal(
      (await client.invoke('getCodeGuide', meta.id, 'call_1')).title,
      input.title,
    );

    await assert.rejects(
      client.invoke('getCodeGuide', meta.id, '../../private'),
      /ENOENT/,
    );

    await assert.rejects(
      client.invoke('getCodeGuide', 'missing', 'call_1'),
      /Thread not found/,
    );

    const fork = await host.context.store.forkThread(meta.id, 1, () => ({
      events: [],
      history: [],
    }));

    host.context.store.deleteThread(meta.id);
    const copied = await client.invoke('getCodeGuide', fork.id, 'call_1');
    assert.equal(copied.title, input.title);
    assert.match(copied.files[0]!.text, /createAgent/);
  } finally {
    client.close();
    await host.dispose(100);
  }
});

test('cross-thread discovery lists successful guide versions, not failed calls', () => {
  const events = ['a', 'b', 'c'].flatMap((callId, i) => [
    {
      type: 'tool.started',
      callId,
      tool: SHOW_CODE_GUIDE,
      input: {...input, group: 'harness', title: `Guide ${i + 1}`},
    },
    {type: 'tool.finished', callId, ok: i < 2, output: '', summary: ''},
  ]);

  assert.deepEqual(artifactsIn(events as never), [
    {group: 'harness', title: 'Guide 2', kind: 'code-guide', versions: 2},
  ]);
});
