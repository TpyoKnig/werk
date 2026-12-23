import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  revealTargets,
  selectionsToRestore,
} from '../src/renderer/src/features/changes/reveal-lines.ts';

test('revealTargets shows the lines with three around them, inside the file', () => {
  // A finding deep in a folded region: both ends with context.
  assert.deepEqual(revealTargets(640, 648, 1000), [637, 651]);
  // One line.
  assert.deepEqual(revealTargets(10, 10, 100), [7, 13]);
  // Near the top and the bottom, kept in the file.
  assert.deepEqual(revealTargets(2, 3, 100), [1, 6]);
  assert.deepEqual(revealTargets(98, 100, 100), [95, 100]);
  // Lines given the wrong way round, or past the end of a shorter file.
  assert.deepEqual(revealTargets(20, 12, 100), [9, 23]);
  assert.deepEqual(revealTargets(50, 60, 40), [40, 40]);
  // No context.
  assert.deepEqual(revealTargets(5, 6, 100, 0), [5, 6]);
});

test('selectionsToRestore keeps what the user selected, and not a bare caret', () => {
  const caret = {
    startLineNumber: 1,
    startColumn: 1,
    endLineNumber: 1,
    endColumn: 1,
  };

  const range = {
    startLineNumber: 4,
    startColumn: 3,
    endLineNumber: 6,
    endColumn: 1,
  };

  // Nothing selected: the reveal's carets stay; putting the caret back on a folded line would unfold it again.
  assert.equal(selectionsToRestore(null), null);
  assert.equal(selectionsToRestore([]), null);
  assert.equal(selectionsToRestore([caret]), null);
  // A selection the user made is put back as it was.
  assert.deepEqual(selectionsToRestore([range]), [range]);
  assert.deepEqual(selectionsToRestore([caret, range]), [caret, range]);
});
