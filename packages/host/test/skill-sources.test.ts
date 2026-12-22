import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';

import {listSkills, skillRoots} from '@n8n-werk/core';

import {
  discoverSourceContents,
  formatFolderName,
  parseRepoUrl,
  SkillSourcesService,
} from '../src/skills/skill-sources';

function writeSkill(dir: string, name: string, description: string): void {
  const skillDir = path.join(dir, name);
  mkdirSync(skillDir, {recursive: true});
  writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n\nInstructions for ${name}.\n`,
    'utf8',
  );
}

function makeTempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), 'skill-sources-test-'));
}

describe('parseRepoUrl', () => {
  it('parses GitHub shorthand', () => {
    const parsed = parseRepoUrl('n8n-io/n8n-agent-skills');
    assert.equal(parsed.displayName, 'n8n-io/n8n-agent-skills');
    assert.equal(
      parsed.cloneUrl,
      'https://github.com/n8n-io/n8n-agent-skills.git',
    );

    assert.equal(
      parsed.sshFallback,
      'git@github.com:n8n-io/n8n-agent-skills.git',
    );
  });

  it('parses full HTTPS URL including /tree/main', () => {
    const parsed = parseRepoUrl(
      'https://github.com/n8n-io/n8n-agent-skills/tree/main/plugins',
    );

    assert.equal(parsed.displayName, 'n8n-io/n8n-agent-skills');
    assert.equal(
      parsed.cloneUrl,
      'https://github.com/n8n-io/n8n-agent-skills.git',
    );
  });

  it('parses SSH URL', () => {
    const parsed = parseRepoUrl('git@github.com:n8n-io/n8n-agent-skills.git');
    assert.equal(parsed.displayName, 'n8n-io/n8n-agent-skills');
    assert.equal(parsed.cloneUrl, 'git@github.com:n8n-io/n8n-agent-skills.git');
  });

  it('rejects invalid input', () => {
    assert.throws(() => parseRepoUrl('not a repo'));
  });
});

describe('formatFolderName', () => {
  it('formats known agent folders and strips trailing /skills', () => {
    assert.equal(formatFolderName('/Users/me/.claude/skills'), 'Claude Code');
    assert.equal(formatFolderName('/Users/me/.codex/skills'), 'Codex');
    assert.equal(
      formatFolderName('/Users/me/dev/team-skills/skills'),
      'team-skills',
    );

    assert.equal(formatFolderName('/Users/me/dev/my-skills'), 'my-skills');
  });
});

describe('discoverSourceContents', () => {
  it('discovers plugins from .claude-plugin/marketplace.json', async () => {
    const tmp = makeTempDir();

    try {
      mkdirSync(path.join(tmp, '.claude-plugin'), {recursive: true});
      writeFileSync(
        path.join(tmp, '.claude-plugin', 'marketplace.json'),
        JSON.stringify({
          plugins: [
            {
              name: 'engineering',
              description: 'Core engineering workflows',
              source: './plugins/engineering',
            },
            {
              name: 'design',
              description: 'Design system skills',
              source: './plugins/design',
            },
          ],
        }),
      );

      writeSkill(
        path.join(tmp, 'plugins', 'engineering', 'skills'),
        'pr-review',
        'Review pull requests thoroughly.',
      );

      writeSkill(
        path.join(tmp, 'plugins', 'design', 'skills'),
        'figma-audit',
        'Audit Figma tokens against code.',
      );

      const discovered = await discoverSourceContents(tmp);
      assert.equal(discovered.plugins.length, 2);
      assert.equal(discovered.plugins[0]!.id, 'engineering');
      assert.equal(discovered.plugins[0]!.skills[0]!.name, 'pr-review');
      assert.equal(discovered.skills.length, 2);
    } finally {
      rmSync(tmp, {recursive: true, force: true});
    }
  });

  it('discovers flat skills under skills/ or root', async () => {
    const tmp = makeTempDir();

    try {
      writeSkill(path.join(tmp, 'skills'), 'deploy', 'Deploy to staging.');
      const discovered = await discoverSourceContents(tmp);
      assert.equal(discovered.plugins.length, 0);
      assert.equal(discovered.skills.length, 1);
      assert.equal(discovered.skills[0]!.name, 'deploy');
      assert.equal(discovered.skillDirs.length, 1);
    } finally {
      rmSync(tmp, {recursive: true, force: true});
    }
  });
});

describe('SkillSourcesService', () => {
  it('binds only canonical skill folders, not broad sources, manifest targets or unrelated siblings', async () => {
    const tmp = makeTempDir();
    const home = path.join(tmp, 'home');
    const root = path.join(home, '.agents', 'skills');
    const imported = path.join(tmp, 'imported');

    try {
      mkdirSync(path.join(tmp, 'data'));
      mkdirSync(root, {recursive: true});
      writeSkill(tmp, 'actual', 'Linked global skill');
      symlinkSync(path.join(tmp, 'actual'), path.join(root, 'alias'), 'dir');
      writeSkill(tmp, 'home', 'Home is never a skill mount');
      symlinkSync(home, path.join(root, 'unsafe'), 'dir');
      writeSkill(imported, 'helper', 'Imported skill');
      mkdirSync(path.join(imported, 'unrelated'));
      mkdirSync(path.join(imported, 'linked'));
      symlinkSync(
        path.join(home, 'SKILL.md'),
        path.join(imported, 'linked', 'SKILL.md'),
      );

      const svc = new SkillSourcesService(path.join(tmp, 'data'), home);
      const view = await svc.addSource({kind: 'folder', path: imported});
      const actual = realpathSync(path.join(tmp, 'actual'));
      assert.deepEqual(await svc.globalSkillDirs(), [
        actual,
        realpathSync(path.join(imported, 'helper')),
      ]);

      const source = view.sources[1];
      assert.ok(source);
      await svc.updateSource({id: source.id, enabled: false});
      assert.deepEqual(await svc.globalSkillDirs(), [actual]);
    } finally {
      rmSync(tmp, {recursive: true, force: true});
    }
  });

  it('auto-detects local agent skills, connects them, toggles, and feeds extraRoots into listSkills', async () => {
    const tmp = makeTempDir();
    const dataDir = path.join(tmp, 'data');
    const homeDir = path.join(tmp, 'home');
    mkdirSync(dataDir, {recursive: true});
    mkdirSync(homeDir, {recursive: true});

    try {
      writeSkill(
        path.join(homeDir, '.claude', 'skills'),
        'claude-helper',
        'A skill from Claude Code.',
      );

      writeSkill(
        path.join(homeDir, '.agents', 'skills'),
        'global-one',
        'A built-in global skill.',
      );

      const svc = new SkillSourcesService(dataDir, homeDir);
      const initial = await svc.view();
      assert.equal(initial.sources.length, 1);
      assert.equal(initial.sources[0]!.builtIn, true);
      assert.equal(initial.sources[0]!.skills.length, 1);
      assert.equal(initial.detected.length, 1);
      assert.equal(initial.detected[0]!.name, 'Claude Code');

      // Add detected folder
      const afterAdd = await svc.addSource({
        kind: 'folder',
        path: initial.detected[0]!.path,
        name: initial.detected[0]!.name,
        detected: true,
      });

      assert.equal(afterAdd.detected.length, 0);
      assert.equal(afterAdd.sources.length, 2);

      const addedId = afterAdd.sources[1]!.id;

      // Verify extraRoots feeds listSkills
      const roots = skillRoots(
        [],
        homeDir,
        undefined,
        undefined,
        undefined,
        await svc.extraRoots(),
      );

      const listed = await listSkills(null, roots);
      assert.deepEqual(
        listed.skills.map(s => s.name),
        ['global-one', 'claude-helper'],
      );

      // Disable source -> extraRoots excludes it
      await svc.updateSource({id: addedId, enabled: false});
      assert.equal((await svc.extraRoots()).length, 0);

      // Remove source -> detected reappears, then dismiss hides it
      const afterRemove = await svc.removeSource(addedId);
      assert.equal(afterRemove.detected.length, 1);
      const afterDismiss = await svc.dismissDetected('detected-claude');
      assert.equal(afterDismiss.detected.length, 0);
    } finally {
      rmSync(tmp, {recursive: true, force: true});
    }
  });

  it('inspects, clones, filters plugins, and syncs a local git repository', async () => {
    const tmp = makeTempDir();
    const dataDir = path.join(tmp, 'data');
    const homeDir = path.join(tmp, 'home');
    const repoDir = path.join(tmp, 'remote-repo');
    mkdirSync(dataDir, {recursive: true});
    mkdirSync(homeDir, {recursive: true});
    mkdirSync(repoDir, {recursive: true});

    try {
      // Create a real local git repo with two plugins
      execFileSync('git', ['init', '-b', 'main'], {cwd: repoDir});
      execFileSync('git', ['config', 'user.email', 'test@example.com'], {
        cwd: repoDir,
      });

      execFileSync('git', ['config', 'user.name', 'Test'], {cwd: repoDir});

      mkdirSync(path.join(repoDir, '.claude-plugin'), {recursive: true});
      writeFileSync(
        path.join(repoDir, '.claude-plugin', 'marketplace.json'),
        JSON.stringify({
          plugins: [
            {name: 'eng', description: 'Eng skills', source: './plugins/eng'},
            {name: 'ops', description: 'Ops skills', source: './plugins/ops'},
          ],
        }),
      );

      writeSkill(
        path.join(repoDir, 'plugins', 'eng', 'skills'),
        'code-review',
        'Review code.',
      );

      writeSkill(
        path.join(repoDir, 'plugins', 'ops', 'skills'),
        'incident',
        'Handle incidents.',
      );

      execFileSync('git', ['add', '.'], {cwd: repoDir});
      execFileSync('git', ['commit', '-m', 'init'], {cwd: repoDir});

      const svc = new SkillSourcesService(dataDir, homeDir);
      const url = `file://${repoDir}`;

      // Inspect repo before adding
      const inspected = await svc.inspectRepo(url);
      assert.equal(inspected.plugins.length, 2);

      // Add with only 'eng' plugin enabled
      const added = await svc.addSource({
        kind: 'git',
        url,
        enabledPlugins: ['eng'],
      });

      const gitSource = added.sources.find(s => s.kind === 'git')!;
      assert.ok(gitSource);
      assert.deepEqual(gitSource.enabledPlugins, ['eng']);
      assert.deepEqual(
        gitSource.skills.map(s => s.name),
        ['code-review'],
      );

      const pluginSkills = await listSkills(
        null,
        skillRoots(
          [],
          homeDir,
          undefined,
          undefined,
          undefined,
          await svc.extraRoots(),
        ),
      );

      assert.deepEqual(
        pluginSkills.skills.map(s => s.name),
        ['eng:code-review'],
      );

      assert.deepEqual(await svc.globalSkillDirs(), [
        realpathSync(
          path.join(
            dataDir,
            'skill-sources',
            gitSource.id,
            'plugins/eng/skills/code-review',
          ),
        ),
      ]);

      // Add a new skill to remote and sync
      writeSkill(
        path.join(repoDir, 'plugins', 'eng', 'skills'),
        'refactor',
        'Refactor cleanly.',
      );

      execFileSync('git', ['add', '.'], {cwd: repoDir});
      execFileSync('git', ['commit', '-m', 'add refactor'], {cwd: repoDir});

      const synced = await svc.syncSource(gitSource.id);
      const updatedSource = synced.sources.find(s => s.id === gitSource.id)!;
      assert.deepEqual(
        updatedSource.skills.map(s => s.name),
        ['code-review', 'refactor'],
      );
    } finally {
      rmSync(tmp, {recursive: true, force: true});
    }
  });
});
