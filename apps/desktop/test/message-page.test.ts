import assert from 'node:assert/strict';
import {test} from 'node:test';

import {messagePage} from '../src/renderer/src/app/message-page.ts';

const place = {
  activeProjectId: 'p',
  activeWorktreeId: null,
  activePlacement: 'local' as const,
  activeDraftParentId: null,
};

test('a message belongs to its thread, whatever place is open', () => {
  assert.equal(messagePage('a', place), 'a');
  assert.equal(messagePage('a', null), 'a');
});

test("new threads' pages are told apart by where they would start", () => {
  const page = messagePage(null, place);
  assert.equal(messagePage(null, {...place}), page);
  assert.notEqual(messagePage(null, {...place, activeProjectId: 'q'}), page);
  assert.notEqual(messagePage(null, {...place, activeWorktreeId: 'w'}), page);
  assert.notEqual(
    messagePage(null, {...place, activeDraftParentId: 'a'}),
    page,
  );
});
