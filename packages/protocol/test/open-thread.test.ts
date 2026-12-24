import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  actsOnOpenThread,
  parseViewing,
  ViewingTracker,
} from '../src/host-api/open-thread.ts';

const session = (threadId: string | null) => ({projectId: 'p', threadId});

test('only calls that rely on the open thread carry what the client shows', () => {
  assert.equal(actsOnOpenThread('sendMessage', [{text: 'hi'}]), true);
  assert.equal(actsOnOpenThread('queueMessage', [{text: 'hi'}]), true);
  assert.equal(actsOnOpenThread('queueMessage', [{threadId: 'a'}]), false);
  assert.equal(actsOnOpenThread('getWorkspace', []), false);
});

test('a thread just asked for counts as shown, whatever is still pushed about the last one', () => {
  const viewing = new ViewingTracker();
  viewing.fetched(session('a'));
  viewing.opened('b');
  viewing.pushed(session('a'));
  assert.deepEqual(viewing.current, session('b'));

  viewing.pushed(session('b'));
  viewing.pushed(session('c'));
  assert.deepEqual(viewing.current, session('c'));
});

test('a thread that could not be opened gives way to the next session', () => {
  const viewing = new ViewingTracker();
  viewing.fetched(session('a'));
  viewing.opened('gone');
  viewing.openFailed('gone');
  viewing.pushed(session('a'));
  assert.deepEqual(viewing.current, session('a'));
});

test('a new thread is told apart from another one in the same project', () => {
  const viewing = new ViewingTracker();
  viewing.pushed({...session(null), draftRevision: '1'});
  assert.deepEqual(viewing.current, {...session(null), draftRevision: '1'});

  // Started while a thread was still opening: it's the one shown now.
  viewing.opened('b');
  viewing.fetched({...session(null), draftRevision: '2'});
  assert.deepEqual(viewing.current, {...session(null), draftRevision: '2'});
  viewing.pushed(session('a'));
  assert.deepEqual(viewing.current, session('a'));
});

test('what a client sends is checked', () => {
  assert.equal(parseViewing(undefined), undefined);
  assert.equal(parseViewing({threadId: 3, projectId: null}), undefined);
  assert.equal(parseViewing({...session(null), draftRevision: 3}), undefined);
  assert.deepEqual(parseViewing(session(null)), session(null));
});
