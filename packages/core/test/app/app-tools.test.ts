import assert from 'node:assert/strict';
import {test} from 'node:test';

import {APP_TOOLS} from '@n8n-werk/protocol';

import {appTools} from '../../src/control/capabilities/app/app-tools.ts';
import type {WorktreeHost} from '../../src/control/capabilities/app/worktree-tool.ts';

const worktree: WorktreeHost = {
  async show() {
    throw new Error('not used');
  },
  async plan() {
    throw new Error('not used');
  },
  async apply() {
    throw new Error('not used');
  },
};

test('worktrees are the default, but current requests and saved preferences take priority', () => {
  const provider = appTools({worktree});
  const body = provider.sections?.find(section => section.slot === 'app')?.body;
  assert.ok(body);
  assert.match(body, /use a worktree by default unless the user asks/);
  assert.match(body, /current request first, then their saved preference/);
  assert.match(body, /use git switch or git checkout there instead/);
  assert.match(
    body,
    /preserve uncommitted work; don't force a switch or discard changes/,
  );

  assert.ok(body.includes(`move this thread with ${APP_TOOLS.worktree}`));
  assert.match(body, /instead of running git worktree add yourself/);
  assert.match(body, /approves the worktree move on a card/);
});

test('threads that start threads, bots included, are told how to link one', () => {
  const threads = {} as NonNullable<Parameters<typeof appTools>[0]['threads']>;
  const link = /\[its title\]\(werk:\/\/thread\/<id>\)/;

  for (const opts of [{threads}, {threads, threadsReportBack: true}]) {
    const body = appTools(opts).sections?.find(s => s.slot === 'app')?.body;
    assert.ok(body);
    assert.match(body, link);
  }

  const body = appTools({worktree}).sections?.find(s => s.slot === 'app')?.body;
  assert.doesNotMatch(body ?? '', link);
});

test('agents hear of workspace projects only while they are on', () => {
  const threads = {} as NonNullable<Parameters<typeof appTools>[0]['threads']>;
  const told =
    /move_to_project|between projects|orchestrat|"plan"|in_project|stays in/;

  const offered = (projects?: boolean) => {
    const provider = appTools({worktree, threads, projects});
    const ns = provider.deferred![0]!;

    return {
      text: JSON.stringify([
        provider.sections,
        ns.summary,
        Object.values(ns.tools).map(t => [
          t.spec.description,
          t.spec.inputSchema,
        ]),
      ]),
      takes: (name: string, input: unknown) =>
        ns.tools[name]!.spec.parse(input).ok,
    };
  };

  const move = {action: 'move_to_project', to: 'Launch'};
  const plan = {
    action: 'plan',
    items: [{title: 'A', branch: 'a', prompt: 'Do A'}],
  };

  for (const off of [offered(), offered(false)]) {
    assert.doesNotMatch(off.text, told);
    assert.equal(off.takes(APP_TOOLS.worktree, move), false);
    assert.equal(off.takes(APP_TOOLS.thread, plan), false);
    assert.equal(off.takes(APP_TOOLS.worktree, {action: 'show'}), true);
  }

  const on = offered(true);
  assert.match(on.text, told);
  assert.equal(on.takes(APP_TOOLS.worktree, move), true);
  assert.equal(on.takes(APP_TOOLS.thread, plan), true);
  // Where a new worktree or thread goes: said in the prompt and in both tools.
  assert.match(
    on.text,
    /stays in this thread's project unless you pass project/,
  );

  assert.match(on.text, /pass project to put it in another one/);
  assert.match(on.text, /pass in_project to put it in another one/);
});

test('hosts without app tools do not get worktree guidance', () => {
  const provider = appTools({});
  assert.equal(provider.sections, undefined);
  assert.equal(provider.deferred, undefined);
});

test('bots tool is added to the werk deferred namespace with prompt guidance', () => {
  const bots = {} as NonNullable<Parameters<typeof appTools>[0]['bots']>;
  const provider = appTools({bots});
  const ns = provider.deferred?.find(n => n.name === 'werk');
  assert.ok(ns);
  assert.equal(ns.tools[APP_TOOLS.bot], bots);
  assert.match(ns.summary ?? '', /creating and managing bots/);
  const body = provider.sections?.find(s => s.slot === 'app')?.body;
  assert.ok(body);
  assert.ok(body.includes(APP_TOOLS.bot));
});
