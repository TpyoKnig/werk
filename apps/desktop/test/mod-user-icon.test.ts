import assert from 'node:assert/strict';
import {test} from 'node:test';

import {CodeIcon, Code2Icon, PinIcon} from 'lucide-react';

import {
  namedModIcon,
  pickedIcon,
} from '../src/renderer/src/features/mods/mod-icon-name.ts';

test("a mod's own icon keeps its older aliases, but a user's pick draws the Lucide icon the picker showed", () => {
  // Mods that said `code` before any Lucide name worked got Code2, and still do.
  assert.equal(namedModIcon('code'), Code2Icon);
  assert.equal(namedModIcon(' Code '), Code2Icon);
  // The user picked Lucide's `code` (or `pin`) in the picker: that's what shows.
  assert.equal(pickedIcon({customIcon: 'code'}), CodeIcon);
  assert.equal(pickedIcon({customIcon: 'pin'}), PinIcon);
  // No pick, or one Lucide no longer has, leaves the mod's own icon to draw.
  assert.equal(pickedIcon({}), undefined);
  assert.equal(pickedIcon({customIcon: 'not-an-icon'}), undefined);
});
