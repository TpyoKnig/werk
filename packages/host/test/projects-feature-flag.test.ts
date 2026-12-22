import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {setImmediate} from 'node:timers/promises';

import type {BranchPr} from '@n8n-werk/protocol/host-api/types';

import type {AppContext} from '../src/app-context';
import {projectHandlers} from '../src/handlers/project-handlers';
import {projectTaskStarter} from '../src/handlers/todo-handlers';
import {createLinearTriggers} from '../src/issues/linear-triggers';
import {projectCatchUpHandlers} from '../src/issues/project-catch-up';
import {projectLauncher} from '../src/issues/project-launch';
import {createThreadOutcomes} from '../src/issues/thread-outcomes';
import {WorkspaceStore} from '../src/stores/workspace-store';
import type {ThreadMeta} from '../src/stores/workspace/types';

test('projects feature flag off blocks group handlers, catch-up, launches, outcomes, and Linear triggers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'werk-projects-flag-'));

  try {
    const store = await WorkspaceStore.open(dir, join(dir, 'data'));
    const projectId = store.projects[0]!.id;
    const thread = store.createThread(projectId, 'Work');
    store.updateThread(thread.id, {issue: {id: 'APP-1', source: 'start'}});

    const ctx = {
      store,
      env: {},
      mcp: {},
      cloudHidden: () => false,
      bots: {ofProject: () => undefined, ofThread: () => undefined},
      settings: {
        featureFlag: (id: string) => id === 'todos',
        modelFor: () => ({id: 'm', contextWindow: 1000}),
        policy: 'ask',
        secretValues: () => [],
        promptSuggestions: true,
        smallModel: {},
      },
      todos: {checkProjectTask: () => {}},
      events: {push: () => {}},
      threads: {
        status: () => 'idle',
        cachedEvents: () => [{type: 'turn.started'}],
        peekEvents: async () => [
          {type: 'turn.started', seq: 1, text: 'Fix it'},
          {type: 'turn.finished', seq: 2, status: 'completed'},
        ],
      },
      broadcastWorkspace() {},
      activate() {},
    } as unknown as AppContext;

    const handlers = projectHandlers(ctx);
    const group = {
      id: 'g',
      name: 'Launch',
      description: '',
      notes: '',
      issueIds: [],
      linearProjectIds: [],
      worktreeIds: [],
    };

    await assert.rejects(
      async () => handlers.saveWorkspaceGroup(projectId, group, 'create'),
      /Projects is turned off/,
    );

    await assert.rejects(
      async () => handlers.workspaceGroupImpact(projectId, 'g'),
      /Projects is turned off/,
    );

    await assert.rejects(
      async () => handlers.deleteWorkspaceGroup(projectId, 'g', 'rev'),
      /Projects is turned off/,
    );

    await assert.rejects(
      async () => handlers.moveWorktreesToGroup(projectId, 'g', ['w']),
      /Projects is turned off/,
    );

    await assert.rejects(
      async () => handlers.openProjectOrchestrator(projectId, 'g'),
      /Projects is turned off/,
    );

    await assert.rejects(
      async () =>
        handlers.setProjectOrchestration(projectId, 'g', {
          autoReplies: false,
          askBeforeStart: true,
        }),
      /Projects is turned off/,
    );

    const catchUp = projectCatchUpHandlers(ctx);
    await assert.rejects(
      async () => catchUp.projectCatchUp(projectId, 'default'),
      /Projects is turned off/,
    );

    await assert.rejects(
      async () => catchUp.replyProjectQuestions(projectId, 'default', [], 'ok'),
      /Projects is turned off/,
    );

    const launch = projectLauncher(ctx, {} as never, async () => ({
      projects: [],
      tickets: [],
      warnings: [],
    }));

    await assert.rejects(
      async () =>
        launch(projectId, 'default', [
          {issueId: 'APP-1', branch: 'feat/app-1', revision: 'r1'},
        ]),
      /Projects is turned off/,
    );

    const startTask = projectTaskStarter(ctx, {} as never);
    await assert.rejects(
      async () => startTask(projectId, 'default', 'local:1', 'feat/1', 'Task'),
      /Projects is turned off/,
    );

    // Background Catch-up outcome generation must not run when projects is off.
    let generated = 0;
    const recordOutcome = createThreadOutcomes(ctx, async () => {
      generated++;

      return {title: 'Done', detail: 'Summary', kind: 'change'};
    });

    recordOutcome(thread.id);
    await setImmediate();
    await setImmediate();
    assert.equal(generated, 0);

    // Background Linear auto-status triggers must not fire when projects is off.
    const linearCalls: string[] = [];
    const triggers = createLinearTriggers(
      ctx,
      () => {
        linearCalls.push('refresh');
      },
      async (_, id, target) => {
        linearCalls.push(target + ':' + id);

        return true;
      },
      0,
    );

    const pr: BranchPr = {
      number: 1,
      url: 'https://github.com/a/b/pull/1',
      title: 'Fix',
      state: 'open',
      createdAt: 2000,
    };

    await triggers.turnStarted(thread.id);
    await triggers.threadPr(thread.id, pr);
    assert.deepEqual(linearCalls, []);
    // Also verify it didn't mutate thread.linearProgress while disabled.
    assert.equal(
      (store.thread(thread.id) as ThreadMeta | undefined)?.linearProgress,
      undefined,
    );

    await store.flush();
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
