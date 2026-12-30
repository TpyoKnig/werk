import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, readdirSync, statSync} from 'node:fs';
import path from 'node:path';
import {promisify} from 'node:util';

import type {
  GitHubRepoSearchResult,
  GitHubReposResult,
  GitHubRepoSummary,
} from '@n8n-werk/protocol/host-api/types';

const runFile = promisify(execFile);

const GH_LIST_TIMEOUT_MS = 10_000;
const SAFE_GIT_URL_RE = /^(https?:\/\/|ssh:\/\/|git@)[^\s]+$/;

export function defaultCloneDir(dataDir: string): string {
  return path.join(dataDir, 'repos');
}

export function defaultWorkspaceDir(dataDir: string): string {
  return path.join(dataDir, 'workspaces');
}

/**
 * Turns a user-provided folder or repository name into a safe single directory segment.
 * Returns an empty string when nothing usable remains.
 */
export function sanitizeFolderName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[\\/]+/g, '-')
    .replace(/[^a-zA-Z0-9._ -]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '');

  if (!cleaned || cleaned === '.' || cleaned === '..') return '';

  return cleaned;
}

/** Derives a safe local directory name from a git repository URL. */
export function repoNameFromUrl(rawUrl: string): string {
  const trimmed = rawUrl
    .trim()
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');

  const segment = trimmed.split(/[/:]/).filter(Boolean).at(-1) ?? '';

  return sanitizeFolderName(segment);
}

export function resolveChildDir(baseDir: string, folderName: string): string {
  const base = path.resolve(baseDir);
  const target = path.resolve(base, folderName);

  if (target === base || path.dirname(target) !== base) {
    throw new Error('Folder name must stay inside the selected directory.');
  }

  return target;
}

interface RawGhRepo {
  full_name?: unknown;
  name?: unknown;
  owner?: {login?: unknown};
  clone_url?: unknown;
  html_url?: unknown;
  private?: unknown;
  pushed_at?: unknown;
  updated_at?: unknown;
}

/** Parses the JSON output of `gh api user/repos?...` or `gh api search/repositories` into typed repository summaries. */
export function parseGitHubReposJson(raw: string): GitHubRepoSummary[] {
  const json = JSON.parse(raw) as {items?: unknown} | null;
  const parsed: unknown = Array.isArray(json) ? json : json?.items;
  if (!Array.isArray(parsed)) return [];

  const out: GitHubRepoSummary[] = [];

  for (const item of parsed as RawGhRepo[]) {
    if (!item || typeof item !== 'object') continue;
    const fullName = typeof item.full_name === 'string' ? item.full_name : '';
    const name = typeof item.name === 'string' ? item.name : '';
    const owner =
      typeof item.owner?.login === 'string'
        ? item.owner.login
        : (fullName.split('/')[0] ?? '');

    let url = '';
    if (typeof item.clone_url === 'string') url = item.clone_url;
    else if (typeof item.html_url === 'string') url = `${item.html_url}.git`;

    if (!fullName || !name || !url) continue;

    let updatedAt = '';
    if (typeof item.pushed_at === 'string') updatedAt = item.pushed_at;
    else if (typeof item.updated_at === 'string') updatedAt = item.updated_at;

    out.push({
      fullName,
      owner,
      name,
      url,
      isPrivate: Boolean(item.private),
      updatedAt,
    });
  }

  return out;
}

export type ExecRunner = (
  cmd: string,
  args: readonly string[],
  opts: {env?: NodeJS.ProcessEnv; timeout?: number; maxBuffer?: number},
) => Promise<{stdout: string; stderr: string}>;

const defaultExec: ExecRunner = (cmd, args, opts) =>
  runFile(cmd, [...args], {
    encoding: 'utf8',
    ...opts,
  });

const ghApi = async (exec: ExecRunner, args: readonly string[]) => {
  const {stdout} = await exec('gh', ['api', ...args], {
    timeout: GH_LIST_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
    env: {...process.env, GH_PROMPT_DISABLED: '1'},
  });

  return stdout;
};

function ghFailure(err: unknown): {
  status: 'missing' | 'unauthenticated' | 'error';
  error?: string;
} {
  const e = err as {code?: unknown; stderr?: unknown; message?: unknown};
  const stderr = typeof e.stderr === 'string' ? e.stderr : '';
  const message = typeof e.message === 'string' ? e.message : '';
  const combined = `${stderr} ${message}`.toLowerCase();

  if (e.code === 'ENOENT') return {status: 'missing'};

  if (
    e.code === 4 ||
    combined.includes('not logged into') ||
    combined.includes('gh auth login') ||
    combined.includes('authentication') ||
    combined.includes('http 401') ||
    combined.includes('no oauth token')
  ) {
    return {status: 'unauthenticated'};
  }

  return {
    status: 'error',
    error: (stderr || message || 'Could not reach GitHub.')
      .trim()
      .slice(0, 240),
  };
}

/**
 * Lists recent GitHub repositories accessible to the authenticated `gh` user (personal + orgs),
 * along with the host's default App data paths for cloned repos and new blank folders.
 */
export async function listGitHubRepos(
  dataDir: string,
  exec: ExecRunner = defaultExec,
): Promise<GitHubReposResult> {
  const baseResult = {
    defaultCloneDir: defaultCloneDir(dataDir),
    defaultWorkspaceDir: defaultWorkspaceDir(dataDir),
  };

  try {
    const stdout = await ghApi(exec, [
      'user/repos?sort=pushed&per_page=40&affiliation=owner,collaborator,organization_member',
    ]);

    return {
      ...baseResult,
      status: 'connected',
      repos: parseGitHubReposJson(stdout),
    };
  } catch (err) {
    return {...baseResult, ...ghFailure(err), repos: []};
  }
}

interface SearchScope {
  orgs: string[];
  /** Repos other people shared with the user. A search by owner can't reach them. */
  shared: GitHubRepoSummary[];
}

const SCOPE_TTL_MS = 5 * 60_000;

const scopes = new WeakMap<
  ExecRunner,
  {key: string; at: number; scope: Promise<SearchScope>}
>();

/** Local identity for the active `gh` host and account, or null when unavailable (e.g. older `gh` CLI). */
async function ghAuthKey(exec: ExecRunner): Promise<string | null> {
  try {
    const {stdout} = await exec('gh', ['auth', 'token'], {
      timeout: GH_LIST_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
      env: {...process.env, GH_PROMPT_DISABLED: '1'},
    });

    const token = stdout.trim();
    if (!token) return null;

    const host = (process.env.GH_HOST ?? '').trim().toLowerCase();
    const hash = createHash('sha256').update(token).digest('hex');

    return `${host}\0${hash}`;
  } catch {
    return null;
  }
}

function fetchSearchScope(exec: ExecRunner): Promise<SearchScope> {
  return Promise.all([
    ghApi(exec, ['user/orgs?per_page=100']),
    ghApi(exec, [
      'user/repos?sort=pushed&per_page=100&affiliation=collaborator',
    ]),
  ]).then(([orgs, shared]) => ({
    orgs: (JSON.parse(orgs) as {login: string}[]).map(o => o.login),
    shared: parseGitHubReposJson(shared),
  }));
}

/** Whose repos a search covers, kept for a few minutes per authenticated account so typing costs one API request. */
async function searchScope(exec: ExecRunner): Promise<SearchScope> {
  const key = await ghAuthKey(exec);
  if (!key) return fetchSearchScope(exec);

  const cached = scopes.get(exec);

  if (cached && cached.key === key && Date.now() - cached.at < SCOPE_TTL_MS) {
    return cached.scope;
  }

  const scope = fetchSearchScope(exec);
  const entry = {key, at: Date.now(), scope};
  scopes.set(exec, entry);

  scope.catch(() => {
    if (scopes.get(exec) === entry) scopes.delete(exec);
  });

  return scope;
}

/** Loads what the first search needs ahead of time. A failure is left for the search itself to report. */
export function warmGitHubSearch(exec: ExecRunner = defaultExec): void {
  searchScope(exec).catch(() => {});
}

/** Keeps only words a repo name can hold, so typed text can't add search qualifiers or exclusions. */
const searchWords = (text: string) =>
  text
    .toLowerCase()
    .split(/[^\w.-]+/)
    .map(word => word.replace(/^[-.]+/, ''))
    .filter(Boolean)
    .join(' ');

/**
 * Searches GitHub by name across the user's own repos, their organizations' and those shared with them.
 * `owner/name` searches that owner instead.
 */
export async function searchGitHubRepos(
  query: string,
  exec: ExecRunner = defaultExec,
): Promise<GitHubRepoSearchResult> {
  const text = query.trim();
  const slash = text.indexOf('/');
  const owner = slash === -1 ? '' : searchWords(text.slice(0, slash));
  const words = searchWords(text.slice(slash + 1));

  if (!words || (slash !== -1 && !/^[\w-]+$/.test(owner))) {
    return {status: 'connected', repos: []};
  }

  try {
    const {orgs, shared} = await searchScope(exec);

    const owners = owner
      ? [`user:${owner}`]
      : ['user:@me', ...orgs.map(org => `org:${org}`)];

    const stdout = await ghApi(exec, [
      '-X',
      'GET',
      'search/repositories',
      '-f',
      `q=${words} in:name fork:true ${owners.join(' ')}`,
      '-f',
      'per_page=30',
    ]);

    const found = parseGitHubReposJson(stdout);
    const names = new Set(found.map(r => r.fullName.toLowerCase()));
    const terms = words.split(' ');
    const matchesShared = (repo: GitHubRepoSummary) =>
      owner
        ? repo.owner.toLowerCase() === owner &&
          terms.every(term => repo.name.toLowerCase().includes(term))
        : repo.fullName.toLowerCase().includes(words);

    return {
      status: 'connected',
      repos: [
        ...found,
        ...shared.filter(
          r => !names.has(r.fullName.toLowerCase()) && matchesShared(r),
        ),
      ],
    };
  } catch (err) {
    // GitHub answers 422 when the owner doesn't exist, as while one is still being typed.
    const stderr = (err as {stderr?: unknown}).stderr;

    if (owner && typeof stderr === 'string' && stderr.includes('HTTP 422')) {
      return {status: 'connected', repos: []};
    }

    return {...ghFailure(err), repos: []};
  }
}

/**
 * Creates a new empty workspace folder inside App data (or a chosen parent directory)
 * and returns its absolute path.
 */
export function createWorkspaceFolder(
  dataDir: string,
  input: {name: string; parentDir?: string | null},
): string {
  const safeName = sanitizeFolderName(input.name);
  if (!safeName) throw new Error('Enter a valid folder name.');

  const base = input.parentDir?.trim()
    ? path.resolve(input.parentDir.trim())
    : defaultWorkspaceDir(dataDir);

  const target = resolveChildDir(base, safeName);

  mkdirSync(base, {recursive: true});

  try {
    mkdirSync(target);
  } catch (err) {
    if ((err as {code?: unknown}).code === 'EEXIST') {
      throw new Error(
        `A folder or file named "${safeName}" already exists in ${base}. Open it directly or choose a different name.`,
      );
    }

    throw err;
  }

  return target;
}

/**
 * Clones a Git repository into App data (or a chosen parent directory) and returns its absolute path.
 */
export async function cloneGitHubRepo(
  dataDir: string,
  input: {url: string; githubRepo?: string | null; parentDir?: string | null},
  exec: ExecRunner = defaultExec,
): Promise<string> {
  const url = input.url.trim();
  const githubRepo = input.githubRepo?.trim() || null;

  if (githubRepo && !/^[\w.-]+\/[\w.-]+$/.test(githubRepo)) {
    throw new Error('Invalid GitHub repository name.');
  }

  if (!githubRepo && (!SAFE_GIT_URL_RE.test(url) || url.startsWith('-'))) {
    throw new Error('Enter a valid Git repository URL (HTTPS or SSH).');
  }

  const repoName = githubRepo
    ? sanitizeFolderName(githubRepo.split('/')[1] ?? '')
    : repoNameFromUrl(url);

  if (!repoName) {
    throw new Error(
      'Could not determine a folder name from that repository URL.',
    );
  }

  const base = input.parentDir?.trim()
    ? path.resolve(input.parentDir.trim())
    : defaultCloneDir(dataDir);

  const target = resolveChildDir(base, repoName);

  if (existsSync(target)) {
    const isDir = statSync(target).isDirectory();

    if (!isDir || readdirSync(target).length > 0) {
      throw new Error(
        `A folder named "${repoName}" already exists in ${base}. Open it directly or choose a different location.`,
      );
    }
  }

  mkdirSync(base, {recursive: true});

  try {
    if (githubRepo) {
      await exec('gh', ['repo', 'clone', githubRepo, target], {
        maxBuffer: 10 * 1024 * 1024,
        env: {
          ...process.env,
          GH_PROMPT_DISABLED: '1',
          GIT_TERMINAL_PROMPT: '0',
        },
      });
    } else {
      await exec('git', ['clone', '--', url, target], {
        maxBuffer: 10 * 1024 * 1024,
        env: {...process.env, GIT_TERMINAL_PROMPT: '0'},
      });
    }
  } catch (err) {
    const e = err as {stderr?: unknown; message?: unknown};
    const stderr = typeof e.stderr === 'string' ? e.stderr.trim() : '';
    const detail = stderr
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean)
      .at(-1);

    throw new Error(
      detail ||
        (typeof e.message === 'string' ? e.message : 'Git clone failed.'),
    );
  }

  return target;
}
