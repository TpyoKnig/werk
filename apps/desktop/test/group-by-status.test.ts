import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {
  LinearIssue,
  LinearStatus,
  ProjectIssues,
} from '@n8n-werk/protocol/host-api/types';

import {groupByStatus} from '../src/renderer/src/features/issues/group-by-status';

const s = (name: string, type: string): LinearStatus => ({name, type});

const ENG = [
  s('Backlog', 'backlog'),
  s('Todo', 'unstarted'),
  s('In Progress', 'started'),
  s('Review', 'started'),
  s('Blocked', 'started'),
  s('Done', 'completed'),
  s('Canceled', 'canceled'),
  s('Triage', 'triage'),
];

const issue = (
  id: string,
  status: LinearStatus,
  team = 'ENG',
): LinearIssue => ({
  id,
  title: id,
  url: `https://linear.app/x/issue/${id}`,
  status,
  team: {key: team, name: team},
  labels: [],
});

const project = (
  issues: LinearIssue[],
  statuses: Record<string, LinearStatus[]> = {ENG},
): ProjectIssues => ({
  connected: true,
  issues: Object.fromEntries(issues.map(i => [i.id, i])),
  statuses,
});

const w = (id: string, issueId: string | null = null) => ({id, issueId});
const summary = (groups: ReturnType<typeof groupByStatus>) =>
  groups.map(
    g =>
      `${g.key}:${[...g.mainThreadIds.map(t => `main/${t}`), ...g.worktreeIds].join(',')}`,
  );

describe('groupByStatus', () => {
  it('lists No issue first, then started, unstarted, backlog, triage, done and canceled', () => {
    const issues = project([
      issue('E-1', s('Canceled', 'canceled')),
      issue('E-2', s('Done', 'completed')),
      issue('E-3', s('Backlog', 'backlog')),
      issue('E-4', s('Todo', 'unstarted')),
      issue('E-5', s('Blocked', 'started')),
      issue('E-6', s('Review', 'started')),
      issue('E-7', s('In Progress', 'started')),
      issue('E-8', s('Triage', 'triage')),
    ]);

    const groups = groupByStatus({
      worktrees: [
        w('a', 'E-1'),
        w('b', 'E-2'),
        w('c', 'E-3'),
        w('d', 'E-4'),
        w('e', 'E-5'),
        w('f', 'E-6'),
        w('g', 'E-7'),
        w('h', 'E-8'),
        w('i'),
      ],
      mainThreads: [],
      issues,
    });

    assert.deepEqual(summary(groups), [
      'none:i',
      'status:in progress:g',
      'status:review:f',
      'status:blocked:e',
      'status:todo:d',
      'status:backlog:c',
      'status:triage:h',
      'status:done:b',
      'status:canceled:a',
    ]);
  });

  it('folds Done and Canceled by default, and nothing else', () => {
    const groups = groupByStatus({
      worktrees: [w('a', 'E-1'), w('b', 'E-2'), w('c', 'E-3')],
      mainThreads: [],
      issues: project([
        issue('E-1', s('Done', 'completed')),
        issue('E-2', s('Canceled', 'canceled')),
        issue('E-3', s('In Progress', 'started')),
      ]),
    });

    assert.deepEqual(
      groups.map(g => [g.status?.name ?? null, g.defaultFolded]),
      [
        [null, false],
        ['In Progress', false],
        ['Done', true],
        ['Canceled', true],
      ],
    );
  });

  it("merges statuses of the same name across teams, in the first team's order", () => {
    const groups = groupByStatus({
      worktrees: [w('a', 'O-1'), w('b', 'E-1'), w('c', 'O-2'), w('d', 'E-2')],
      mainThreads: [],
      issues: project(
        [
          issue('E-1', s('In Progress', 'started')),
          issue('E-2', s('Review', 'started')),
          issue('O-1', s('In progress', 'started'), 'OPS'),
          issue('O-2', s('QA', 'started'), 'OPS'),
        ],
        {
          ENG,
          OPS: [
            s('QA', 'started'),
            s('In progress', 'started'),
            s('Done', 'completed'),
          ],
        },
      ),
    });

    assert.deepEqual(summary(groups), [
      'none:',
      'status:in progress:a,b',
      'status:review:d',
      'status:qa:c',
    ]);

    // The group goes by its first team's name.
    assert.equal(groups[1]?.status?.name, 'In Progress');
  });

  it('puts worktrees whose issue is not read yet (or without data) under No issue', () => {
    assert.deepEqual(
      summary(
        groupByStatus({
          worktrees: [w('a', 'E-1'), w('b', 'E-9'), w('c')],
          mainThreads: [],
          issues: project([issue('E-1', s('Todo', 'unstarted'))]),
        }),
      ),
      ['none:b,c', 'status:todo:a'],
    );

    assert.deepEqual(
      summary(
        groupByStatus({
          worktrees: [w('a', 'E-1')],
          mainThreads: [],
          issues: null,
        }),
      ),
      ['none:a'],
    );
  });

  it('shows a linked main-checkout thread only under its status, not duplicated under No issue', () => {
    const groups = groupByStatus({
      worktrees: [w('a', 'E-1')],
      mainThreads: [
        {id: 't1', issueId: 'E-2'},
        {id: 't2', issueId: null},
      ],
      issues: project([
        issue('E-1', s('In Progress', 'started')),
        issue('E-2', s('Review', 'started')),
      ]),
    });

    assert.deepEqual(summary(groups), [
      'none:main/t2',
      'status:in progress:a',
      'status:review:main/t1',
    ]);
  });

  it("gives a status missing from its team's list a group after the known ones of its type", () => {
    const groups = groupByStatus({
      worktrees: [w('a', 'E-1'), w('b', 'E-2')],
      mainThreads: [],
      issues: project(
        [
          issue('E-1', s('Deploying', 'started')),
          issue('E-2', s('Todo', 'unstarted')),
        ],
        {ENG: [s('Todo', 'unstarted'), s('In Progress', 'started')]},
      ),
    });

    assert.deepEqual(summary(groups), [
      'none:',
      'status:deploying:a',
      'status:todo:b',
    ]);
  });

  it('keeps the given worktree order within a group', () => {
    const groups = groupByStatus({
      worktrees: [w('c', 'E-3'), w('a', 'E-1'), w('b', 'E-2')],
      mainThreads: [],
      issues: project([
        issue('E-1', s('Todo', 'unstarted')),
        issue('E-2', s('Todo', 'unstarted')),
        issue('E-3', s('Todo', 'unstarted')),
      ]),
    });

    assert.deepEqual(groups[1]?.worktreeIds, ['c', 'a', 'b']);
  });

  it('leaves an empty No issue out when the main checkout is not there', () => {
    const issues = project([issue('E-1', s('Todo', 'unstarted'))]);

    assert.deepEqual(
      summary(
        groupByStatus({
          worktrees: [w('a', 'E-1')],
          mainThreads: [],
          issues,
          emptyFallback: false,
        }),
      ),
      ['status:todo:a'],
    );

    assert.deepEqual(
      summary(
        groupByStatus({
          worktrees: [w('a', 'E-1'), w('b')],
          mainThreads: [],
          issues,
          emptyFallback: false,
        }),
      ),
      ['none:b', 'status:todo:a'],
    );
  });
});
