import assert from 'node:assert/strict';
import {test} from 'node:test';

import {slotHeading} from '../src/renderer/src/features/mods/slot-heading.ts';

test('a page or panel keeps its own heading until the user renames it or picks an icon', () => {
  assert.equal(slotHeading({title: 'Rabbit'}), undefined);
});

test("a renamed page or panel shows the user's name over the view's heading", () => {
  assert.deepEqual(slotHeading({title: 'Bunny', officialTitle: 'Rabbit'}), {
    title: 'Bunny',
  });
});

test("a picked icon replaces only the icon, leaving the view's heading", () => {
  assert.deepEqual(slotHeading({title: 'Rabbit', customIcon: 'carrot'}), {
    icon: 'carrot',
  });

  assert.deepEqual(
    slotHeading({
      title: 'Bunny',
      officialTitle: 'Rabbit',
      customIcon: 'carrot',
    }),
    {title: 'Bunny', icon: 'carrot'},
  );
});
