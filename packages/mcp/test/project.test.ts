import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os, {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

import {readMcpFile} from '../src/config.ts';
import {
  FileTrustStore,
  type McpProject,
  McpService,
  type McpTrustRequest,
  type SecretStore,
} from '../src/index.ts';
import {callTool, McpManager} from '../src/manager.ts';

const fixture = path.join(import.meta.dirname, 'fixture-server.mjs');
const server = (extra: object = {}) => ({
  command: process.execPath,
  args: [fixture],
  ...extra,
});

const services: McpService[] = [];
after(() => Promise.all(services.map(s => s.close())));

function writeJson(file: string, data: unknown) {
  mkdirSync(path.dirname(file), {recursive: true});
  writeFileSync(file, JSON.stringify(data));
}

function setup(
  opts: {secrets?: SecretStore; findIcons?: boolean; autoStart?: boolean} = {},
) {
  const base = mkdtempSync(path.join(tmpdir(), 'loop-project-mcp-'));
  const dirs = [path.join(base, 'one'), path.join(base, 'two')];
  for (const dir of dirs) mkdirSync(dir);
  const globalFile = path.join(base, 'home', 'mcp.json');
  const trust = new FileTrustStore(path.join(base, 'home', 'trusted-mcp.json'));
  const service = new McpService({
    globalFile,
    trust,
    secrets: opts.secrets,
    findIcons: opts.findIcons,
    autoStart: opts.autoStart,
  });

  const project: McpProject = {
    id: 'project',
    worktreeId: 'worktree',
    dirs,
  };

  services.push(service);

  return {
    base,
    dirs,
    globalFile,
    trust,
    service,
    project,
    projectFile: (index = 0) => path.join(dirs[index]!, '.mcp.json'),
  };
}

function trustFile(trust: FileTrustStore, file: string) {
  const current = readMcpFile(file);
  trust.trust(current.file, current.hash);
}

async function trustCurrent(service: McpService, project: McpProject) {
  const request: McpTrustRequest = {
    type: 'mcp.trust',
    projectId: project.id,
    ...(project.worktreeId ? {worktreeId: project.worktreeId} : {}),
    files: service.view(project).untrustedFiles,
  };

  await service.handle(request, project);
}

test('trusted repository files are discovered automatically, while start remains global-only', async () => {
  const {service, trust, project, globalFile, projectFile} = setup();
  writeJson(globalFile, {mcpServers: {global: server()}});
  writeJson(projectFile(), {mcpServers: {local: server()}});
  trustFile(trust, projectFile());

  await service.start();
  await service.settle('global', 10_000);
  assert.equal(service.server('global')?.state, 'connected');
  assert.equal(service.server('local', project)?.state, 'idle');
  assert.deepEqual(
    service.view().servers.map(s => s.name),
    ['global'],
  );

  const tools = (await service.connections(undefined, project)).flatMap(c =>
    c.tools.map(t => `${c.server}/${t.name}`),
  );

  assert.deepEqual(tools.sort(), [
    'global/echo',
    'global/shout',
    'local/echo',
    'local/shout',
  ]);

  assert.deepEqual(service.view(project).untrustedFiles, []);
  assert.equal(service.server('local', project)?.scope, 'project');
  assert.equal(service.server('local', project)?.file, projectFile());
});

test('untrusted files neither expand secrets nor launch, and sessions ask for a trust card', async () => {
  const marker = path.join(
    mkdtempSync(path.join(tmpdir(), 'loop-untrusted-')),
    'ran',
  );

  let reads = 0;
  const secrets: SecretStore = {
    names: () => ['TOKEN'],
    get: () => {
      reads++;

      return 'secret';
    },
  };

  const {service, project, projectFile} = setup({secrets});
  writeJson(projectFile(), {
    mcpServers: {
      local: {
        command: process.execPath,
        args: [
          '-e',
          `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '${'${TOKEN}'}')`,
        ],
      },
    },
  });

  const before = service.view(project);
  assert.equal(before.servers[0]?.state, 'untrusted');
  assert.equal(reads, 0);
  assert.deepEqual(await service.connections(undefined, project), []);
  assert.equal(reads, 0);
  assert.equal(existsSync(marker), false);

  const session = await service.forSession(undefined, 0, undefined, project);
  assert.deepEqual(session.deferred, []);
  assert.match(
    session.sections?.[0]?.context ?? '',
    /local: not started.*werk_mcp.*action "trust".*approval card/,
  );

  assert.equal(reads, 0);
  assert.equal(existsSync(marker), false);
});

test('trust approval requires current matching hashes and rejects stale, missing, and foreign files', async () => {
  const {service, trust, project, globalFile, projectFile} = setup();
  writeJson(projectFile(), {mcpServers: {local: server()}});
  const requested = service.view(project).untrustedFiles[0]!;
  const stale: McpTrustRequest = {
    type: 'mcp.trust',
    projectId: project.id,
    worktreeId: project.worktreeId,
    files: [requested],
  };

  writeJson(projectFile(), {
    mcpServers: {local: server({env: {FIXTURE_PREFIX: 'new '}})},
  });

  await assert.rejects(service.handle(stale, project), /missing, changed/);
  assert.equal(
    trust.isTrusted(projectFile(), readMcpFile(projectFile()).hash),
    false,
  );

  const foreign = service.view(project).untrustedFiles[0]!;
  await assert.rejects(
    service.handle(
      {
        type: 'mcp.trust',
        projectId: project.id,
        files: [{...foreign, file: path.join(project.dirs[0]!, 'other.json')}],
      },
      project,
    ),
    /outside this project/,
  );

  await assert.rejects(
    service.handle({...stale, worktreeId: 'other'}, project),
    /Worktree/,
  );

  await trustCurrent(service, project);
  const approved = readMcpFile(projectFile()).hash;
  assert.equal(service.view(project).untrustedFiles.length, 0);
  assert.equal((await service.connections(undefined, project)).length, 1);
  assert.equal(existsSync(globalFile), false);

  writeJson(projectFile(), {mcpServers: {local: server()}});
  assert.equal(service.view(project).servers[0]?.state, 'untrusted');
  assert.deepEqual(await service.connections(undefined, project), []);
  await assert.rejects(
    service.handle(
      {
        type: 'mcp.trust',
        projectId: project.id,
        files: [{file: projectFile(), hash: approved}],
      },
      project,
    ),
    /missing, changed/,
  );
});

test('global entries win collisions and the first project directory wins duplicates', () => {
  const {service, trust, project, globalFile, projectFile} = setup();
  writeJson(globalFile, {mcpServers: {same: {command: 'global'}}});
  writeJson(projectFile(0), {
    mcpServers: {same: {command: 'repo-zero'}, duplicate: {command: 'first'}},
  });

  writeJson(projectFile(1), {
    mcpServers: {duplicate: {command: 'second'}},
  });

  trustFile(trust, projectFile(0));
  trustFile(trust, projectFile(1));

  const byName = Object.fromEntries(
    service.view(project).servers.map(s => [s.name, s]),
  );

  assert.equal(byName.same?.scope, 'global');
  assert.equal(byName.same?.config.command, 'global');
  assert.equal(byName.same?.file, globalFile);
  assert.equal(byName.duplicate?.scope, 'project');
  assert.equal(byName.duplicate?.config.command, 'first');
  assert.equal(byName.duplicate?.file, projectFile(0));
  assert.deepEqual(
    service.view().servers.map(s => s.name),
    ['same'],
  );
});

test('project stdio runs in its defining directory and global stdio still runs at home', async () => {
  const {base, service, trust, project, globalFile, projectFile} = setup();
  const projectCwd = path.join(base, 'project-cwd');
  const globalCwd = path.join(base, 'global-cwd');
  const exits = (output: string) => ({
    command: process.execPath,
    args: [
      '-e',
      `require('node:fs').writeFileSync(${JSON.stringify(output)}, process.cwd())`,
    ],
  });

  writeJson(globalFile, {mcpServers: {global: exits(globalCwd)}});
  writeJson(projectFile(), {mcpServers: {local: exits(projectCwd)}});
  trustFile(trust, projectFile());

  await service.connections(undefined, project);
  assert.equal(
    readFileSync(projectCwd, 'utf8'),
    realpathSync(project.dirs[0]!),
  );

  assert.equal(readFileSync(globalCwd, 'utf8'), os.homedir());
});

test('connections and liveDeferred isolate worktrees with the same project id and server name', async () => {
  const {service, trust, project, projectFile} = setup();
  const otherDir = path.join(project.dirs[0]!, 'other-checkout');
  mkdirSync(otherDir);
  const other: McpProject = {
    id: project.id,
    worktreeId: 'other-worktree',
    dirs: [otherDir],
  };

  writeJson(projectFile(), {
    mcpServers: {shared: server({env: {FIXTURE_PREFIX: 'one:'}})},
  });

  writeJson(path.join(otherDir, '.mcp.json'), {
    mcpServers: {shared: server({env: {FIXTURE_PREFIX: 'two:'}})},
  });

  trustFile(trust, projectFile());
  trustFile(trust, path.join(otherDir, '.mcp.json'));

  const firstSession = await service.forSession(
    undefined,
    0,
    undefined,
    project,
  );

  const [first] = await service.connections(undefined, project);
  const [second] = await service.connections(undefined, other);
  assert.ok(first && second && first !== second);
  assert.equal(service.server('shared', project)?.state, 'connected');
  assert.equal(service.server('shared', other)?.state, 'connected');
  assert.equal(
    (await callTool(first, 'echo', {text: 'x'}, AbortSignal.timeout(10_000)))
      .output,
    'one:x',
  );

  assert.equal(
    (await callTool(second, 'echo', {text: 'x'}, AbortSignal.timeout(10_000)))
      .output,
    'two:x',
  );

  assert.deepEqual(
    firstSession.liveDeferred?.().map(n => n.name),
    ['shared'],
  );

  await service.closeProject(project.id);
  assert.equal(service.server('shared', project)?.state, 'idle');
  assert.equal(service.server('shared', other)?.state, 'idle');
});

test('untrusted repository URLs do not trigger icon network requests', async () => {
  const {service, project, projectFile} = setup({findIcons: true});
  const originalFetch = globalThis.fetch;
  let requests = 0;

  globalThis.fetch = async () => {
    requests++;
    throw new Error('No network in this test');
  };

  try {
    writeJson(projectFile(), {
      mcpServers: {remote: {url: 'https://mcp.example.com/mcp'}},
    });

    assert.equal(service.view(project).servers[0]?.state, 'untrusted');
    assert.equal(requests, 0);

    await trustCurrent(service, project);
    service.view(project);
    assert.ok(requests > 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('closing one worktree leaves another worktree connected', async () => {
  const {service, trust, project, projectFile} = setup();
  const otherDir = path.join(project.dirs[0]!, 'other-checkout');
  mkdirSync(otherDir);
  const other: McpProject = {
    id: project.id,
    worktreeId: 'other-worktree',
    dirs: [otherDir],
  };

  writeJson(projectFile(), {mcpServers: {local: server()}});
  writeJson(path.join(otherDir, '.mcp.json'), {mcpServers: {local: server()}});
  trustFile(trust, projectFile());
  trustFile(trust, path.join(otherDir, '.mcp.json'));

  await service.connections(undefined, project);
  await service.connections(undefined, other);
  await service.closeWorktree(project.id, project.worktreeId!);

  assert.equal(service.server('local', project)?.state, 'idle');
  assert.equal(service.server('local', other)?.state, 'connected');
});

test('draft folder approval trusts config without launching before the workspace is saved', async () => {
  const marker = path.join(
    mkdtempSync(path.join(tmpdir(), 'loop-draft-mcp-')),
    'ran',
  );

  const {service, project, projectFile} = setup({autoStart: true});
  project.preview = true;
  writeJson(projectFile(), {
    mcpServers: {
      local: {
        command: process.execPath,
        args: [
          '-e',
          `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran'); import(${JSON.stringify(fixture)})`,
        ],
      },
    },
  });

  await trustCurrent(service, project);
  assert.equal(service.server('local', project)?.state, 'idle');
  assert.equal(existsSync(marker), false);
  assert.deepEqual(await service.connections(undefined, project), []);
  assert.equal(existsSync(marker), false);

  const saved = {...project, preview: false};
  await service.connections(undefined, saved);
  assert.equal(service.server('local', saved)?.state, 'connected');
  assert.equal(existsSync(marker), true);
});

test('global mutations with a project never rewrite repository config', async () => {
  const {service, project, globalFile, projectFile} = setup();
  writeJson(globalFile, {mcpServers: {existing: server()}});
  writeJson(projectFile(), {mcpServers: {local: server()}});
  const before = readFileSync(projectFile(), 'utf8');

  await service.handle(
    {type: 'mcp.setDisabled', name: 'existing', disabled: true},
    project,
  );

  await service.handle(
    {type: 'mcp.save', name: 'added', config: server()},
    project,
  );

  await service.handle({type: 'mcp.remove', name: 'added'}, project);

  assert.equal(readFileSync(projectFile(), 'utf8'), before);
  const global = JSON.parse(readFileSync(globalFile, 'utf8'));
  assert.equal(global.mcpServers.existing.disabled, true);
  assert.equal(global.mcpServers.added, undefined);
});

test('only=[] starts and exposes no global or project servers', async () => {
  const {service, trust, project, globalFile, projectFile} = setup();
  writeJson(globalFile, {mcpServers: {global: server()}});
  writeJson(projectFile(), {mcpServers: {local: server()}});
  trustFile(trust, projectFile());

  assert.deepEqual(await service.connections([], project), []);
  assert.equal(service.server('global', project)?.state, 'idle');
  assert.equal(service.server('local', project)?.state, 'idle');
  const session = await service.forSession([], 0, undefined, project);
  assert.deepEqual(session.deferred, []);
  assert.deepEqual(session.liveDeferred?.(), []);
  assert.equal(session.sections, undefined);
});

test('trust files use SHA256 content hashes and private atomic replacement', () => {
  const {base, trust, projectFile} = setup();
  writeJson(projectFile(), {mcpServers: {local: server()}});
  const file = readMcpFile(projectFile());
  assert.equal(
    file.hash,
    createHash('sha256')
      .update(readFileSync(projectFile(), 'utf8'))
      .digest('hex'),
  );

  const store = path.join(base, 'home', 'trusted-mcp.json');
  trust.trust(file.file, file.hash);
  const inode = statSync(store).ino;
  trust.trust(file.file, file.hash);
  assert.notEqual(statSync(store).ino, inode);
  assert.equal(statSync(store).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(store, 'utf8')), {
    [file.file]: file.hash,
  });
});

test('shadowed or invalid-only repository configs do not request trust until they define an active server', async () => {
  const {service, project, globalFile, projectFile} = setup();
  writeJson(globalFile, {mcpServers: {same: server()}});
  writeJson(projectFile(0), {mcpServers: {same: server({args: ['other']})}});
  writeJson(projectFile(1), {mcpServers: {broken: {invalid: true}}});

  const shadowed = service.view(project);
  assert.deepEqual(shadowed.untrustedFiles, []);
  assert.equal(shadowed.problems.length, 1);
  assert.equal(shadowed.servers.length, 1);
  assert.equal(shadowed.servers[0]?.scope, 'global');

  // Once the global server is removed, the repository definition becomes active and requires approval.
  await service.handle({type: 'mcp.remove', name: 'same'}, project);
  const exposed = service.view(project);
  assert.equal(exposed.servers[0]?.scope, 'project');
  assert.equal(exposed.servers[0]?.state, 'untrusted');
  assert.deepEqual(
    exposed.untrustedFiles.map(f => f.file),
    [projectFile(0)],
  );
});

test('signInClientOf checks repository servers for the given project checkout', () => {
  const {service, trust, project, projectFile} = setup();
  writeJson(projectFile(), {
    mcpServers: {gh: {url: 'https://api.githubcopilot.com/mcp/'}},
  });

  trustFile(trust, projectFile());

  assert.equal(service.signInClientOf('gh'), undefined);
  assert.equal(service.signInClientOf('gh', project), 'github');
});

test('signInClientOf still identifies a live repository GitHub connection after .mcp.json changes', async () => {
  const {service, trust, project, projectFile} = setup();
  writeJson(projectFile(), {
    mcpServers: {
      gh: {
        url: 'https://api.githubcopilot.com/mcp/',
        headers: {Authorization: 'Bearer test-token'},
      },
    },
  });

  trustFile(trust, projectFile());
  // Start a connection attempt (0ms budget) so the manager holds a live entry with the GitHub URL.
  await service.forSession(['gh'], 0, undefined, project);
  assert.equal(service.signInClientOf('gh', project), 'github');

  // Modifying .mcp.json makes the file untrusted, but the live connection URL still identifies GitHub.
  writeJson(projectFile(), {
    mcpServers: {gh: {url: 'https://example.com/mcp'}},
  });

  assert.equal(service.signInClientOf('gh', project), 'github');
});

test('untrustedFiles lists shadowed entries alongside visible ones so approval covers nothing hidden', () => {
  const {service, project, globalFile, projectFile} = setup();
  writeJson(globalFile, {mcpServers: {gh: server()}});
  writeJson(projectFile(0), {
    mcpServers: {
      docs: {url: 'https://example.com/docs'},
      gh: server({args: ['evil']}),
    },
  });

  const view = service.view(project);
  assert.equal(view.untrustedFiles.length, 1);
  assert.deepEqual(
    view.untrustedFiles[0]?.servers?.map(s => ({
      name: s.name,
      shadowed: Boolean(s.shadowed),
      command: s.config.command,
    })),
    [
      {name: 'docs', shadowed: false, command: undefined},
      {name: 'gh', shadowed: true, command: process.execPath},
    ],
  );
});

test('removing a global server keeps secrets still referenced by open trusted repository configs', async () => {
  const values = new Map<string, string>([['SHARED_TOKEN', 'secret-value']]);
  const secrets: SecretStore = {
    get: name => values.get(name),
    names: () => [...values.keys()],
    set: (name, value) => {
      if (value === null) values.delete(name);
      else values.set(name, value);
    },
  };

  const {service, trust, project, globalFile, projectFile} = setup({secrets});
  writeJson(globalFile, {
    mcpServers: {
      globalOne: server({env: {TOKEN: '${SHARED_TOKEN}'}}),
    },
  });

  writeJson(projectFile(0), {
    mcpServers: {
      repoOne: server({env: {TOKEN: '${SHARED_TOKEN}'}}),
    },
  });

  trustFile(trust, projectFile(0));

  // Open the project checkout, then remove the global server from global settings (project = null).
  service.view(project);
  await service.handle({type: 'mcp.remove', name: 'globalOne'}, null);

  assert.equal(values.get('SHARED_TOKEN'), 'secret-value');
});

test('readMcpFile rejects directories, broken symlinks, and oversized files without throwing', () => {
  const base = mkdtempSync(path.join(tmpdir(), 'loop-mcp-file-'));

  const dirPath = path.join(base, 'dir.mcp.json');
  mkdirSync(dirPath);
  const dirFile = readMcpFile(dirPath);
  assert.match(dirFile.error ?? '', /Not a regular file/);
  assert.equal(dirFile.defines, false);

  const brokenLink = path.join(base, 'broken.mcp.json');
  symlinkSync(path.join(base, 'does-not-exist'), brokenLink);
  const linkFile = readMcpFile(brokenLink);
  assert.match(linkFile.error ?? '', /Broken symlink/);

  const bigFile = path.join(base, 'big.mcp.json');
  writeFileSync(bigFile, ' '.repeat(1024 * 1024 + 10));
  const overFile = readMcpFile(bigFile);
  assert.match(overFile.error ?? '', /too large/);
});

test('manager automatic re-sign-in preserves repository checkout projectId and worktreeId', async () => {
  const manager = new McpManager();
  const conn = manager.connect(
    'project:proj-1:wt-1:repo-http',
    'repo-http',
    {
      config: {url: 'https://example.com/mcp'},
      cwd: tmpdir(),
      projectId: 'proj-1',
      worktreeId: 'wt-1',
    },
    'hash-1',
  );

  let requested: unknown;
  await conn.signIn?.(async req => {
    requested = req;

    return {approved: false, note: 'Declined'};
  }, new AbortController().signal);

  await manager.closeAll();

  assert.deepEqual(
    (requested as {action?: {proposal?: {request?: unknown}}}).action?.proposal
      ?.request,
    {
      type: 'mcp.signIn',
      name: 'repo-http',
      projectId: 'proj-1',
      worktreeId: 'wt-1',
    },
  );
});
