import assert from 'node:assert/strict';
import {test} from 'node:test';

import {currentIssueId} from '../src/renderer/src/features/workspace-groups/linear-links';

test('currentIssueId resolves a moved direct link and leaves other IDs alone', () => {
  const data = {aliases: [['CET-1', 'ENG-40']] as [string, string][]};

  assert.equal(currentIssueId(data, 'CET-1'), 'ENG-40');
  assert.equal(currentIssueId(data, 'CET-2'), 'CET-2');
  // Search results and snapshots cached without a moved ticket carry no aliases.
  assert.equal(currentIssueId({}, 'CET-1'), 'CET-1');
  assert.equal(currentIssueId(undefined, 'CET-1'), 'CET-1');
});
