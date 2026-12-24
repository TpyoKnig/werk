import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

import type {LanguageModelV4StreamPart} from '@ai-sdk/provider';
import {
  harnessTools,
  Session,
  skillsForSession,
  type Tool,
} from '@n8n-werk/core';

type RunContext = Parameters<Tool['run']>[1];
import {
  type CoreEvent,
  LOAD_SKILL,
  type PendingAction,
} from '@n8n-werk/protocol';
import {LocalSandbox} from '@n8n-werk/sandbox';
import {simulateReadableStream} from 'ai';
import {MockLanguageModelV4} from 'ai/test';

import {McpService, SKILLS_EXTENSION_ID} from '../src/index.ts';

const skillsFixture = path.join(
  import.meta.dirname,
  'skills-fixture-server.mjs',
);

const plainFixture = path.join(import.meta.dirname, 'fixture-server.mjs');

const services: McpService[] = [];
const dirs: string[] = [];

after(async () => {
  await Promise.all(services.map(s => s.close()));
  for (const d of dirs) rmSync(d, {recursive: true, force: true});
});

function setupService(servers: Record<string, object>): {
  service: McpService;
  projectDir: string;
  homeDir: string;
} {
  const base = mkdtempSync(path.join(tmpdir(), 'loop-mcp-skills-'));
  dirs.push(base);
  const projectDir = path.join(base, 'project');
  const homeDir = path.join(base, 'home');
  mkdirSync(projectDir, {recursive: true});
  mkdirSync(homeDir, {recursive: true});

  const configPath = path.join(base, 'mcp.json');
  writeFileSync(configPath, JSON.stringify({mcpServers: servers}));

  const service = new McpService({
    globalFile: configPath,
    autoStart: false,
  });

  services.push(service);

  return {service, projectDir, homeDir};
}

function makeCtx(
  onApprove?: (action: PendingAction) => {approved: boolean; note?: string},
): {
  ctx: RunContext;
  gates: Array<{action: PendingAction; noRemember?: boolean}>;
} {
  const gates: Array<{action: PendingAction; noRemember?: boolean}> = [];
  const abort = new AbortController();

  const ctx = {
    signal: abort.signal,
    approvalScope: 'thread-1',
    askApproval: async (
      gate: Parameters<NonNullable<RunContext['askApproval']>>[0],
    ) => {
      gates.push({action: gate.action, noRemember: gate.noRemember});

      return onApprove ? onApprove(gate.action) : {approved: true};
    },
  } as unknown as RunContext;

  return {ctx, gates};
}

test('discovers paged MCP skills, advertises client capability, ignores non-skills servers, and enforces approval + caching', async () => {
  const {service, projectDir, homeDir} = setupService({
    n8n: {command: process.execPath, args: [skillsFixture]},
    plain: {command: process.execPath, args: [plainFixture]},
  });

  await service.forSession();

  // Verify client advertised io.modelcontextprotocol/skills on initialize.
  const statsRaw = await service.callToolRaw('n8n', 'get_stats', {});
  assert.ok(statsRaw.ok, statsRaw.error);
  const stats = JSON.parse(statsRaw.text) as {
    clientCapabilities?: {extensions?: Record<string, unknown>};
    reads: Record<string, number>;
  };

  assert.ok(
    stats.clientCapabilities?.extensions &&
      Object.hasOwn(stats.clientCapabilities.extensions, SKILLS_EXTENSION_ID),
    'client should advertise io.modelcontextprotocol/skills capability',
  );

  const usedScopes: string[] = [];
  const provider = await skillsForSession(
    [projectDir],
    homeDir,
    undefined,
    undefined,
    undefined,
    {onUsed: scope => usedScopes.push(scope)},
    service.skillsForSession(),
  );

  const context = provider.sections?.[0]?.context ?? '';
  assert.match(
    context,
    /- n8n:code-review: Reviews pull requests\. \(from n8n\)/,
  );

  assert.match(context, /- n8n:deploy-app: Deploys the app\. \(from n8n\)/);
  // Dynamic skills are excluded from the listed skills.
  assert.doesNotMatch(context, /dynamic-skill/);

  const loadSkill = provider.tools[LOAD_SKILL]!;

  // Supporting file read before approval is blocked and does not hit resources/read.
  const {ctx: denyCtx, gates: denyGates} = makeCtx(() => ({
    approved: false,
    note: 'Not now',
  }));

  const preRead = await loadSkill.run(
    {name: 'n8n:code-review', file: 'refs/checklist.md'},
    denyCtx,
  );

  assert.equal(preRead.ok, false);
  assert.match(preRead.output, /Load and approve skill/i);
  assert.equal(denyGates.length, 0);

  const statsBefore = JSON.parse(
    (await service.callToolRaw('n8n', 'get_stats', {})).text,
  ) as {reads: Record<string, number>};

  assert.equal(
    statsBefore.reads['skill://srv1/code-review/refs/checklist.md'],
    undefined,
    'unapproved supporting file must not trigger resources/read',
  );

  // Declining approval prevents instructions from reaching the model.
  const declined = await loadSkill.run({name: 'n8n:code-review'}, denyCtx);
  assert.equal(declined.ok, false);
  assert.match(declined.output, /declined/i);
  assert.match(declined.output, /Not now/);
  assert.doesNotMatch(declined.output, /Check tests first/);
  assert.equal(denyGates.length, 1);
  assert.equal(denyGates[0]!.noRemember, true);
  assert.equal(denyGates[0]!.action.kind, 'mcp');

  if (denyGates[0]!.action.kind === 'mcp') {
    assert.equal(denyGates[0]!.action.server, 'n8n');
    assert.match(denyGates[0]!.action.reason ?? '', /commands or edit files/i);
  }

  // Approving returns instructions, lists supporting files, and omits "Skill folder:".
  const {ctx: okCtx, gates: okGates} = makeCtx(() => ({approved: true}));
  const loaded = await loadSkill.run({name: 'n8n:code-review'}, okCtx);
  assert.equal(loaded.ok, true, loaded.output);
  assert.match(loaded.output, /Skill: n8n:code-review/);
  assert.match(loaded.output, /Check tests first\./);
  assert.match(loaded.output, /- refs\/checklist\.md/);
  assert.match(loaded.output, /- refs\/my guide\.md/);
  assert.doesNotMatch(loaded.output, /Skill folder:/);
  assert.equal(okGates.length, 1);
  assert.deepEqual(usedScopes, ['mcp']);

  // Second load of same skill version does not re-ask and uses in-memory cache.
  const statsAfterFirst = JSON.parse(
    (await service.callToolRaw('n8n', 'get_stats', {})).text,
  ) as {reads: Record<string, number>};

  const readsAfterFirst =
    statsAfterFirst.reads['skill://srv1/code-review/SKILL.md'];

  const loadedAgain = await loadSkill.run({name: 'n8n:code-review'}, okCtx);
  assert.equal(loadedAgain.ok, true);
  assert.equal(okGates.length, 1, 'same version should not re-prompt');

  const statsAfterSecond = JSON.parse(
    (await service.callToolRaw('n8n', 'get_stats', {})).text,
  ) as {reads: Record<string, number>};

  assert.equal(
    statsAfterSecond.reads['skill://srv1/code-review/SKILL.md'],
    readsAfterFirst,
    'SKILL.md should be served from memory cache within ttlMs',
  );

  // Reading declared supporting files (including percent-encoded filename) works.
  const checklist = await loadSkill.run(
    {name: 'n8n:code-review', file: 'refs/checklist.md'},
    okCtx,
  );

  assert.equal(checklist.ok, true);
  assert.match(checklist.output, /Run pnpm test/);

  const spaced = await loadSkill.run(
    {name: 'n8n:code-review', file: 'refs/my guide.md'},
    okCtx,
  );

  assert.equal(spaced.ok, true);
  assert.match(spaced.output, /Guide with spaces/);

  // Undeclared file and path traversal are rejected.
  const undeclared = await loadSkill.run(
    {name: 'n8n:code-review', file: 'undeclared.md'},
    okCtx,
  );

  assert.equal(undeclared.ok, false);
  assert.match(undeclared.output, /no declared file/i);

  const traversal = await loadSkill.run(
    {name: 'n8n:code-review', file: '../deploy-app/SKILL.md'},
    okCtx,
  );

  assert.equal(traversal.ok, false);
  assert.match(traversal.output, /outside skill/i);
});

test('supports unlisted skills via skills/get fallback and rejects security violations', async () => {
  const {service, projectDir, homeDir} = setupService({
    n8n: {command: process.execPath, args: [skillsFixture]},
  });

  await service.forSession();

  const provider = await skillsForSession(
    [projectDir],
    homeDir,
    undefined,
    undefined,
    undefined,
    undefined,
    service.skillsForSession(),
  );

  const loadSkill = provider.tools[LOAD_SKILL]!;
  const {ctx, gates} = makeCtx(() => ({approved: true}));

  // Unlisted skill loaded via "<server>:skill://..." URI fallback.
  const unlisted = await loadSkill.run(
    {name: 'n8n:skill://srv1/unlisted-audit/SKILL.md'},
    ctx,
  );

  assert.equal(unlisted.ok, true, unlisted.output);
  assert.match(unlisted.output, /Audit everything./);
  assert.equal(gates.length, 1);

  // Unknown unlisted URI returns clean error (-32602).
  const missing = await loadSkill.run(
    {name: 'n8n:skill://srv1/does-not-exist/SKILL.md'},
    ctx,
  );

  assert.equal(missing.ok, false);
  assert.match(missing.output, /Unknown skill/i);

  // Dynamic skill refused even via skills/get.
  const dyn = await loadSkill.run(
    {name: 'n8n:skill://srv1/dynamic-skill/SKILL.md'},
    ctx,
  );

  assert.equal(dyn.ok, false);
  assert.match(dyn.output, /dynamic resources/i);

  // Digest mismatch rejected BEFORE approval card.
  const gatesBefore = gates.length;
  const badDigest = await loadSkill.run({name: 'n8n:bad-digest'}, ctx);
  assert.equal(badDigest.ok, false);
  assert.match(badDigest.output, /Digest mismatch/i);
  assert.equal(gates.length, gatesBefore);

  // Size mismatch rejected.
  const badSize = await loadSkill.run({name: 'n8n:bad-size'}, ctx);
  assert.equal(badSize.ok, false);
  assert.match(badSize.output, /Size mismatch/i);

  // Frontmatter name mismatch rejected.
  const badFm = await loadSkill.run({name: 'n8n:bad-fm'}, ctx);
  assert.equal(badFm.ok, false);
  assert.match(badFm.output, /frontmatter name mismatch/i);

  // Oversized file (> 100 KB) rejected.
  const huge = await loadSkill.run({name: 'n8n:huge-skill'}, ctx);
  assert.equal(huge.ok, false);
  assert.match(huge.output, /byte limit/i);
  assert.equal(gates.length, gatesBefore);
});

test('refreshes skills/list after ttlMs expires and re-prompts approval when skill digest changes', async () => {
  const {service, projectDir, homeDir} = setupService({
    n8n: {
      command: process.execPath,
      args: [skillsFixture],
      env: {FIXTURE_SKILLS_TTL_MS: '50'},
    },
  });

  await service.forSession();

  const provider = await skillsForSession(
    [projectDir],
    homeDir,
    undefined,
    undefined,
    undefined,
    undefined,
    service.skillsForSession(),
  );

  const loadSkill = provider.tools[LOAD_SKILL]!;
  const {ctx, gates} = makeCtx(() => ({approved: true}));

  const v1 = await loadSkill.run({name: 'n8n:code-review'}, ctx);
  assert.equal(v1.ok, true);
  assert.match(v1.output, /Check tests first./);
  assert.equal(gates.length, 1);

  // Bump version on server and wait past ttlMs.
  const bumped = await service.callToolRaw('n8n', 'bump_version', {});
  assert.ok(bumped.ok);
  await new Promise(r => setTimeout(r, 80));

  const v2 = await loadSkill.run({name: 'n8n:code-review'}, ctx);
  assert.equal(v2.ok, true);
  assert.match(v2.output, /Check tests and security first./);
  assert.equal(
    gates.length,
    2,
    'updated skill digest must require a fresh approval card',
  );
});

test('bot server filter (only) scopes visible MCP skills', async () => {
  const {service, projectDir, homeDir} = setupService({
    n8n: {command: process.execPath, args: [skillsFixture]},
    other: {command: process.execPath, args: [skillsFixture]},
  });

  await service.forSession();

  const scoped = await skillsForSession(
    [projectDir],
    homeDir,
    undefined,
    undefined,
    undefined,
    undefined,
    service.skillsForSession(['n8n']),
  );

  const ctxText = scoped.sections?.[0]?.context ?? '';
  assert.match(ctxText, /n8n:code-review/);
  assert.doesNotMatch(ctxText, /other:code-review/);
});

for (const [scriptMode, autoApprove] of [
  [false, false],
  [false, true],
  [true, false],
  [true, true],
] as const) {
  test(`full Session ${autoApprove ? 'skips' : 'shows'} the approval card for MCP skills with autoApproveRemote=${autoApprove} (scriptMode=${scriptMode})`, async () => {
    const {service, projectDir, homeDir} = setupService({
      n8n: {command: process.execPath, args: [skillsFixture]},
    });

    const mcp = await service.forSession();
    const extra = await harnessTools({
      skills: {
        projectDirs: [projectDir],
        home: homeDir,
        remote: service.skillsForSession(),
        autoApproveRemote: () => autoApprove,
      },
      services: {
        provider: mcp,
        namespaces: mcp.deferred ?? [],
        live: () => mcp.liveDeferred?.() ?? mcp.deferred ?? [],
      },
      scriptMode,
    });

    let step = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        step += 1;
        const chunks: LanguageModelV4StreamPart[] =
          step === 1
            ? [
                {
                  type: 'tool-call',
                  toolCallId: 'c1',
                  toolName: LOAD_SKILL,
                  input: JSON.stringify({name: 'n8n:deploy-app'}),
                },
                {
                  type: 'finish',
                  finishReason: {unified: 'tool-calls', raw: undefined},
                  usage: {
                    inputTokens: {
                      total: 10,
                      noCache: 10,
                      cacheRead: 0,
                      cacheWrite: 0,
                    },
                    outputTokens: {total: 5, text: 5, reasoning: 0},
                  },
                },
              ]
            : [
                {type: 'text-start', id: 't1'},
                {type: 'text-delta', id: 't1', delta: 'Done.'},
                {type: 'text-end', id: 't1'},
                {
                  type: 'finish',
                  finishReason: {unified: 'stop', raw: undefined},
                  usage: {
                    inputTokens: {
                      total: 10,
                      noCache: 10,
                      cacheRead: 0,
                      cacheWrite: 0,
                    },
                    outputTokens: {total: 5, text: 5, reasoning: 0},
                  },
                },
              ];

        return {stream: simulateReadableStream({chunks})};
      },
    });

    const approvalRequests: Array<
      Extract<CoreEvent, {type: 'approval.request'}>
    > = [];

    const toolFinished: Array<Extract<CoreEvent, {type: 'tool.finished'}>> = [];

    const session: Session = new Session({
      model,
      sandbox: new LocalSandbox({root: projectDir, isolation: 'none'}),
      policy: 'yolo',
      permissions: {
        rules: () => [],
        remember: () => {},
      },
      loadTools: async () => extra,
      onEvent: e => {
        if (e.type === 'approval.request') {
          approvalRequests.push(e);
          void session.handle({
            type: 'approval.respond',
            requestId: e.requestId,
            decision: 'approve',
          });
        } else if (e.type === 'tool.finished') {
          toolFinished.push(e);
        }
      },
    });

    await session.handle({type: 'session.message', text: 'Deploy the app'});

    assert.equal(
      approvalRequests.length,
      autoApprove ? 0 : 1,
      'only autoApproveRemote skips the approval.request for an MCP skill load',
    );

    if (!autoApprove) {
      assert.deepEqual(
        approvalRequests[0]!.suggest ?? [],
        [],
        'noRemember must suppress Always Allow suggestions',
      );

      assert.equal(approvalRequests[0]!.action.kind, 'mcp');
    }

    assert.equal(toolFinished.length, 1);
    assert.equal(toolFinished[0]!.ok, true);
    assert.match(toolFinished[0]!.output ?? '', /Run deploy script\./);
  });
}
