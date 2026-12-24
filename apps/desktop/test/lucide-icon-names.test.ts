import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  LUCIDE_ICON_ALIASES,
  LUCIDE_ICON_NAMES,
} from '@n8n-werk/protocol/host-api/icons';
import {
  Code2Icon,
  GitBranchIcon,
  HouseIcon,
  icons,
  TreePalmIcon,
} from 'lucide-react';

import {LUCIDE_ICON_TAGS} from '../src/renderer/src/lib/lucide-icon-tags.ts';
import {lucideIcon} from '../src/renderer/src/lib/lucide-icons.ts';

const toPascal = (name: string) =>
  name
    .split('-')
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');

test('the protocol lists each lucide-react icon once (after a lucide-react upgrade, run: pnpm --filter @n8n-werk/desktop gen:lucide-icons)', () => {
  const listed = LUCIDE_ICON_NAMES.map(toPascal);

  assert.deepEqual(
    listed.filter(name => !(name in icons)),
    [],
    'names lucide-react no longer has',
  );

  assert.deepEqual(
    Object.keys(icons).filter(name => !listed.includes(name)),
    [],
    'lucide-react icons missing from the list',
  );

  assert.equal(new Set(listed).size, listed.length);
});

test('any Lucide name finds its icon, in any case; other names find none', () => {
  assert.equal(lucideIcon('git-branch'), GitBranchIcon);
  assert.equal(lucideIcon(' Tree-Palm '), TreePalmIcon);
  assert.equal(lucideIcon('code-xml'), Code2Icon);
  // Older names still draw the icon they were renamed to.
  assert.equal(lucideIcon('home'), HouseIcon);
  assert.equal(lucideIcon('Code-2'), Code2Icon);
  for (const name of [
    undefined,
    null,
    123,
    '',
    'not-an-icon',
    'GitBranch',
    'constructor',
  ])
    assert.equal(lucideIcon(name), undefined, String(name));
});

test('every listed icon has search words, and no others do', () => {
  assert.deepEqual(
    LUCIDE_ICON_NAMES.filter(name => !LUCIDE_ICON_TAGS[name]),
    [],
  );

  assert.equal(Object.keys(LUCIDE_ICON_TAGS).length, LUCIDE_ICON_NAMES.length);
  assert.match(LUCIDE_ICON_TAGS.trash ?? '', /\bdelete\b/);
});

test('every older name points at a listed icon and draws it', () => {
  assert.ok(Object.keys(LUCIDE_ICON_ALIASES).length > 100);

  for (const [alias, name] of Object.entries(LUCIDE_ICON_ALIASES)) {
    assert.ok(name && LUCIDE_ICON_NAMES.includes(name), alias);
    assert.ok(!LUCIDE_ICON_NAMES.includes(alias as never), alias);
    assert.equal(lucideIcon(alias), lucideIcon(name), alias);
  }
});
