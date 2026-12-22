import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, test} from 'node:test';

import {sessionTools} from '../src/composition/tools.ts';
import {createHost} from '../src/index.ts';
import {testEnv} from './host-env.ts';

const tempDirs: string[] = [];

after(() => {
  for (const d of tempDirs) rmSync(d, {recursive: true, force: true});
});

test('ephemeral sessions keep built-in skills from env.appSkillsDir', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-ephemeral-skills-'));
  tempDirs.push(dir);

  const appSkillsDir = join(dir, 'app-skills');
  const projectDir = join(dir, 'project');
  mkdirSync(join(appSkillsDir, 'canvas'), {recursive: true});
  mkdirSync(join(appSkillsDir, 'prototype'), {recursive: true});
  mkdirSync(projectDir, {recursive: true});

  writeFileSync(
    join(appSkillsDir, 'canvas', 'SKILL.md'),
    '---\nname: canvas\ndescription: Draw diagrams.\n---\n\nCanvas body.\n',
  );

  writeFileSync(
    join(appSkillsDir, 'prototype', 'SKILL.md'),
    '---\nname: prototype\ndescription: Build prototypes.\n---\n\nPrototype body.\n',
  );

  const host = await createHost({
    env: {
      ...testEnv(join(dir, 'data')),
      ephemeral: true,
      appTools: false,
      globalSkills: false,
      appSkillsDir,
      mcp: 'disabled',
    },
    loadCatalog: false,
  });

  try {
    const ctx = host.context;
    const credentialId = ctx.settings.addCredential(
      {
        name: 'Test',
        providerId: 'custom',
        adapter: 'anthropic',
        baseURL: 'https://provider.test/v1',
        apiKey: 'test-key',
      },
      [],
    );

    ctx.settings.addModels(
      [
        {
          kind: 'custom',
          name: 'Test',
          modelId: 'test-model',
          credentialId,
          contextWindow: 8000,
          reasoning: [],
        },
      ],
      {},
    );

    const project = ctx.store.createProject({
      name: 'Ephemeral',
      sources: [{kind: 'folder', path: projectDir}],
    });

    const thread = ctx.store.createThread(project.id, 'check');

    const extra = await sessionTools(ctx)(project.id, thread.id);
    const skillText =
      extra.sections?.find(s => s.slot === 'skills')?.context ?? '';

    assert.match(skillText, /\bcanvas\b/);
    assert.match(skillText, /\bprototype\b/);
  } finally {
    await host.dispose();
  }
});
