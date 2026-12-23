import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {BundleRepo} from '@n8n-werk/protocol/host-api/thread-bundle';
import type {Project} from '@n8n-werk/protocol/host-api/types';

import {matchingProject} from '../src/renderer/src/features/thread-bundle/match-project.ts';

/** A workspace whose folders are checkouts of `remotes`, in order; null for a folder that isn't a known repository. */
const workspace = (id: string, ...remotes: (string | null)[]) =>
  ({
    id,
    ...(id.startsWith('bot') && {botId: id}),
    sources: remotes.map((remote, i) => ({
      kind: 'folder',
      id: `${id}-${i}`,
      name: `${id}-${i}`,
      path: `/code/${id}-${i}`,
      problem: null,
      ...(remote && {repo: {remote, defaultBranch: 'main'}}),
    })),
  }) as unknown as Project;

const theirs = (remote?: string, remote2?: string): BundleRepo[] => [
  {folder: '$project', branch: 'main', commit: 'abc1234', remote},
  {folder: '$project2', branch: 'main', commit: 'abc1234', remote: remote2},
];

test('the one workspace checked out from their repository is chosen, wherever the active one is', () => {
  const projects = [
    workspace('b', 'github.com/acme/b'),
    workspace('a', 'github.com/acme/a'),
  ];

  assert.equal(matchingProject(projects, theirs('github.com/acme/a')), 'a');
});

test('none is chosen when no workspace, or several, are checkouts of their repository', () => {
  const projects = [
    workspace('a1', 'github.com/acme/a'),
    workspace('a2', 'github.com/acme/a'),
    workspace('b', 'github.com/acme/b'),
  ];

  assert.equal(matchingProject(projects, theirs('github.com/acme/a')), null);
  assert.equal(matchingProject(projects, theirs('github.com/acme/c')), null);
});

test('none is chosen when the bundle has no remote, even with one workspace', () => {
  const projects = [workspace('a', 'github.com/acme/a')];

  assert.equal(matchingProject(projects, theirs()), null);
  assert.equal(matchingProject(projects, []), null);
});

test("only a workspace's first folder, where $project points, is matched", () => {
  const projects = [
    workspace('other', null, 'github.com/acme/a'),
    workspace('a', 'github.com/acme/a', 'github.com/acme/b'),
  ];

  assert.equal(matchingProject(projects, theirs('github.com/acme/a')), 'a');
  assert.equal(matchingProject(projects, theirs('github.com/acme/b')), null);
});

test('only the repository their $project was is matched, not one of their other folders', () => {
  const projects = [workspace('a', 'github.com/acme/a')];

  assert.equal(
    matchingProject(projects, theirs(undefined, 'github.com/acme/a')),
    null,
  );
});

test("bots' places don't count as workspaces", () => {
  // A bot given the user's checkout has the same remote; the user's workspace is still the one match.
  assert.equal(
    matchingProject(
      [
        workspace('a', 'github.com/acme/a'),
        workspace('bot1', 'github.com/acme/a'),
      ],
      theirs('github.com/acme/a'),
    ),
    'a',
  );

  assert.equal(
    matchingProject(
      [
        workspace('bot1', 'github.com/acme/a'),
        workspace('b', 'github.com/acme/b'),
      ],
      theirs('github.com/acme/a'),
    ),
    null,
  );
});

test('remotes match whatever the case of owner and repository', () => {
  assert.equal(
    matchingProject(
      [workspace('a', 'github.com/Acme/API')],
      theirs('github.com/acme/api'),
    ),
    'a',
  );

  assert.equal(
    matchingProject(
      [workspace('a', 'github.com/acme/api')],
      theirs('github.com/Acme/API'),
    ),
    'a',
  );
});
