import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, realpathSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {LOAD_SKILL} from '@n8n-werk/protocol';

import {
  type RemoteSkillSource,
  skillsForSession,
} from '../../src/control/capabilities/skills/skill-tools.ts';
import type {RunContext} from '../../src/control/capabilities/tools/define-tool.ts';

function write(file: string, text: string) {
  mkdirSync(path.dirname(file), {recursive: true});
  writeFileSync(file, text);
}

function setup() {
  const base = realpathSync(
    mkdtempSync(path.join(tmpdir(), 'loop-skill-tools-')),
  );

  const home = path.join(base, 'home');
  const project = path.join(base, 'project');
  mkdirSync(project, {recursive: true});

  return {base, home, project};
}

const ctx = {} as RunContext;

test('skills are listed in the context, a project skill replacing a global one of the same name', async () => {
  const {home, project} = setup();
  write(
    path.join(home, '.agents/skills/deploy/SKILL.md'),
    '---\ndescription: Global deploy.\n---\nGlobal.',
  );

  write(
    path.join(home, '.agents/skills/review/SKILL.md'),
    '---\ndescription: Reviews code.\n---\nReview.',
  );

  write(
    path.join(project, '.agents/skills/deploy/SKILL.md'),
    '---\ndescription: Ships it.\n---\nProject.',
  );

  const {tools, sections} = await skillsForSession([project], home);
  assert.deepEqual(Object.keys(tools), [LOAD_SKILL]);
  assert.equal(sections?.[0]?.slot, 'skills');
  assert.deepEqual(sections?.[0]?.context?.split('\n'), [
    '- deploy: Ships it. (this project)',
    '- review: Reviews code.',
  ]);

  assert.doesNotMatch(sections?.[0]?.body ?? '', /deploy/);
});

test("the app's own skills are listed and loaded, and a home or project skill of the same name replaces one", async () => {
  const {base, home, project} = setup();
  const app = path.join(base, 'app-skills');
  write(
    path.join(app, 'canvas/SKILL.md'),
    '---\nname: canvas\ndescription: Draws diagrams.\n---\nUse the kit.',
  );

  write(
    path.join(app, 'prototype/SKILL.md'),
    '---\nname: prototype\ndescription: Builds UI.\n---\nApp prototype.',
  );

  write(
    path.join(project, '.agents/skills/prototype/SKILL.md'),
    '---\ndescription: Our own way.\n---\nProject prototype.',
  );

  const {tools, sections} = await skillsForSession([project], home, app);
  assert.deepEqual(sections?.[0]?.context?.split('\n'), [
    '- canvas: Draws diagrams. (built in)',
    '- prototype: Our own way. (this project)',
  ]);

  const canvas = await tools[LOAD_SKILL]!.run({name: 'canvas'}, ctx);
  assert.ok(canvas.ok);
  assert.match(canvas.output, /Use the kit\./);
  const prototype = await tools[LOAD_SKILL]!.run({name: 'prototype'}, ctx);
  assert.match(prototype.output, /Project prototype\./);
});

test('without skills the tool and its guidance stay, so the first skill only changes the context', async () => {
  const {home, project} = setup();
  const withNone = await skillsForSession([project], home);
  write(
    path.join(project, '.agents/skills/deploy/SKILL.md'),
    '---\ndescription: Ships it.\n---\nProject.',
  );

  const withOne = await skillsForSession([project], home);
  assert.deepEqual(Object.keys(withNone.tools), [LOAD_SKILL]);
  assert.equal(withNone.sections?.[0]?.context, 'No skills saved.');
  assert.equal(withNone.sections?.[0]?.body, withOne.sections?.[0]?.body);
  assert.equal(
    withNone.tools[LOAD_SKILL]?.spec.description,
    withOne.tools[LOAD_SKILL]?.spec.description,
  );
});

test('a skill saved mid-session shows up when the context is read again, and can be loaded', async () => {
  const {home, project} = setup();
  const {tools, sections} = await skillsForSession([project], home);
  write(
    path.join(project, '.agents/skills/deploy/SKILL.md'),
    '---\ndescription: Ships it.\n---\nProject.',
  );

  assert.equal(
    await sections?.[0]?.refreshContext?.(),
    '- deploy: Ships it. (this project)',
  );

  assert.ok((await tools[LOAD_SKILL]!.run({name: 'deploy'}, ctx)).ok);
});

test("load_skill returns the instructions and files, and only reads inside the skill's folder", async () => {
  const {base, home, project} = setup();
  const dir = path.join(home, '.agents/skills/deploy');
  write(
    path.join(dir, 'SKILL.md'),
    '---\nname: deploy\ndescription: Ships it.\n---\n\nRun scripts/ship.sh.\n',
  );

  write(path.join(dir, 'scripts/ship.sh'), 'echo shipped\n');
  write(path.join(dir, '.hidden'), 'x');
  write(path.join(base, 'secret.txt'), 'secret');

  const {tools} = await skillsForSession([project], home);
  const load = tools[LOAD_SKILL]!;

  const loaded = await load.run({name: 'deploy'}, ctx);
  assert.ok(loaded.ok);
  assert.equal(
    loaded.output,
    `Skill: deploy\n\nSkill folder: ${dir}\n\nRun scripts/ship.sh.\n\nOther files, read with ${LOAD_SKILL}'s file:\n- scripts/ship.sh`,
  );

  const script = await load.run({name: 'deploy', file: 'scripts/ship.sh'}, ctx);
  assert.equal(script.output, 'echo shipped\n');

  const outside = await load.run(
    {name: 'deploy', file: '../../../../secret.txt'},
    ctx,
  );

  assert.equal(outside.ok, false);
  assert.match(outside.output, /outside skill deploy's folder/);

  const missing = await load.run({name: 'nope'}, ctx);
  assert.equal(missing.ok, false);
  assert.match(missing.output, /Skills: deploy/);
});

test('load_skill finds a namespaced skill by its bare name, and the reverse, and names the candidates when several match', async () => {
  const {home, project} = setup();
  const skill = (folder: string, name: string, body: string) =>
    write(
      path.join(project, `.agents/skills/${folder}/SKILL.md`),
      `---\nname: ${name}\ndescription: ${body}\n---\n${body}`,
    );

  skill('create-pr', 'n8n:create-pr', 'Opens a PR.');
  skill('review-a', 'n8n:review', 'Reviews A.');
  skill('review-b', 'acme:review', 'Reviews B.');
  skill('deploy', 'deploy', 'Ships it.');

  const {tools} = await skillsForSession([project], home);
  const load = tools[LOAD_SKILL]!;

  const bare = await load.run({name: 'create-pr'}, ctx);
  assert.ok(bare.ok, bare.output);
  assert.match(bare.output, /Opens a PR\./);
  // The agent learns the name as listed, though it asked by the folder's.
  assert.match(bare.output, /^Skill: n8n:create-pr\n/);
  assert.equal(bare.summary, 'Loaded skill n8n:create-pr');

  const prefixed = await load.run({name: 'n8n:deploy'}, ctx);
  assert.ok(prefixed.ok, prefixed.output);
  assert.match(prefixed.output, /Ships it\./);

  const ambiguous = await load.run({name: 'review'}, ctx);
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.output, /could be any of: acme:review, n8n:review/);

  // A namespaced name only reaches a skill listed without one, not one under another namespace.
  assert.equal((await load.run({name: 'other:create-pr'}, ctx)).ok, false);
});

test('remote skills merge with local precedence, support bare-name resolution, and require askApproval', async () => {
  const {home, project} = setup();
  write(
    path.join(project, '.agents/skills/clash/SKILL.md'),
    '---\nname: n8n:clash\ndescription: Local clash.\n---\nLocal body.',
  );

  const remote = {
    async list() {
      return [
        {
          name: 'n8n:clash',
          description: 'Remote clash.',
          server: 'n8n',
          uri: 'skill://1/clash/SKILL.md',
          label: ' (from n8n)',
        },
        {
          name: 'n8n:triage',
          description: 'Triages issues.',
          server: 'n8n',
          uri: 'skill://1/triage/SKILL.md',
          label: ' (from n8n)',
        },
        {
          name: 'n8n:review',
          description: 'Reviews on n8n.',
          server: 'n8n',
          uri: 'skill://1/review/SKILL.md',
          label: ' (from n8n)',
        },
        {
          name: 'gh:review',
          description: 'Reviews on GitHub.',
          server: 'gh',
          uri: 'skill://2/review/SKILL.md',
          label: ' (from gh)',
        },
      ];
    },
    async load(asked: string) {
      if (asked === 'n8n:triage') {
        return {
          skill: {
            name: 'n8n:triage',
            server: 'n8n',
            uri: 'skill://1/triage/SKILL.md',
            description: 'Triages issues.',
            approvalKey: 'n8n:triage:v1',
            instructions: 'Check priority labels.',
            files: [],
          },
        };
      }

      return {notFound: true as const};
    },
    async readFile() {
      return {notFound: true as const};
    },
  };

  const {tools, sections} = await skillsForSession(
    [project],
    home,
    undefined,
    undefined,
    undefined,
    undefined,
    remote,
  );

  const listText = sections?.[0]?.context ?? '';
  assert.match(listText, /- n8n:clash: Local clash\. \(this project\)/);
  assert.doesNotMatch(listText, /Remote clash/);
  assert.match(listText, /- n8n:triage: Triages issues\. \(from n8n\)/);

  const load = tools[LOAD_SKILL]!;

  // Local wins on exact name clash.
  const clashRes = await load.run({name: 'n8n:clash'}, ctx);
  assert.equal(clashRes.ok, true);
  assert.match(clashRes.output, /Local body./);

  // Ambiguous bare name across two remote servers names both.
  const ambig = await load.run({name: 'review'}, ctx);
  assert.equal(ambig.ok, false);
  assert.match(ambig.output, /could be any of: gh:review, n8n:review/);

  // Without askApproval, remote skill load is refused.
  const noApproval = await load.run({name: 'triage'}, ctx);
  assert.equal(noApproval.ok, false);
  assert.match(noApproval.output, /requires user approval/i);

  // Bare name resolves to n8n:triage when approved.
  const withApproval = {
    signal: new AbortController().signal,
    askApproval: async () => ({approved: true}),
  } as unknown as RunContext;

  const okRes = await load.run({name: 'triage'}, withApproval);
  assert.equal(okRes.ok, true);
  assert.match(okRes.output, /Check priority labels./);
  assert.doesNotMatch(okRes.output, /Skill folder:/);
});

test('autoApproveRemote is read on each call and covers supporting files', async () => {
  const {home, project} = setup();
  const approvalKey = 'n8n:triage:v1';
  const file = {content: 'Labels.', name: 'n8n:triage', server: 'n8n'};
  let auto = false;
  let asked = 0;

  const remote: RemoteSkillSource = {
    list: async () => [
      {
        name: 'n8n:triage',
        description: 'Triages issues.',
        server: 'n8n',
        uri: 'skill://1/triage/SKILL.md',
        label: ' (from n8n)',
      },
    ],
    load: async () => ({
      skill: {
        name: 'n8n:triage',
        server: 'n8n',
        uri: 'skill://1/triage/SKILL.md',
        description: 'Triages issues.',
        approvalKey,
        instructions: 'Check priority labels.',
        files: ['labels.md'],
      },
    }),
    // As the MCP source does, refuse unapproved skills before reading.
    readFile: async (_name, _file, remoteCtx) =>
      remoteCtx.isApproved?.(approvalKey)
        ? {...file, approvalKey}
        : {error: 'Not approved.'},
  };

  const {tools} = await skillsForSession(
    [project],
    home,
    undefined,
    undefined,
    undefined,
    undefined,
    remote,
    undefined,
    undefined,
    undefined,
    () => auto,
  );

  const load = tools[LOAD_SKILL]!;
  const skill = {name: 'n8n:triage'};
  const labels = {...skill, file: 'labels.md'};

  const declining = {
    signal: new AbortController().signal,
    askApproval: async () => {
      asked += 1;

      return {approved: false};
    },
  } as unknown as RunContext;

  assert.equal((await load.run(skill, declining)).ok, false);
  assert.equal(asked, 1);
  assert.equal((await load.run(labels, declining)).ok, false);

  // Switching to Full access mid-session takes effect at once, for files too.
  auto = true;
  assert.equal((await load.run(labels, declining)).ok, true);

  // Reading a file on its own doesn't approve the skill once Full access is off again.
  auto = false;
  assert.equal((await load.run(skill, declining)).ok, false);
  assert.equal(asked, 2);

  // A version loaded under Full access is already in the context, so it stays approved.
  auto = true;
  assert.equal((await load.run(skill, declining)).ok, true);
  auto = false;
  assert.equal((await load.run(skill, declining)).ok, true);
  assert.equal((await load.run(labels, declining)).ok, true);
  assert.equal(asked, 2);
});
