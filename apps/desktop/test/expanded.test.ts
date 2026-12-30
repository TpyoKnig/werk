import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  expandedFor,
  groupKeys,
  isOpen,
  newExpanded,
  setOpen,
  toolKey,
  workedOpen,
} from '../src/renderer/src/features/transcript/expanded.ts';
import {
  type Grouped,
  groupItems,
} from '../src/renderer/src/features/transcript/group-items.ts';
import type {Item} from '../src/renderer/src/features/transcript/transcript-reducer.ts';

type Worked = Extract<Grouped, {kind: 'worked'}>;
type Activity = Extract<Grouped, {kind: 'activity'}>;

const tool = (id: string, command = `echo ${id}`): Item => ({
  kind: 'tool',
  id,
  tool: 'run_command',
  input: {command},
  output: id,
  status: 'ok',
});

const user: Item = {
  kind: 'user',
  id: 'u',
  text: 'Fix it',
  threadId: 't',
  attachments: [],
};

const say = (id: string): Item => ({kind: 'assistant', id, text: id});
const end: Item = {kind: 'turn-end', id: 'end', steps: [], durationMs: 1000};

// While running: an activity group, a message, another activity group, and the final reply still streaming.
const live = [user, tool('a'), tool('b'), say('mid'), tool('c'), say('reply')];

const activities = (grouped: Grouped[]) =>
  grouped.filter((g): g is Activity => g.kind === 'activity');

const worked = (items: Item[]): Worked => {
  const found = groupItems(items).find((g): g is Worked => g.kind === 'worked');
  assert.ok(found, 'the turn folds');

  return found;
};

test('a stopped turn stays in view, with the message that steered it', () => {
  const steer: Item = {...user, id: 's', text: 'Merge them', steered: true};
  const notice: Item = {
    kind: 'notice',
    id: 'n',
    tone: 'info',
    text: 'Stopped.',
  };

  const stopped: Item = {...end, stopped: true} as Item;
  const grouped = groupItems([
    user,
    tool('a'),
    steer,
    tool('b'),
    notice,
    stopped,
  ]);

  assert.ok(!grouped.some(g => g.kind === 'worked'));
  assert.ok(grouped.some(g => g.kind === 'user' && g.id === 's'));
  assert.ok(grouped.some(g => g.kind === 'notice'));
  assert.equal(activities(grouped).length, 2);
});

const steer = (id: string): Item => ({...user, id, steered: true}) as Item;
const ids = (items: readonly {id: string}[]) => items.map(i => i.id);

test('an answer finished before the user steered stays in view, with their message', () => {
  const grouped = groupItems([
    user,
    say('starting'),
    tool('a'),
    say('summary'),
    steer('s'),
    say('answer'),
    end,
  ]);

  assert.deepEqual(ids(grouped), [
    'u',
    'worked-end',
    'summary',
    's',
    'answer',
    'fork-end',
  ]);

  const [said] = worked([
    user,
    say('starting'),
    tool('a'),
    say('summary'),
    steer('s'),
    say('answer'),
    end,
  ]).items;

  assert.equal(said?.id, 'starting');
});

test('a message that steered between two steps stays in view, but what the agent said while working folds', () => {
  const grouped = groupItems([
    user,
    say('starting'),
    tool('a'),
    steer('s1'),
    steer('s2'),
    say('checking'),
    tool('b'),
    say('answer'),
    end,
  ]);

  assert.deepEqual(ids(grouped), [
    'u',
    'worked-end',
    's1',
    's2',
    'answer',
    'fork-end',
  ]);
});

test('a plain answer the user steered after has nothing to fold', () => {
  const grouped = groupItems([
    user,
    say('first'),
    steer('s'),
    say('second'),
    end,
  ]);

  assert.deepEqual(ids(grouped), ['u', 'first', 's', 'second', 'fork-end']);
});

test('the fold stays closed when nothing was opened', () => {
  assert.equal(workedOpen(newExpanded(), worked([...live, end])), false);
});

test('a row opened while the turn ran opens the fold, and stays open in it', () => {
  const store = newExpanded();
  const [first] = activities(groupItems(live));
  assert.ok(first);
  setOpen(store, groupKeys(first.items), true);
  setOpen(store, [toolKey('b')], true);

  const folded = worked([...live, end]);
  assert.equal(workedOpen(store, folded), true);
  const [inside] = activities(folded.items);
  assert.equal(isOpen(store, groupKeys(inside?.items ?? [])), true);
  assert.equal(isOpen(store, [toolKey('b')]), true);
});

test('an activity group that grows after it was opened still counts as open', () => {
  const store = newExpanded();
  const [first] = activities(groupItems([user, tool('a')]));
  setOpen(store, groupKeys(first?.items ?? []), true);

  const [grown] = activities(groupItems([user, tool('a'), tool('b')]));
  assert.equal(isOpen(store, groupKeys(grown?.items ?? [])), true);
});

test('closing what was opened lets the turn fold closed', () => {
  const store = newExpanded();
  setOpen(store, [toolKey('c')], true);
  setOpen(store, [toolKey('c')], false);
  assert.equal(workedOpen(store, worked([...live, end])), false);
});

test("the user's own choice for a fold wins over what's open inside", () => {
  const store = newExpanded();
  const folded = worked([...live, end]);
  setOpen(store, [toolKey('a')], true);
  store.worked.set(folded.id, false);
  assert.equal(workedOpen(store, folded), false);
  store.worked.set(folded.id, true);
  setOpen(store, [toolKey('a')], false);
  assert.equal(workedOpen(store, folded), true);
});

test('each thread keeps its own store, for the 16 most recently viewed', () => {
  const first = expandedFor('thread-0');
  setOpen(first, [toolKey('x')], true);
  assert.equal(expandedFor('thread-0'), first);
  assert.notEqual(expandedFor('thread-1'), first);

  for (let i = 1; i <= 16; i++) expandedFor(`thread-${i}`);
  assert.equal(isOpen(expandedFor('thread-0'), [toolKey('x')]), false);
});

test('whitespace-only assistant deltas do not split activity groups or count as the final reply', () => {
  const blank: Item = {kind: 'assistant', id: 'blank', text: '\n\n  '};
  const running = groupItems([user, tool('a'), blank, tool('b')]);
  assert.equal(activities(running).length, 1);
  assert.deepEqual(
    activities(running)[0]?.items.map(i => i.id),
    ['a', 'b'],
  );

  const finished = groupItems([user, tool('a'), say('real'), blank, end]);
  const w = finished.find((g): g is Worked => g.kind === 'worked');
  assert.ok(w);
  assert.ok(finished.some(g => g.kind === 'assistant' && g.id === 'real'));
  assert.ok(!finished.some(g => g.kind === 'assistant' && g.id === 'blank'));
});

test('mid-turn memory items stay out of the worked fold so they do not split activity inside it', () => {
  const mem: Item = {kind: 'memory', id: 'm1', phase: 'resumed', limit: true};
  const finished = groupItems([
    user,
    tool('a'),
    mem,
    tool('b'),
    say('done'),
    end,
  ]);

  const w = finished.find((g): g is Worked => g.kind === 'worked');
  assert.ok(w);
  assert.equal(activities(w.items).length, 1);
  assert.deepEqual(
    activities(w.items)[0]?.items.map(i => i.id),
    ['a', 'b'],
  );

  assert.ok(finished.some(g => g.kind === 'memory' && g.id === 'm1'));
});
