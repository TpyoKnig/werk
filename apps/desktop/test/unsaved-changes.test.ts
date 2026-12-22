import assert from 'node:assert/strict';
import {test} from 'node:test';

import {leavesProject} from '../src/renderer/src/app/leaves-project.ts';
import {projectChanged} from '../src/renderer/src/features/projects/project-draft.ts';
import {
  blockLeave,
  leaveBlocked,
} from '../src/renderer/src/lib/unsaved-changes.ts';

const icon = {glyph: 'book', color: 'mint' as const, image: 'data:a'};
const saved = {name: 'Demo', sources: [], icon};

test('a new workspace image counts as an unsaved change', () => {
  assert.equal(
    projectChanged(saved, {...saved, icon: {...icon, image: 'data:b'}}),
    true,
  );
});

test('putting the original image back clears the unsaved change', () => {
  assert.equal(projectChanged(saved, {...saved, icon: {...icon}}), false);
});

test('removing the icon or editing another field counts as a change', () => {
  assert.equal(projectChanged(saved, {...saved, icon: null}), true);
  assert.equal(projectChanged(saved, {...saved, name: 'Renamed'}), true);
  assert.equal(projectChanged(saved, {...saved, memoryOff: true}), true);
});

type Cover = Parameters<typeof leavesProject>[0]['covers'][number];

const project = (projectId: string): Cover => ({
  kind: 'project',
  editor: {projectId},
});

/** Settings, Memory, Scratchpad and Todos all open as a rail page. */
const railPage: Cover = {kind: 'rail'};
const at = (...covers: Cover[]) => ({covers});

test('opening Settings or Memory over workspace settings leaves it', () => {
  assert.equal(
    leavesProject(at(project('a')), at(project('a'), railPage)),
    true,
  );
});

test('going back to the thread or to another workspace leaves it', () => {
  assert.equal(leavesProject(at(project('a')), at()), true);
  assert.equal(leavesProject(at(project('a')), at(project('b'))), true);
});

test('another tab of the same workspace settings stays on it', () => {
  assert.equal(leavesProject(at(project('a')), at(project('a'))), false);
});

test('a page with unsaved changes holds back leaving until it decides', () => {
  let proceed: (() => void) | undefined;
  const unblock = blockLeave(p => ((proceed = p), true));
  let left = false;

  assert.equal(
    leaveBlocked(() => (left = true)),
    true,
  );

  assert.equal(left, false);
  proceed!();
  assert.equal(left, true);
  unblock();
});

test('once the page unregisters, leaving is no longer held', () => {
  blockLeave(() => true)();
  assert.equal(
    leaveBlocked(() => {}),
    false,
  );
});

test("closing an older page doesn't lift the newer page's guard", () => {
  const unblockOld = blockLeave(() => true);
  const unblockNew = blockLeave(() => true);

  unblockOld();
  assert.equal(
    leaveBlocked(() => {}),
    true,
  );

  unblockNew();
});
