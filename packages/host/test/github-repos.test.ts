import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach, describe, it} from 'node:test';

import {
  cloneGitHubRepo,
  createWorkspaceFolder,
  type ExecRunner,
  listGitHubRepos,
  parseGitHubReposJson,
  repoNameFromUrl,
  resolveChildDir,
  sanitizeFolderName,
  searchGitHubRepos,
} from '../src/git/github-repos';

const dirs: string[] = [];

function makeTmpDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'werk-gh-repos-'));
  dirs.push(dir);

  return dir;
}

afterEach(() => {
  for (const d of dirs.splice(0)) {
    rmSync(d, {recursive: true, force: true});
  }
});

describe('sanitizeFolderName', () => {
  it('turns names into clean single folder segments', () => {
    assert.equal(sanitizeFolderName('Q1 Launch'), 'Q1-Launch');
    assert.equal(
      sanitizeFolderName('  my / nested \\ folder  '),
      'my-nested-folder',
    );

    assert.equal(sanitizeFolderName('...'), '');
    assert.equal(sanitizeFolderName('..'), '');
    assert.equal(sanitizeFolderName('   '), '');
    assert.equal(sanitizeFolderName('n8n-cloud.v2'), 'n8n-cloud.v2');
  });
});

describe('repoNameFromUrl', () => {
  it('extracts repo names from HTTPS and SSH URLs', () => {
    assert.equal(repoNameFromUrl('https://github.com/n8n-io/n8n.git'), 'n8n');
    assert.equal(repoNameFromUrl('https://github.com/n8n-io/n8n/'), 'n8n');
    assert.equal(
      repoNameFromUrl('git@github.com:n8n-io/n8n-cloud.git'),
      'n8n-cloud',
    );

    assert.equal(
      repoNameFromUrl('ssh://git@github.com/org/my-repo.git'),
      'my-repo',
    );
  });
});

describe('parseGitHubReposJson', () => {
  it('parses valid repos and skips malformed entries', () => {
    const raw = JSON.stringify([
      {
        full_name: 'n8n-io/n8n',
        name: 'n8n',
        owner: {login: 'n8n-io'},
        clone_url: 'https://github.com/n8n-io/n8n.git',
        private: false,
        pushed_at: '2026-12-24T10:00:00Z',
      },
      {bad: true},
      {
        full_name: 'n8n-io/private-app',
        name: 'private-app',
        html_url: 'https://github.com/n8n-io/private-app',
        private: true,
        updated_at: '2026-12-23T08:00:00Z',
      },
    ]);

    const repos = parseGitHubReposJson(raw);
    assert.equal(repos.length, 2);
    assert.deepEqual(repos[0], {
      fullName: 'n8n-io/n8n',
      owner: 'n8n-io',
      name: 'n8n',
      url: 'https://github.com/n8n-io/n8n.git',
      isPrivate: false,
      updatedAt: '2026-12-24T10:00:00Z',
    });

    assert.equal(repos[1]?.owner, 'n8n-io');
    assert.equal(repos[1]?.url, 'https://github.com/n8n-io/private-app.git');
    assert.equal(repos[1]?.isPrivate, true);
  });
});

describe('listGitHubRepos', () => {
  it('returns connected repos and App data default paths', async () => {
    const dataDir = makeTmpDir();
    const exec: ExecRunner = async () => ({
      stdout: JSON.stringify([
        {
          full_name: 'n8n-io/werk',
          name: 'werk',
          owner: {login: 'n8n-io'},
          clone_url: 'https://github.com/n8n-io/werk.git',
          private: true,
          pushed_at: '2026-12-24T11:00:00Z',
        },
      ]),
      stderr: '',
    });

    const result = await listGitHubRepos(dataDir, exec);
    assert.equal(result.status, 'connected');
    assert.equal(result.repos.length, 1);
    assert.equal(result.repos[0]?.fullName, 'n8n-io/werk');
    assert.equal(result.defaultCloneDir, path.join(dataDir, 'repos'));
    assert.equal(result.defaultWorkspaceDir, path.join(dataDir, 'workspaces'));
  });

  it('classifies missing gh binary as missing', async () => {
    const dataDir = makeTmpDir();

    const exec: ExecRunner = async () => {
      const err = new Error('spawn gh ENOENT') as Error & {code: string};
      err.code = 'ENOENT';
      throw err;
    };

    const result = await listGitHubRepos(dataDir, exec);
    assert.equal(result.status, 'missing');
    assert.deepEqual(result.repos, []);
  });

  it('classifies unauthenticated gh as unauthenticated', async () => {
    const dataDir = makeTmpDir();

    const exec: ExecRunner = async () => {
      const err = new Error('exit 4') as Error & {code: number; stderr: string};
      err.code = 4;
      err.stderr =
        'You are not logged into any GitHub hosts. Run gh auth login.';

      throw err;
    };

    const result = await listGitHubRepos(dataDir, exec);
    assert.equal(result.status, 'unauthenticated');
    assert.deepEqual(result.repos, []);
  });
});

describe('searchGitHubRepos', () => {
  const raw = (fullName: string) => ({
    full_name: fullName,
    name: fullName.split('/')[1],
    clone_url: `https://github.com/${fullName}.git`,
    private: true,
    pushed_at: '2026-06-18T21:46:45Z',
  });

  const fakeGh = (
    search: () => unknown,
    opts?: {
      token?: () => string;
      orgs?: () => {login: string}[];
      shared?: () => unknown[];
    },
  ) => {
    const queries: string[] = [];
    let scopeCalls = 0;

    const exec: ExecRunner = async (_cmd, args) => {
      if (args[0] === 'auth' && args[1] === 'token') {
        return {stdout: `${opts?.token?.() ?? 'token-a'}\n`, stderr: ''};
      }

      let out: unknown;

      if (args.includes('search/repositories')) {
        queries.push(args.find(a => a.startsWith('q=')) ?? '');
        out = search();
      } else {
        scopeCalls++;
        out = args[1]?.startsWith('user/orgs')
          ? (opts?.orgs?.() ?? [{login: 'n8n-io'}])
          : (opts?.shared?.() ?? [
              raw('friend/letape-shared'),
              raw('friend/other'),
            ]);
      }

      return {stdout: JSON.stringify(out), stderr: ''};
    };

    return {exec, queries, scopeCalls: () => scopeCalls};
  };

  it('searches own and organization repos, and adds shared ones', async () => {
    const gh = fakeGh(() => ({items: [raw('me/letape-training')]}));
    const result = await searchGitHubRepos('Letape', gh.exec);

    assert.equal(result.status, 'connected');
    assert.deepEqual(
      result.repos.map(r => r.fullName),
      ['me/letape-training', 'friend/letape-shared'],
    );

    assert.deepEqual(gh.queries, [
      'q=letape in:name fork:true user:@me org:n8n-io',
    ]);
  });

  it('looks up whose repos to search once', async () => {
    const gh = fakeGh(() => ({items: []}));
    await searchGitHubRepos('one', gh.exec);
    await searchGitHubRepos('two', gh.exec);
    assert.equal(gh.queries.length, 2);
    assert.equal(gh.scopeCalls(), 2);
  });

  it('searches the owner in owner/name and enforces exact owner match on shared repos', async () => {
    const gh = fakeGh(() => ({items: []}), {
      shared: () => [raw('not-acme/tool'), raw('Acme/tool-kit')],
    });

    const result = await searchGitHubRepos('acme/tool', gh.exec);
    assert.equal(result.status, 'connected');
    assert.deepEqual(gh.queries, ['q=tool in:name fork:true user:acme']);
    assert.deepEqual(
      result.repos.map(r => r.fullName),
      ['Acme/tool-kit'],
    );
  });

  it('reloads search scope when the active GitHub account changes', async () => {
    let account: 'a' | 'b' = 'a';
    const gh = fakeGh(() => ({items: []}), {
      token: () => (account === 'a' ? 'token-account-a' : 'token-account-b'),
      orgs: () => (account === 'a' ? [{login: 'org-a'}] : [{login: 'org-b'}]),
      shared: () =>
        account === 'a'
          ? [raw('secret-a/private-tool')]
          : [raw('secret-b/other-tool')],
    });

    const first = await searchGitHubRepos('tool', gh.exec);
    assert.deepEqual(
      first.repos.map(r => r.fullName),
      ['secret-a/private-tool'],
    );

    account = 'b';
    const second = await searchGitHubRepos('tool', gh.exec);
    assert.deepEqual(
      second.repos.map(r => r.fullName),
      ['secret-b/other-tool'],
    );

    assert.equal(gh.scopeCalls(), 4);
    assert.deepEqual(gh.queries, [
      'q=tool in:name fork:true user:@me org:org-a',
      'q=tool in:name fork:true user:@me org:org-b',
    ]);
  });

  it('fetches scope without caching when gh auth token is unavailable', async () => {
    const gh = fakeGh(() => ({items: [raw('me/legacy-app')]}), {
      token: () => {
        throw Object.assign(new Error('unknown command "token"'), {
          code: 1,
          stderr: 'unknown command "token" for "gh auth"',
        });
      },
    });

    const first = await searchGitHubRepos('legacy', gh.exec);
    const second = await searchGitHubRepos('legacy', gh.exec);

    assert.equal(first.status, 'connected');
    assert.equal(second.status, 'connected');
    assert.deepEqual(
      first.repos.map(r => r.fullName),
      ['me/legacy-app'],
    );

    assert.equal(gh.scopeCalls(), 4);
  });

  it('does not let typed text add qualifiers or exclusions', async () => {
    const gh = fakeGh(() => ({items: []}));
    await searchGitHubRepos('-foo user:evil "x"', gh.exec);
    assert.deepEqual(gh.queries, [
      'q=foo user evil x in:name fork:true user:@me org:n8n-io',
    ]);
  });

  it('does not call GitHub without a name to search', async () => {
    const gh = fakeGh(() => ({items: []}));
    assert.deepEqual(await searchGitHubRepos('n8n-io/', gh.exec), {
      status: 'connected',
      repos: [],
    });

    assert.equal(gh.queries.length + gh.scopeCalls(), 0);
  });

  it('treats an unknown owner as no match and a rate limit as an error', async () => {
    const failing = (stderr: string) =>
      fakeGh(() => {
        throw Object.assign(new Error('exit 1'), {code: 1, stderr});
      }).exec;

    const unknown = await searchGitHubRepos(
      'nobody/app',
      failing('gh: Validation Failed (HTTP 422)'),
    );

    assert.equal(unknown.status, 'connected');

    const limited = await searchGitHubRepos(
      'app',
      failing('gh: API rate limit exceeded (HTTP 403)'),
    );

    assert.equal(limited.status, 'error');
    assert.match(limited.error ?? '', /rate limit/);
  });
});

describe('createWorkspaceFolder', () => {
  it('creates a folder in App data by default', () => {
    const dataDir = makeTmpDir();
    const created = createWorkspaceFolder(dataDir, {name: 'Q1 Launch'});
    assert.equal(created, path.join(dataDir, 'workspaces', 'Q1-Launch'));
    assert.equal(existsSync(created), true);
  });

  it('creates a folder in a custom parent directory', () => {
    const dataDir = makeTmpDir();
    const customParent = makeTmpDir();
    const created = createWorkspaceFolder(dataDir, {
      name: 'notes',
      parentDir: customParent,
    });

    assert.equal(created, path.join(customParent, 'notes'));
    assert.equal(existsSync(created), true);
  });

  it('rejects empty/invalid folder names', () => {
    const dataDir = makeTmpDir();
    assert.throws(
      () => createWorkspaceFolder(dataDir, {name: '...'}),
      /valid folder name/i,
    );
  });

  it('rejects when a file or directory already exists at the target path', () => {
    const dataDir = makeTmpDir();
    const parent = makeTmpDir();
    writeFileSync(path.join(parent, 'taken'), 'hello');
    assert.throws(
      () => createWorkspaceFolder(dataDir, {name: 'taken', parentDir: parent}),
      /already exists/i,
    );

    createWorkspaceFolder(dataDir, {name: 'notes', parentDir: parent});
    assert.throws(
      () => createWorkspaceFolder(dataDir, {name: 'notes', parentDir: parent}),
      /already exists/i,
    );
  });

  it('allows filesystem root as a parent directory', () => {
    assert.equal(resolveChildDir('/', 'repo'), '/repo');
  });
});

describe('cloneGitHubRepo', () => {
  it('clones into App data by default using -- separator', async () => {
    const dataDir = makeTmpDir();
    const calls: {cmd: string; args: readonly string[]}[] = [];

    const exec: ExecRunner = async (cmd, args) => {
      calls.push({cmd, args});

      return {stdout: '', stderr: ''};
    };

    const target = await cloneGitHubRepo(
      dataDir,
      {url: 'https://github.com/n8n-io/n8n.git'},
      exec,
    );

    assert.equal(target, path.join(dataDir, 'repos', 'n8n'));
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.cmd, 'git');
    assert.deepEqual(calls[0]?.args, [
      'clone',
      '--',
      'https://github.com/n8n-io/n8n.git',
      target,
    ]);
  });

  it('rejects invalid URLs and option-injection strings', async () => {
    const dataDir = makeTmpDir();
    const exec: ExecRunner = async () => ({stdout: '', stderr: ''});

    await assert.rejects(
      () => cloneGitHubRepo(dataDir, {url: '--upload-pack=evil'}, exec),
      /valid Git repository URL/i,
    );

    await assert.rejects(
      () => cloneGitHubRepo(dataDir, {url: 'file:///etc/passwd'}, exec),
      /valid Git repository URL/i,
    );
  });

  it('uses gh repo clone when githubRepo is supplied so configured protocol is respected', async () => {
    const dataDir = makeTmpDir();
    const calls: {cmd: string; args: readonly string[]}[] = [];

    const exec: ExecRunner = async (cmd, args) => {
      calls.push({cmd, args});

      return {stdout: '', stderr: ''};
    };

    const target = await cloneGitHubRepo(
      dataDir,
      {
        url: 'https://github.com/n8n-io/n8n-private.git',
        githubRepo: 'n8n-io/n8n-private',
      },
      exec,
    );

    assert.equal(target, path.join(dataDir, 'repos', 'n8n-private'));
    assert.equal(calls[0]?.cmd, 'gh');
    assert.deepEqual(calls[0]?.args, [
      'repo',
      'clone',
      'n8n-io/n8n-private',
      target,
    ]);
  });

  it('leaves an existing empty destination directory intact if clone fails', async () => {
    const dataDir = makeTmpDir();
    const customParent = makeTmpDir();
    const existing = createWorkspaceFolder(dataDir, {
      name: 'n8n',
      parentDir: customParent,
    });

    await assert.rejects(
      () =>
        cloneGitHubRepo(
          dataDir,
          {url: 'https://github.com/n8n-io/n8n.git', parentDir: customParent},
          async () => {
            throw new Error('git not found');
          },
        ),
      /git not found/i,
    );

    assert.equal(existsSync(existing), true);
  });

  it('refuses to overwrite a non-empty existing directory', async () => {
    const dataDir = makeTmpDir();
    const customParent = makeTmpDir();
    const existing = createWorkspaceFolder(dataDir, {
      name: 'n8n',
      parentDir: customParent,
    });

    writeFileSync(path.join(existing, 'README.md'), 'hi');

    await assert.rejects(
      () =>
        cloneGitHubRepo(
          dataDir,
          {url: 'https://github.com/n8n-io/n8n.git', parentDir: customParent},
          async () => ({stdout: '', stderr: ''}),
        ),
      /already exists/i,
    );
  });
});
