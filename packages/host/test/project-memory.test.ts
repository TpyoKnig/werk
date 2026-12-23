import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {memoryTools} from '@n8n-werk/core';
import {
  type MemoryScope,
  memoryScopeKey,
  PROJECT_MEMORY_TOPIC,
} from '@n8n-werk/protocol';

import type {AppContext} from '../src/app-context.ts';
import {fileStorage} from '../src/data/file-storage.ts';
import {memoryHandlers} from '../src/handlers/memory-handlers.ts';
import {projectHandlers} from '../src/handlers/project-handlers.ts';
import {
  flushGroupMemoryCleanup,
  projectMemoryScopes,
  threadMemoryScopes,
} from '../src/memory/long-term-memory.ts';
import {JsonMemoryStore} from '../src/stores/memory-store.ts';
import {WorkspaceStore} from '../src/stores/workspace-store.ts';
import {testEnv} from './host-env.ts';

const add = (text: string) =>
  ({kind: 'add', fields: {text, confidence: 'observed'}}) as const;

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'werk-project-memory-'));
  const store = await WorkspaceStore.open(dir, join(dir, 'data'));
  const id = store.projects[0]!.id;
  const memory = new JsonMemoryStore(testEnv(join(dir, 'data')), () => []);

  for (const groupId of ['a', 'b'])
    store.saveWorkspaceGroup(id, {
      id: groupId,
      name: groupId.toUpperCase(),
      description: '',
      notes: '',
      issueIds: [],
      linearProjectIds: [],
      worktreeIds: [],
    });

  const scope = (groupId: string): MemoryScope => ({
    kind: 'group',
    projectId: id,
    groupId,
  });

  const ctx = {
    store,
    memory,
    storage: fileStorage(join(dir, 'data')),
    settings: {featureFlag: (flag: string) => flag === 'projects'},
    memoryWatch: {feedback() {}},
    telemetry: {track() {}},
    bots: {ofProject: () => undefined},
    threads: {discard() {}},
    queue: {clear() {}},
    activate() {},
    broadcastWorkspace() {},
  } as unknown as AppContext;

  const tools = (
    threadId: string,
    askFirst = false,
    typedTurn?: () => number | undefined,
  ) =>
    memoryTools({
      store: memory,
      threadId,
      askFirst: () => askFirst,
      ...(typedTurn && {typedTurn}),
      ...projectMemoryScopes(store, id),
      group: () => threadMemoryScopes(store, id, threadId, true).group,
    });

  return {store, id, memory, scope, ctx, tools};
}

test('a group scope has its own key', () => {
  assert.equal(
    memoryScopeKey({kind: 'group', projectId: 'p', groupId: 'g'}),
    'group:p:g',
  );

  assert.notEqual(
    memoryScopeKey({kind: 'group', projectId: 'p', groupId: 'g'}),
    memoryScopeKey({kind: 'project', projectId: 'group:p:g'}),
  );
});

test('a thread reads the memory of the named project it is in now', async () => {
  const {store, id, scope} = await fixture();
  const group = (threadId: string, on = true) =>
    threadMemoryScopes(store, id, threadId, on).group;

  store.addWorktree(id, {id: 'w', repos: [], createdAt: 1});
  store.moveWorktreesToGroup(id, 'a', ['w']);
  const tree = store.createThread(id, 'In a worktree', undefined, 'w');
  const plain = store.createThread(id, 'Plain');
  const loose = store.createThread(id, 'No project');
  store.moveThreadToGroup(id, 'a', plain.id);

  assert.deepEqual(group(tree.id), scope('a'));
  assert.deepEqual(group(plain.id), scope('a'));
  assert.equal(group(loose.id), undefined);
  assert.equal(group('missing'), undefined);

  const scopes = threadMemoryScopes(store, id, plain.id, true);
  assert.deepEqual(scopes.project, {kind: 'project', projectId: id});
  assert.deepEqual(scopes.alsoRead, [scope('a')]);
  assert.deepEqual(threadMemoryScopes(store, id, loose.id, true).alsoRead, []);

  // Projects turned off: no named project's memory.
  assert.equal(group(plain.id, false), undefined);

  // A move changes what the next call gives.
  store.moveThreadToGroup(id, 'b', plain.id);
  store.moveWorktreesToGroup(id, 'b', ['w']);
  assert.deepEqual(group(plain.id), scope('b'));
  assert.deepEqual(group(tree.id), scope('b'));
  store.moveThreadToGroup(id, 'default', plain.id);
  store.moveWorktreesToGroup(id, 'default', ['w']);
  assert.equal(group(plain.id), undefined);
  assert.equal(group(tree.id), undefined);

  // The workspace's memory off turns the named project's off too.
  store.moveThreadToGroup(id, 'a', plain.id);
  store.project(id)!.memoryOff = true;
  assert.equal(group(plain.id), undefined);
});

test("a thread finds its own named project's entries and nobody else's", async () => {
  const {store, id, memory, scope, tools} = await fixture();
  const inA = store.createThread(id, 'In A');
  const loose = store.createThread(id, 'No project');
  store.moveThreadToGroup(id, 'a', inA.id);
  await memory.apply(scope('a'), add('Launch A ships in March'), 'user');
  await memory.apply(scope('b'), add('Launch B ships in June'), 'user');

  const provider = await tools(inA.id);
  const tool = provider.tools.memory!;
  const search = async (t: typeof tool, input: object = {}) =>
    (
      await t.run(
        {action: 'search', query: 'launch ships', ...input},
        {} as never,
      )
    ).output;

  assert.match(provider.sections![0]!.context!, /March/);
  assert.doesNotMatch(provider.sections![0]!.context!, /June/);
  assert.match(await search(tool), /March/);
  assert.doesNotMatch(await search(tool), /June/);
  assert.match(await search(tool, {scope: 'named-project'}), /March/);
  assert.doesNotMatch(await search(tool, {scope: 'project'}), /March|June/);

  const outside = await tools(loose.id);
  assert.doesNotMatch(outside.sections![0]!.context!, /March|June/);
  assert.doesNotMatch(await search(outside.tools.memory!), /March|June/);
  assert.doesNotMatch(
    await search(outside.tools.memory!, {scope: 'named-project'}),
    /March|June/,
  );

  // The same session after a move: the next turn's context and searches are the new project's.
  store.moveThreadToGroup(id, 'b', inA.id);
  const context = await provider.sections![0]!.refreshContext!();
  assert.match(context, /June/);
  assert.doesNotMatch(context, /March/);
  assert.match(await search(tool), /June/);
  assert.doesNotMatch(await search(tool), /March/);
});

test("an addition to the named project's memory is saved at once in a turn the user typed, and waits on a card in any other", async () => {
  const {store, id, memory, scope, ctx, tools} = await fixture();
  const thread = store.createThread(id, 'In A');
  store.moveThreadToGroup(id, 'a', thread.id);
  // The turn in progress, when the user's own message started it.
  let turn: number | undefined = 3;
  const typed = () => turn;
  const tool = (await tools(thread.id, false, typed)).tools.memory!;
  const entries = () => memory.find({scopes: [scope('a')]});

  const remember = async (text: string, from?: string, with_ = tool) => {
    const input = {
      action: 'remember',
      scope: 'named-project',
      text,
      ...(from && {from}),
    };

    const approval = await with_.policy.approval!(input, {} as never);
    // Never a card in the thread: saved, or left in the store for the user.
    assert.equal(approval?.decision, 'allow');

    return with_.run(input, {approved: approval!.action} as never);
  };

  // What the user said in their own message: theirs, with the turn it came from.
  const saved = await remember('We ship on Fridays', 'user');
  assert.match(saved.output, /^Saved in the named project's memory/);
  assert.equal(saved.meta?.memoryProposal, undefined);
  const [first] = await entries();
  assert.deepEqual(first?.scope, scope('a'));
  assert.equal(first?.source, `thread:${thread.id}`);
  assert.equal(first?.origin, 'user');
  assert.deepEqual(first?.evidence, {kind: 'user-said', from: 'user', turn: 3});
  assert.deepEqual(await memory.proposals(), []);
  // The line the chat shows for it reads the thread's own changes, whatever tool made them.
  const learned = await memoryHandlers(ctx).memoryLearned(thread.id);
  assert.deepEqual(
    learned.map(l => [l.text, l.scope, l.projectName]),
    [['We ship on Fridays', scope('a'), 'A']],
  );

  // Not twice, reworded in case or spacing or not.
  const again = await remember('we ship on  fridays', 'user');
  assert.match(again.output, /^Already in the named project's memory/);
  assert.equal((await entries()).length, 1);

  // What the agent concluded in such a turn is saved too, as its own wording.
  await remember('QA signs off on Thursdays');
  const second = (await entries()).find(e => e.text.startsWith('QA'));
  assert.equal(second?.origin, 'agent');
  assert.deepEqual(second?.evidence, {kind: 'transcript', turn: 3});

  // A turn another thread's queued message, a schedule or an outside message started: a card, and nothing saved.
  turn = undefined;
  const waits = await remember('Rollbacks need a second approver', 'user');
  assert.match(waits.output, /^Not saved yet/);
  assert.ok(waits.meta?.memoryProposal);
  assert.equal((await entries()).length, 2);
  const [pending] = await memory.proposals();
  assert.equal(pending?.source, `thread:${thread.id}`);

  // What already waits on a card stays the user's to answer, also in their next own turn.
  turn = 4;
  const still = await remember('Rollbacks need a second approver', 'user');
  assert.match(still.output, /^Not saved yet/);
  assert.equal(still.meta?.memoryProposal?.id, pending!.id);
  assert.equal((await entries()).length, 2);

  // What they dismissed is not saved behind their back either.
  await memory.reject(pending!.id);
  const refused = await remember('Rollbacks need a second approver', 'user');
  assert.equal(refused.ok, false);
  assert.match(refused.output, /already dismissed/);
  assert.equal((await entries()).length, 2);

  // The user asked to approve memory changes: a card, in their own turn too.
  const asking = (await tools(thread.id, true, typed)).tools.memory!;
  const asked = await remember('Hotfixes skip the freeze', 'user', asking);
  assert.match(asked.output, /^Not saved yet/);
  assert.equal((await entries()).length, 2);

  // Changing or forgetting an entry always waits.
  await tool.run({action: 'search', query: 'fridays'}, {} as never);
  const forget = {action: 'forget', entry_id: first!.id};
  const approval = await tool.policy.approval!(forget, {} as never);
  const out = await tool.run(forget, {approved: approval!.action} as never);
  assert.match(out.output, /^Not saved yet/);
  assert.equal((await entries()).length, 2);

  // A bot or a reviewer is given no typed turn: nothing of theirs is saved without a card.
  const unattended = (await tools(thread.id)).tools.memory!;
  const held = await remember('Deploys go out at noon', 'user', unattended);
  assert.match(held.output, /^Not saved yet/);
  assert.equal((await entries()).length, 2);
});

test("a write to the named project's memory waits for the user outside their own turn, and only while the thread is in it", async () => {
  const {store, id, memory, scope, ctx, tools} = await fixture();
  const thread = store.createThread(id, 'In A');
  const loose = store.createThread(id, 'No project');
  store.moveThreadToGroup(id, 'a', thread.id);
  const tool = (await tools(thread.id)).tools.memory!;
  const handlers = memoryHandlers(ctx);

  const remember = async (text: string) => {
    const input = {action: 'remember', scope: 'named-project', text};
    const approval = await tool.policy.approval!(input, {} as never);
    assert.ok(approval);
    // No card in the thread, even though nothing asked first: it waits in the store instead.
    assert.equal(approval.decision, 'allow');
    const out = await tool.run(input, {approved: approval.action} as never);
    assert.match(out.output, /Not saved yet/);
  };

  await remember('Launch A ships in March');
  assert.deepEqual(await memory.find({scopes: [scope('a')]}), []);
  const [first] = await memory.proposals();
  assert.deepEqual(first?.scope, scope('a'));
  assert.equal(first?.source, `thread:${thread.id}`);

  const entry = await handlers.memoryApprove(first!.id);
  assert.deepEqual(entry?.scope, scope('a'));
  assert.equal((await memory.find({scopes: [scope('a')]})).length, 1);

  // Changing or forgetting such an entry waits too.
  await tool.run({action: 'search', query: 'launch'}, {} as never);
  const forget = {action: 'forget', entry_id: entry!.id};
  const approval = await tool.policy.approval!(forget, {} as never);
  await tool.run(forget, {approved: approval!.action} as never);
  assert.equal((await memory.find({scopes: [scope('a')]})).length, 1);
  const [removal] = await memory.proposals();
  assert.equal(removal?.change.kind, 'remove');
  await memory.reject(removal!.id);

  // Approved after the thread left the project: refused, and no longer pending.
  await remember('Launch A needs sign-off from legal');
  const [second] = await memory.proposals();
  store.moveThreadToGroup(id, 'b', thread.id);
  await assert.rejects(
    async () => handlers.memoryApprove(second!.id),
    /no longer in that project/,
  );

  assert.deepEqual(await memory.proposals(), []);
  assert.equal((await memory.find({scopes: [scope('a')]})).length, 1);
  assert.deepEqual(await memory.find({scopes: [scope('b')]}), []);

  // A thread in no named project has nowhere to write it.
  const outside = (await tools(loose.id)).tools.memory!;
  await assert.rejects(
    async () =>
      outside.policy.approval!(
        {action: 'remember', scope: 'named-project', text: 'Nope'},
        {} as never,
      ),
    /not in a named project/,
  );
});

test('a proposal comes back at once with its id, and its card state follows the store', async () => {
  const {store, id, memory, scope, ctx, tools} = await fixture();
  const thread = store.createThread(id, 'In A');
  store.moveThreadToGroup(id, 'a', thread.id);
  const tool = (await tools(thread.id, true)).tools.memory!;
  const handlers = memoryHandlers(ctx);
  const input = {
    action: 'remember',
    scope: 'named-project',
    text: 'Launch A ships in March',
    topic: 'launch',
    reason: 'The user set the date.',
  };

  // No card that holds the turn, even with "ask first" on: the call is allowed and returns.
  const approval = await tool.policy.approval!(input, {} as never);
  assert.equal(approval!.decision, 'allow');
  assert.ok(!approval!.needsUser);
  const out = await tool.run(input, {approved: approval!.action} as never);
  assert.equal(out.ok, true);
  assert.match(out.output, /Don't assume it is saved/);
  const proposalId = out.meta?.memoryProposal?.id;
  assert.ok(proposalId);

  const pending = await handlers.memoryProposal(proposalId);
  assert.equal(pending?.proposal.status, 'pending');
  assert.equal(pending?.proposal.reason, 'The user set the date.');
  // The topic the agent sent is left out: the project's memory has none.
  assert.deepEqual(pending?.proposal.change, {
    kind: 'add',
    fields: {text: 'Launch A ships in March', confidence: 'observed'},
  });

  assert.equal(pending?.projectName, 'A');
  assert.equal(pending?.stale, undefined);

  // The same text again doesn't queue a second card.
  const again = await tool.run({...input, text: 'launch A ships in  March.'}, {
    approved: approval!.action,
  } as never);

  assert.equal(again.meta?.memoryProposal?.id, proposalId);
  assert.equal((await memory.proposals()).length, 1);

  // Approved as the user edited it on the card.
  const entry = await handlers.memoryApprove(proposalId, {
    kind: 'add',
    fields: {
      text: 'Launch A ships on March 3',
      topic: 'launch',
      confidence: 'observed',
    },
  });

  assert.equal(entry?.text, 'Launch A ships on March 3');
  assert.deepEqual(entry?.scope, scope('a'));
  assert.equal(entry?.topic, PROJECT_MEMORY_TOPIC);
  const approved = await handlers.memoryProposal(proposalId);
  assert.equal(approved?.proposal.status, 'approved');
  assert.equal(
    approved?.proposal.change.kind === 'add' &&
      approved.proposal.change.fields.text,
    'Launch A ships on March 3',
  );

  assert.equal(await handlers.memoryProposal('mp_missing'), null);
});

test('what the user dismissed is not proposed again for that project', async () => {
  const {store, id, memory, scope, ctx, tools} = await fixture();
  const thread = store.createThread(id, 'In A');
  const other = store.createThread(id, 'Also in A');
  const inB = store.createThread(id, 'In B');
  store.moveThreadToGroup(id, 'a', thread.id);
  store.moveThreadToGroup(id, 'a', other.id);
  store.moveThreadToGroup(id, 'b', inB.id);
  const handlers = memoryHandlers(ctx);

  const remember = async (threadId: string, text: string) => {
    const tool = (await tools(threadId)).tools.memory!;
    const input = {action: 'remember', scope: 'named-project', text};
    const approval = await tool.policy.approval!(input, {} as never);

    return tool.run(input, {approved: approval!.action} as never);
  };

  const first = await remember(thread.id, 'Deploys go out on Fridays');
  await handlers.memoryReject(first.meta!.memoryProposal!.id);
  const view = await handlers.memoryProposal(first.meta!.memoryProposal!.id);
  assert.equal(view?.proposal.status, 'rejected');
  assert.equal(view?.stale, undefined);

  // Case, spacing and closing punctuation don't make it new, in this thread or another of the project.
  for (const threadId of [thread.id, other.id]) {
    const refused = await remember(threadId, '  deploys go out on  fridays. ');
    assert.equal(refused.ok, false);
    assert.match(refused.output, /already dismissed/);
    assert.equal(refused.meta?.memoryProposal, undefined);
  }

  assert.deepEqual(await memory.proposals(), []);

  // Other text, and the same text for another project, are still proposed.
  assert.ok((await remember(thread.id, 'Deploys need a green build')).ok);
  assert.ok((await remember(inB.id, 'Deploys go out on Fridays')).ok);
  assert.deepEqual(
    (await memory.proposals()).map(p => memoryScopeKey(p.scope)),
    [memoryScopeKey(scope('a')), memoryScopeKey(scope('b'))],
  );
});

test('a stale approval fails with the reason, which the card keeps, and is not a dismissal', async () => {
  const {store, id, memory, ctx, tools} = await fixture();
  const thread = store.createThread(id, 'In A');
  store.moveThreadToGroup(id, 'a', thread.id);
  const handlers = memoryHandlers(ctx);
  const tool = (await tools(thread.id)).tools.memory!;
  const input = {
    action: 'remember',
    scope: 'named-project',
    text: 'Legal signs off on launches',
  };

  const approval = await tool.policy.approval!(input, {} as never);
  const out = await tool.run(input, {approved: approval!.action} as never);
  const proposalId = out.meta!.memoryProposal!.id;

  store.moveThreadToGroup(id, 'b', thread.id);
  // Seen on the card before anyone clicks.
  assert.match(
    (await handlers.memoryProposal(proposalId))?.stale ?? '',
    /no longer in that project/,
  );

  await assert.rejects(
    async () => handlers.memoryApprove(proposalId),
    /Not saved: the thread that proposed it is no longer in that project/,
  );

  const view = await handlers.memoryProposal(proposalId);
  assert.equal(view?.proposal.status, 'rejected');
  assert.match(view?.stale ?? '', /no longer in that project/);

  // Back in the project, the same text can be proposed again: the user never dismissed it.
  store.moveThreadToGroup(id, 'a', thread.id);
  const retry = await tool.run(input, {approved: approval!.action} as never);
  assert.equal(retry.ok, true);
  assert.equal((await memory.proposals()).length, 1);
});

test('nobody reads a pending proposal: not the context, a search, or another thread', async () => {
  const {store, id, memory, scope, tools} = await fixture();
  const thread = store.createThread(id, 'In A');
  const other = store.createThread(id, 'Also in A');
  store.moveThreadToGroup(id, 'a', thread.id);
  store.moveThreadToGroup(id, 'a', other.id);
  const provider = await tools(thread.id);
  const tool = provider.tools.memory!;
  const input = {
    action: 'remember',
    scope: 'named-project',
    text: 'Zebra rollout is paused until audit',
    reason: 'Zebra audit pending',
  };

  const approval = await tool.policy.approval!(input, {} as never);
  await tool.run(input, {approved: approval!.action} as never);
  assert.equal((await memory.proposals([scope('a')])).length, 1);

  assert.deepEqual(
    await memory.find({scopes: [scope('a')], text: 'zebra', all: true}),
    [],
  );

  assert.deepEqual(await memory.scopes(), []);

  // The proposing thread, a session opened after it, and one in the same project.
  for (const p of [provider, await tools(thread.id), await tools(other.id)]) {
    assert.doesNotMatch(await p.sections![0]!.refreshContext!(), /[Zz]ebra/);

    for (const search of [
      {action: 'search', query: 'zebra rollout audit'},
      {action: 'search', query: 'zebra', scope: 'named-project'},
      {action: 'search'},
      {action: 'open', topic: 'general'},
    ])
      assert.doesNotMatch(
        (await p.tools.memory!.run(search, {} as never)).output,
        /[Zz]ebra/,
      );
  }
});

test('deleting a named project deletes its memory and pending proposals, and nothing else', async () => {
  const {store, id, memory, scope, ctx} = await fixture();
  const workspace: MemoryScope = {kind: 'project', projectId: id};
  const handlers = projectHandlers(ctx);
  const kept = await memory.apply(scope('b'), add('B stays'), 'user');
  const gone = await memory.apply(scope('a'), add('A goes'), 'user');
  await memory.apply(workspace, add('Workspace stays'), 'user');
  await memory.propose({
    scope: scope('a'),
    change: add('A pending'),
    source: 'thread:t',
    origin: 'agent',
  });

  await assert.rejects(memory.deleteGroupMemory(workspace), /named project/);

  // A rename keeps the memory: it's kept by the project's id.
  const group = store.project(id)!.groups!.find(g => g.id === 'a')!;
  await handlers.saveWorkspaceGroup(id, {...group, name: 'Renamed'}, 'edit');
  assert.equal((await memory.find({scopes: [scope('a')]})).length, 1);

  const impact = await handlers.workspaceGroupImpact(id, 'a');
  assert.equal(impact.memories, 1);
  await handlers.deleteWorkspaceGroup(id, 'a', impact.revision);

  assert.deepEqual(await memory.find({scopes: [scope('a')], all: true}), []);
  assert.deepEqual(await memory.proposals(), []);
  assert.deepEqual(await memory.history(gone!.id), []);
  assert.equal((await memory.find({scopes: [scope('b')]}))[0]?.id, kept!.id);
  assert.equal((await memory.find({scopes: [workspace]})).length, 1);
});

test("a named project's entries all get the one topic, and a thread's direct save names its project", async () => {
  const {id, memory, scope, ctx} = await fixture();
  const filed = {
    kind: 'add',
    fields: {text: 'A ships in March', topic: 'launch', confidence: 'observed'},
  } as const;

  const entry = await memory.apply(
    scope('a'),
    filed,
    'thread:t1',
    undefined,
    undefined,
    'agent',
  );

  assert.equal(entry?.topic, PROJECT_MEMORY_TOPIC);
  assert.equal(entry?.origin, 'agent');
  assert.equal(entry?.source, 'thread:t1');
  assert.equal(entry?.writer?.actor, 'thread:t1');

  const moved = await memory.apply(
    scope('a'),
    {kind: 'update', entryId: entry!.id, fields: {topic: 'dates'}},
    'user',
  );

  assert.equal(moved?.topic, PROJECT_MEMORY_TOPIC);

  // Elsewhere topics work as before, and a direct change is the user's unless said otherwise.
  const workspace = await memory.apply(
    {kind: 'project', projectId: id},
    filed,
    'user',
  );

  assert.equal(workspace?.topic, 'launch');
  assert.equal(workspace?.origin, 'user');

  const learned = await memoryHandlers(ctx).memoryLearned('t1');
  assert.equal(learned.length, 1);
  assert.equal(learned[0]?.projectName, 'A');
  assert.deepEqual(learned[0]?.scope, scope('a'));
});

test('a failed group memory cleanup on delete is recorded and retried at startup', async () => {
  const {store, id, memory, scope, ctx} = await fixture();
  await memory.apply(scope('a'), add('A stays until retried'), 'user');

  const realDelete = memory.deleteGroupMemory.bind(memory);
  let failOnce = true;

  memory.deleteGroupMemory = async s => {
    if (failOnce) {
      failOnce = false;
      throw new Error('transient disk error');
    }

    return realDelete(s);
  };

  const handlers = projectHandlers(ctx);
  const impact = await handlers.workspaceGroupImpact(id, 'a');
  await assert.rejects(async () => {
    await handlers.deleteWorkspaceGroup(id, 'a', impact.revision);
  }, /transient disk error/);

  // The memory is still on disk after the failed delete, until startup retries pending cleanups.
  assert.equal((await memory.find({scopes: [scope('a')]})).length, 1);
  await flushGroupMemoryCleanup(ctx.storage, memory, store);
  assert.deepEqual(await memory.find({scopes: [scope('a')], all: true}), []);
});
