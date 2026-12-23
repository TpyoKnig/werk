import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  fileTree,
  type TreeNode,
} from '../src/renderer/src/features/pr-review/file-tree.ts';

const f = (path: string, additions = 1, deletions = 0) => ({
  path,
  additions,
  deletions,
});

/** The tree as indented lines: folders end with `/`, files show their counts. */
const outline = (nodes: TreeNode[], depth = 0): string[] =>
  nodes.flatMap(n =>
    n.kind === 'folder'
      ? [
          `${'  '.repeat(depth)}${n.name}/ +${n.additions} -${n.deletions} !${n.findings}`,
          ...outline(n.children, depth + 1),
        ]
      : [
          `${'  '.repeat(depth)}${n.name} +${n.additions} -${n.deletions} !${n.findings}`,
        ],
  );

test('fileTree compresses single-folder chains, down to where the tree branches', () => {
  const tree = fileTree([
    f('packages/cli/src/modules/a/one.ts'),
    f('packages/cli/src/modules/b/two.ts'),
  ]);

  assert.deepEqual(outline(tree), [
    'packages/cli/src/modules/ +2 -0 !0',
    '  a/ +1 -0 !0',
    '    one.ts +1 -0 !0',
    '  b/ +1 -0 !0',
    '    two.ts +1 -0 !0',
  ]);

  const top = tree[0];
  assert.equal(top?.kind, 'folder');
  assert.equal(top.path, 'packages/cli/src/modules');
  assert.equal(
    top.kind === 'folder' ? top.children[0]?.path : undefined,
    'packages/cli/src/modules/a',
  );
});

test('fileTree keeps a folder with a file and a folder, and does not fold a file into its folder', () => {
  assert.deepEqual(
    outline(
      fileTree([f('src/lib/util.ts'), f('src/index.ts'), f('only/x.ts')]),
    ),
    [
      'only/ +1 -0 !0',
      '  x.ts +1 -0 !0',
      'src/ +2 -0 !0',
      '  lib/ +1 -0 !0',
      '    util.ts +1 -0 !0',
      '  index.ts +1 -0 !0',
    ],
  );
});

test('fileTree sorts folders first, then files, by name ignoring case, numbers in order', () => {
  const tree = fileTree([
    f('README.md'),
    f('b.ts'),
    f('A.ts'),
    f('step10.ts'),
    f('step2.ts'),
    f('zeta/z.ts'),
    f('alpha/a.ts'),
  ]);

  assert.deepEqual(
    tree.map(n => n.name),
    ['alpha', 'zeta', 'A.ts', 'b.ts', 'README.md', 'step2.ts', 'step10.ts'],
  );
});

test('fileTree adds up lines and findings per folder', () => {
  const tree = fileTree(
    [
      f('app/a.ts', 10, 2),
      f('app/deep/b.ts', 3, 4),
      f('app/deep/c.ts', 0, 7),
      f('top.ts', 1, 1),
    ],
    new Map([
      ['app/a.ts', 2],
      ['app/deep/c.ts', 1],
      ['gone.ts', 5],
    ]),
  );

  assert.deepEqual(outline(tree), [
    'app/ +13 -13 !3',
    '  deep/ +3 -11 !1',
    '    b.ts +3 -4 !0',
    '    c.ts +0 -7 !1',
    '  a.ts +10 -2 !2',
    'top.ts +1 -1 !0',
  ]);

  assert.deepEqual(fileTree([]), []);
});
