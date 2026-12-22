import assert from 'node:assert/strict';
import {test} from 'node:test';

import {invokes} from '@n8n-werk/protocol/host-api/ipc';
import {
  invokeChannels,
  pushChannels,
} from '@n8n-werk/protocol/host-api/ipc-channels';

const parse = (name: keyof typeof invokes, ...args: unknown[]) =>
  invokes[name].args.parse(args);

test('every channel is unique', () => {
  const channels = [
    ...Object.values(invokeChannels),
    ...Object.values(pushChannels),
  ];

  assert.equal(new Set(channels).size, channels.length);
  for (const c of channels) assert.match(c, /^[a-z]+:[a-z-]+$/);
});

test('thread import accepts the picker or pending desktop link, never a URL or file path', () => {
  assert.deepEqual(parse('openThreadImport'), []);
  assert.deepEqual(parse('openThreadImport', 'devhub'), ['devhub']);
  assert.throws(() => parse('openThreadImport', 'https://example.com'));
  assert.throws(() => parse('openThreadImport', '/tmp/file.loopthread'));
});

test('a pull request comment goes only to a pull request URL', () => {
  const place = {projectId: 'p', worktreeId: null};
  parse('postPrComment', place, 'https://github.com/o/r/pull/42', 'Nice');
  assert.throws(() => parse('postPrComment', place, 42, 'Nice'));
  assert.throws(() => parse('postPrComment', place, '--repo=x/y', 'Nice'));
  assert.throws(() =>
    parse('postPrComment', place, 'https://github.com/o/r/issues/42', 'Nice'),
  );
});

test('renderer input is checked for shape before it reaches the store', () => {
  assert.throws(() =>
    parse('updateModel', 'm', {credentialId: 'x', apiKey: 'sneaky'}),
  );

  assert.throws(() =>
    parse('addCredential', {name: 'x', providerId: 'anthropic', apiKey: 5}),
  );

  assert.throws(() => parse('addModels', {kind: 'catalog'}));
  assert.throws(() =>
    parse('addModels', [
      {
        kind: 'custom',
        name: 'x',
        modelId: 'y',
        contextWindow: 1e12,
        reasoning: [],
      },
    ]),
  );

  assert.deepEqual(parse('updateModel', 'm', {credentialId: null}), [
    'm',
    {credentialId: null},
  ]);
});

test('replacement key tests require an enabled model id and a bounded, non-blank key', () => {
  assert.deepEqual(parse('testModelKey', 'm', ' new-key '), ['m', 'new-key']);
  assert.throws(() => parse('testModelKey', '', 'key'));
  assert.throws(() => parse('testModelKey', 'm', '   '));
  assert.throws(() => parse('testModelKey', 'm', 'x'.repeat(4097)));
  assert.throws(() => parse('testModelKey', 'm', {apiKey: 'key'}));
  assert.throws(() =>
    parse('testModelKey', 'm', 'key', 'https://elsewhere.test'),
  );
});

test('ids must be non-empty strings and extra arguments are rejected', () => {
  assert.throws(() => parse('removeModel', ''));
  assert.throws(() => parse('removeModel', 5));
  assert.throws(() => parse('removeModel', 'a', 'b'));
  assert.throws(() => parse('getSettings', 'unexpected'));
});

test('source inputs from the renderer are validated', () => {
  const project = (sources: unknown) =>
    parse('createProject', {name: 'p', sources});

  assert.deepEqual(project([{kind: 'folder', path: '/a'}]), [
    {name: 'p', sources: [{kind: 'folder', path: '/a'}]},
  ]);

  assert.doesNotThrow(() => project([{kind: 'folder', path: 'C:\\work'}]));
  assert.throws(
    () => project([{kind: 'folder', path: 'relative'}]),
    /absolute path/,
  );

  assert.throws(() => project([{kind: 'note', text: 'hi'}]));
  assert.throws(() => project('nope'));
});

test('MCP requests are validated before they reach config files', () => {
  const save = (name: string, config: unknown) =>
    parse('mcp', {type: 'mcp.save', scope: 'global', name, config});

  assert.doesNotThrow(() =>
    save('github', {command: 'npx', args: ['-y', 'server']}),
  );

  assert.throws(() => save('../escape', {command: 'npx'}), /Server names/);
  assert.throws(
    () => save('both', {command: 'npx', url: 'https://x'}),
    /not both/,
  );

  assert.throws(() => save('neither', {}), /command or a url/);
  assert.throws(() =>
    parse('mcp', {type: 'mcp.setSecret', name: 'not a name', value: 'x'}),
  );

  assert.throws(() => parse('mcp', {type: 'mcp.trust'}));

  const draft = {
    type: 'mcp.list',
    projectId: 'draft',
    projectDirs: ['/new-workspace'],
  };

  assert.deepEqual(parse('mcp', draft), [draft]);
  assert.throws(
    () =>
      parse('mcp', {
        ...draft,
        projectDirs: ['relative'],
      }),
    /absolute path/,
  );
});

test('catalog lookups take an optional query or id', () => {
  assert.deepEqual(parse('mcpCatalog', {}), [{}]);
  assert.deepEqual(parse('mcpCatalog', {query: 'github'}), [{query: 'github'}]);
  assert.throws(() => parse('mcpCatalog', {query: 5}));
  assert.throws(() => parse('mcpCatalog', {query: 'x'.repeat(201)}));
  assert.throws(() => parse('mcpCatalog'));
});

test('skill lookups take an optional project id', () => {
  assert.deepEqual(parse('skills', {}), [{}]);
  assert.deepEqual(parse('skills', {projectId: 'p1'}), [{projectId: 'p1'}]);
  assert.throws(() => parse('skills', {projectId: 5}));
  assert.throws(() => parse('skills'));
  assert.doesNotThrow(() =>
    parse('openSkill', {file: '/a/SKILL.md', action: 'reveal'}),
  );

  assert.throws(() =>
    parse('openSkill', {file: '/a/SKILL.md', action: 'delete'}),
  );

  assert.throws(() => parse('openSkill', {file: '', action: 'open'}));
});

test('settings requests are validated, and the old settings calls share their inputs', () => {
  assert.doesNotThrow(() =>
    parse('settings', {type: 'settings.setPolicy', policy: 'auto'}),
  );

  assert.throws(() =>
    parse('settings', {type: 'settings.setPolicy', policy: 'anything-goes'}),
  );

  assert.doesNotThrow(() =>
    parse('settings', {
      type: 'settings.addCredential',
      credential: {name: '', providerId: 'openai', apiKey: 'k'},
    }),
  );

  assert.throws(() =>
    parse('settings', {
      type: 'settings.updateModel',
      modelId: 'm',
      update: {apiKey: 'sneaky'},
    }),
  );

  assert.throws(() =>
    parse('settings', {type: 'settings.addModels', models: []}),
  );

  assert.throws(() =>
    parse('settings', {type: 'settings.selectModel', modelId: ''}),
  );
});

test('session messages use the protocol schema', () => {
  assert.throws(() => parse('send', {type: 'session.message', text: ''}));
  assert.deepEqual(parse('send', {type: 'session.cancel'}), [
    {type: 'session.cancel'},
  ]);
});

test('attachments are absolute paths or bounded pasted bytes', () => {
  const send = (attachments: unknown[], text = '') =>
    parse('sendMessage', {text, attachments});

  assert.ok(send([{path: '/Users/me/a.png'}]));
  assert.ok(
    send([
      {name: 'pasted.png', mediaType: 'image/png', data: new Uint8Array(3)},
    ]),
  );

  assert.throws(() => send([]));
  assert.throws(() => send([{path: 'a.png'}]));
  assert.throws(() => send([{path: '/a.png', data: new Uint8Array(1)}]));
  assert.throws(() =>
    send([
      {
        name: 'x',
        mediaType: 'image/png',
        data: new Uint8Array(20 * 1024 * 1024 + 1),
      },
    ]),
  );

  assert.throws(() =>
    send(
      Array.from({length: 11}, () => ({path: '/a.png'})),
      'hi',
    ),
  );

  assert.throws(() => parse('attachmentPreview', 'thread', '../../etc/passwd'));
});

test('an approval may carry the proposal as the user changed it, validated like any MCP request', () => {
  const answer = (request: unknown) =>
    parse('send', {
      type: 'approval.respond',
      requestId: 'r1',
      decision: 'approve',
      revised: {kind: 'app', proposal: {domain: 'mcp', request}},
    });

  assert.doesNotThrow(() =>
    answer({
      type: 'mcp.save',
      scope: 'global',
      projectId: 'p1',
      name: 'langsmith',
      config: {command: 'uvx'},
    }),
  );

  assert.throws(() =>
    answer({
      type: 'mcp.save',
      scope: 'global',
      name: '../escape',
      config: {command: 'uvx'},
    }),
  );

  assert.throws(() =>
    answer({type: 'mcp.setSecret', name: 'not a name', value: 'x'}),
  );
});
