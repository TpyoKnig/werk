import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  WorkspaceGroup,
  WorkspaceIcon,
} from '@n8n-werk/protocol/host-api/types';

import {iconSaves} from '../src/renderer/src/features/workspace-groups/icon-saves';

type Icon = WorkspaceIcon | null;

const start: WorkspaceIcon = {glyph: 'stack', color: 'blue'};
const red: WorkspaceIcon = {glyph: 'stack', color: 'red'};
const redRocket: WorkspaceIcon = {glyph: 'rocket', color: 'red'};

const project = (icon: WorkspaceIcon, name = 'Launch'): WorkspaceGroup => ({
  id: 'g',
  name,
  description: '',
  notes: '',
  worktreeIds: [],
  issueIds: [],
  linearProjectIds: [],
  icon,
});

/** A host that answers a save only when told to. */
function slowHost() {
  const saves: {
    name: string;
    icon: Icon;
    done: () => void;
    fail: (e: Error) => void;
  }[] = [];

  const errors: unknown[] = [];

  const icons = iconSaves(
    project(start),
    ({name}, icon) =>
      new Promise<void>((done, fail) => {
        saves.push({name, icon, done, fail});
      }),
    err => errors.push(err),
  );

  return {icons, saves, errors};
}

const tick = () => new Promise(resolve => setImmediate(resolve));

test('an icon picked before the color is saved keeps the color', async () => {
  const {icons, saves} = slowHost();
  icons.pick(red);
  assert.deepEqual(icons.shown(), red);
  icons.pick({...icons.shown()!, glyph: 'rocket'});
  assert.equal(saves.length, 1, 'one save at a time');

  saves[0]!.done();
  await tick();
  assert.deepEqual(saves[1]!.icon, redRocket);

  // The host's answer to the first save comes late.
  icons.arrived(project(red));
  assert.deepEqual(icons.shown(), redRocket);
  saves[1]!.done();
  await tick();
  assert.deepEqual(icons.shown(), redRocket);
  icons.arrived(project(redRocket));
  assert.deepEqual(icons.shown(), redRocket);
  assert.equal(saves.length, 2);
});

test('picks made during a save go out as the last of them', async () => {
  const {icons, saves} = slowHost();
  icons.pick(red);
  icons.pick(redRocket);
  icons.pick(null);
  icons.arrived(project(start, 'Renamed'));
  assert.equal(icons.shown(), null);
  saves[0]!.done();
  await tick();
  assert.equal(saves[1]!.icon, null);
  assert.equal(saves[1]!.name, 'Renamed', 'a rename in between is kept');
  saves[1]!.done();
  await tick();
  assert.equal(saves.length, 2);
});

test('a failed save goes back to the icon the host has and says so', async () => {
  const {icons, saves, errors} = slowHost();
  icons.pick(red);
  saves[0]!.fail(new Error('offline'));
  await tick();
  assert.deepEqual(icons.shown(), start);
  assert.equal(errors.length, 1);

  // With a newer pick waiting, that one is saved instead.
  icons.pick(red);
  icons.pick(redRocket);
  saves[1]!.fail(new Error('offline'));
  await tick();
  assert.equal(errors.length, 1);
  assert.deepEqual(saves[2]!.icon, redRocket);
  assert.deepEqual(icons.shown(), redRocket);
});

test('a change from another window shows once the pick is saved', async () => {
  const {icons, saves} = slowHost();
  const theirs: WorkspaceIcon = {glyph: 'bug', color: 'green'};
  icons.pick(red);
  saves[0]!.done();
  await tick();
  icons.arrived(project(theirs));
  assert.deepEqual(icons.shown(), theirs);
  icons.arrived(project(start));
  assert.deepEqual(icons.shown(), start);
});
