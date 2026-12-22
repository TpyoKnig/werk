import assert from 'node:assert/strict';
import {test} from 'node:test';

import {github, legacyRepository, repository} from './release-github.mjs';
import {
  assertAvailable,
  history,
  nextVersion,
  resolveVersion,
} from './release-version.mjs';

test('resolves patch, minor, major and explicit versions numerically', () => {
  assert.equal(resolveVersion('0.1.82'), '0.1.83');
  assert.equal(resolveVersion('1.2.9', 'patch'), '1.2.10');
  assert.equal(resolveVersion('1.2.9', 'minor'), '1.3.0');
  assert.equal(resolveVersion('1.2.9', 'major'), '2.0.0');
  assert.equal(resolveVersion('1.2.9', '1.10.0'), '1.10.0');
  assert.equal(resolveVersion('1.2.9', '1.2.9'), '1.2.9');
});

test('rejects malformed inputs, unsafe increments and downgrades', () => {
  for (const value of [
    '',
    '1.2',
    '01.2.3',
    '1.2.3-beta',
    '1.2.3\n',
    'v1.2.3',
    'a.b.c',
  ]) {
    assert.throws(() => resolveVersion(value), /x\.y\.z/);
    assert.throws(() => resolveVersion('0.1.0', value), /x\.y\.z/);
  }

  assert.throws(() => resolveVersion(undefined), /x\.y\.z/);
  assert.throws(() => resolveVersion('1.0.9007199254740991'), /out of range/);
  assert.throws(() => resolveVersion('1.10.0', '1.9.99'), /older/);
});

function releases(versions, tags = []) {
  return {
    get: async () => ({permissions: {push: true}}),
    all: async path =>
      path === '/tags'
        ? tags.map(name => ({name}))
        : versions.map(tag =>
            typeof tag === 'string' ? {tag_name: tag} : tag,
          ),
  };
}

test('local version checks require push access before listing drafts', async () => {
  for (const permissions of [undefined, {push: false}, {push: 'true'}]) {
    const api = {
      get: async () => ({permissions}),
      all: () => assert.fail('Cannot trust a partial catalog'),
    };

    await assert.rejects(history(api, undefined, undefined, {}), /Push access/);
  }
});

test('GitHub Actions jobs skip the repo.permissions.push check', async () => {
  const actionsEnv = {GITHUB_ACTIONS: 'true'};

  for (const repoResponse of [{}, {permissions: {push: false}}]) {
    const actionsApi = {
      get: async () => repoResponse,
      all: async path =>
        path === '/tags' ? [] : [{tag_name: 'v0.1.97', draft: false}],
    };

    const state = await history(actionsApi, undefined, undefined, actionsEnv);
    assert.equal(state.previous.tag, 'v0.1.97');
  }
});

test('bootstrap uses the highest shipped stable version across the rename', async () => {
  const state = await history(
    releases([], ['v0.1.1']),
    releases(['v0.1.93', 'v0.1.9', 'v0.1.94-beta']),
  );

  assert.deepEqual(state.previous, {
    repository: legacyRepository,
    tag: 'v0.1.93',
  });

  assert.equal(nextVersion('0.1.92', 'patch', state), '0.1.94');
  assert.equal(nextVersion('0.1.92', 'minor', state), '0.2.0');
  assert.equal(nextVersion('0.1.99', 'patch', state), '0.1.100');
  assert.throws(() => nextVersion('0.1.92', '0.1.93', state), /greater/);
  assert.throws(() => nextVersion('0.1.92', '0.1.91', state), /older/);
});

test('drafts and tags in either repository reserve versions, including later ones', async () => {
  for (const state of [
    await history(
      releases([{tag_name: 'v1.0.0', draft: true}]),
      releases(['v0.9.0']),
    ),
    await history(releases([]), releases(['v0.9.0'], ['v1.1.0'])),
    await history(releases(['v0.9.0', {tag_name: 'v1.0.0', draft: true}])),
    await history(releases(['v0.9.0'], ['v1.0.0'])),
  ]) {
    assert.throws(() => assertAvailable('1.0.0', state), /already exists/);
  }
});

test('all releases after bootstrap work without the legacy repository', async () => {
  const offline = {
    get: async () => ({permissions: {push: true}}),
    all: async () => {
      throw new Error('API failed');
    },
  };

  const state = await history(releases(['v0.1.100', 'v0.1.99']), offline);
  assert.deepEqual(state.previous, {repository, tag: 'v0.1.100'});
  assert.equal(nextVersion('0.1.100', 'patch', state), '0.1.101');
  await assert.rejects(history(releases([]), offline), /API failed/);
  await assert.rejects(history(offline, releases([])), /API failed/);
  await assert.rejects(
    history(releases([]), releases([])),
    /previous published/,
  );
});

test('GitHub pagination includes later pages and fails closed on API errors', async () => {
  const pages = [];
  const api = github(repository, 'test', async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer test');
    pages.push(url);
    if (url.includes('page=2')) return Response.json([{id: 101}]);

    return Response.json(Array(100).fill({}));
  });

  assert.deepEqual((await api.all('/releases')).at(-1), {id: 101});
  assert.equal(pages.length, 2);
  const denied = github(
    repository,
    undefined,
    async () => new Response('', {status: 403}),
  );

  await assert.rejects(denied.all('/releases'), /403/);
});
