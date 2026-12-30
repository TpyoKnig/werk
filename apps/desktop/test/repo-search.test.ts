import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {GitHubRepoSummary} from '@n8n-werk/protocol/host-api/types';

import {visibleRepos} from '../src/renderer/src/features/workspaces/repo-search-pure';

const repo = (fullName: string): GitHubRepoSummary => ({
  fullName,
  owner: fullName.split('/')[0]!,
  name: fullName.split('/')[1]!,
  url: `https://github.com/${fullName}.git`,
  isPrivate: false,
  updatedAt: '2026-12-24T10:00:00Z',
});

const names = (repos: GitHubRepoSummary[]) => repos.map(r => r.fullName);
const recent = [repo('acme/web'), repo('acme/training-docs')];

describe('visibleRepos', () => {
  it('lists only recent repos without a query', () => {
    const searches = {letape: [repo('me/letape-training')]};
    assert.deepEqual(names(visibleRepos(recent, searches, '  ')), [
      'acme/web',
      'acme/training-docs',
    ]);
  });

  it('puts recent matches first and lists each repo once', () => {
    const searches = {
      training: [repo('me/letape-training'), repo('acme/training-docs')],
    };

    assert.deepEqual(names(visibleRepos(recent, searches, 'Training')), [
      'acme/training-docs',
      'me/letape-training',
    ]);
  });

  it('keeps found repos that match while the next search runs', () => {
    const searches = {letape: [repo('me/letape-training')]};
    assert.deepEqual(names(visibleRepos(recent, searches, 'letape-tr')), [
      'me/letape-training',
    ]);
  });

  it('shows GitHub matches that do not contain the query as typed', () => {
    const searches = {'letape training': [repo('me/letape-training')]};
    assert.deepEqual(names(visibleRepos(recent, searches, 'letape training')), [
      'me/letape-training',
    ]);
  });

  it('handles terms named like object properties', () => {
    assert.deepEqual(visibleRepos(recent, {}, 'constructor'), []);
  });
});
