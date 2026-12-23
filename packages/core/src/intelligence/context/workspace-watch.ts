import path from 'node:path';

import type {WorkspaceView} from '../../execution/sandbox.ts';
import {type HarnessGitConfig, scanGitStatus} from './git-status.ts';
import type {NoteMoment, NoteSource} from './notes.ts';

const GIT_TIMEOUT_MS = 3_000;
/** Changed files tracked per folder; a tree with more is too busy to report file by file. */
const MAX_TRACKED = 500;
/** Files named in one note. */
const MAX_LISTED = 30;

/** A folder's git state: where HEAD is, and each changed file's status, size and modification time. */
interface FolderState {
  head?: string;
  files: Map<string, string>;
}

/** The workspace's git state by folder; folders outside git are left out. */
type WorkspaceState = Map<string, FolderState>;

/** The git state of each folder that's in a repository. Cheap enough to take at the end of every turn. */
async function workspaceState(
  sandbox: WorkspaceView,
  gitConfig: HarnessGitConfig,
): Promise<WorkspaceState> {
  const state: WorkspaceState = new Map();
  await Promise.all(
    sandbox.mounts.map(async m => {
      const folder = await folderState(sandbox, m.path, gitConfig);
      if (folder) state.set(m.name, folder);
    }),
  );

  return state;
}

/** How a note of changes starts: between turns, or while the agent was waiting for the model. */
const LEADS = {
  turn: 'Since your last turn, these changed outside this conversation (the user or another program did it, not you). Read files again before relying on what you saw of them earlier:',
  step: 'While you were working, these changed outside this conversation (the user or another program did it, not your tool calls). Read files again before relying on what you saw of them earlier:',
};

/**
 * What changed between two states, which the agent didn't do if none of its tools ran in between: a note, or
 * undefined when nothing did.
 */
function describeChanges(
  before: WorkspaceState,
  after: WorkspaceState,
  multi: boolean,
  moment: NoteMoment,
): string | undefined {
  const lines: string[] = [];
  let changed = 0;

  for (const [name, now] of after) {
    const was = before.get(name);
    if (!was) continue;
    const prefix = multi ? `${name}/` : '';
    const moved = was.head !== now.head;

    if (moved) {
      lines.push(
        `- ${prefix ? `${prefix}: ` : ''}HEAD moved from ${short(was.head)} to ${short(now.head)} (a commit, checkout, pull or reset)`,
      );
    }

    const paths = new Set([...was.files.keys(), ...now.files.keys()]);

    for (const p of [...paths].sort()) {
      const a = was.files.get(p);
      const b = now.files.get(p);
      if (a === b) continue;
      // After HEAD moved, files that are no longer changed were most likely committed; HEAD's line covers them.
      if (b === undefined && moved) continue;
      changed++;
      if (changed <= MAX_LISTED) lines.push(`- ${prefix}${p} (${describe(b)})`);
    }
  }

  if (changed > MAX_LISTED)
    lines.push(`- … and ${changed - MAX_LISTED} more files`);
  if (lines.length === 0) return undefined;

  return [LEADS[moment === 'turn' ? 'turn' : 'step'], ...lines].join('\n');
}

/** Least time between checks during a turn, so a busy tree isn't reported (or git run) on every step. */
const STEP_INTERVAL_MS = 30_000;

export interface WorkspaceWatch {
  source: NoteSource;
  /** When a turn ends: the next turn's start names what changed since. */
  snapshot(): Promise<void>;
  /**
   * Before a step's tools run: what changed since the last step's tools finished, which only the user or another
   * program can have done. Told with the step's results.
   */
  beforeTools(): Promise<void>;
  /** After a step's tools ran: where the next step's check starts, when one is due. */
  afterTools(): Promise<void>;
}

/**
 * What changed in the workspace that the agent didn't do. It's only ever compared across a stretch where none of
 * the agent's tools ran: between turns, and during a turn between one step's tools and the next's (at most every
 * `intervalMs`).
 */
export function workspaceWatch(
  sandbox: WorkspaceView,
  {
    intervalMs = STEP_INTERVAL_MS,
    gitConfig = [],
  }: {intervalMs?: number; gitConfig?: HarnessGitConfig} = {},
): WorkspaceWatch {
  const multi = sandbox.mounts.length > 1;
  const take = () => workspaceState(sandbox, gitConfig).catch(() => undefined);
  /** As the last turn ended. */
  let turnBase: WorkspaceState | undefined;
  /** As the last step's tools finished; cleared once the next tools run without a new one. */
  let stepBase: WorkspaceState | undefined;
  let lastStepCheck = 0;
  let pending: string | undefined;

  return {
    async snapshot() {
      turnBase = await take();
      stepBase = undefined;
      pending = undefined;
    },
    async beforeTools() {
      const base = stepBase;
      stepBase = undefined;
      if (!base) return;
      const now = await take();
      const text = now && describeChanges(base, now, multi, 'step');
      if (text) pending = pending ? `${pending}\n${text}` : text;
    },
    async afterTools() {
      if (Date.now() - lastStepCheck < intervalMs) return;
      lastStepCheck = Date.now();
      stepBase = await take();
    },
    source: {
      id: 'workspace',
      at: ['turn', 'step'],
      async check({moment}) {
        if (moment === 'step') {
          const text = pending;
          pending = undefined;

          return text ? {key: String(Date.now()), text} : undefined;
        }

        const base = turnBase;
        turnBase = undefined;
        const now = await workspaceState(sandbox, gitConfig);
        // The agent hasn't done anything yet this turn: where the first step's check starts.
        stepBase = now;
        lastStepCheck = Date.now();
        const text = base && describeChanges(base, now, multi, 'turn');

        return text ? {key: String(Date.now()), text} : undefined;
      },
    },
  };
}

/** Deduplicates simultaneous git status + rev-parse scans on the same directory across concurrent threads. */
const inFlightFolderScans = new Map<string, Promise<FolderState | undefined>>();

function folderState(
  sandbox: WorkspaceView,
  dir: string,
  gitConfig: HarnessGitConfig,
): Promise<FolderState | undefined> {
  // A scan with other git config (a PR review's hardened one) isn't the same scan.
  const key = [dir, ...gitConfig].join('\0');
  const existing = inFlightFolderScans.get(key);
  if (existing) return existing;

  const scanPromise = computeFolderState(sandbox, dir, gitConfig).finally(
    () => {
      if (inFlightFolderScans.get(key) === scanPromise) {
        inFlightFolderScans.delete(key);
      }
    },
  );

  inFlightFolderScans.set(key, scanPromise);

  return scanPromise;
}

async function computeFolderState(
  sandbox: WorkspaceView,
  dir: string,
  gitConfig: HarnessGitConfig,
): Promise<FolderState | undefined> {
  // Resolve HEAD while status walks the tree. An empty repository has no HEAD yet.
  const [scan, head] = await Promise.all([
    scanGitStatus(sandbox, dir, gitConfig),
    sandbox
      .run('git', [...gitConfig, '--no-optional-locks', 'rev-parse', 'HEAD'], {
        cwd: dir,
        timeoutMs: GIT_TIMEOUT_MS,
      })
      .then(
        r => (r.exitCode === 0 ? r.stdout.trim() : undefined),
        () => undefined,
      ),
  ]);

  if (!scan) return undefined;
  const entries = scan.entries.slice(0, MAX_TRACKED);
  const files = new Map<string, string>();

  await Promise.all(
    entries.map(async ({code, file}) => {
      const abs = path.join(scan.toplevel, file);
      const rel = path.relative(dir, abs).split(path.sep).join('/');
      const s = await sandbox.stat(abs);
      const sig = s ? `${code}:${s.size}:${s.mtimeMs}` : `${code}:gone`;
      files.set(rel, sig);
    }),
  );

  return {head, files};
}

/** How a file stands now, from its signature; undefined when it's no longer changed. */
function describe(sig: string | undefined): string {
  if (sig === undefined)
    return 'no longer changed: committed, reverted or stashed';
  const code = sig.slice(0, 2);
  if (sig.endsWith(':gone') || code.includes('D')) return 'deleted';
  if (code === '??' || code.includes('A')) return 'new';

  return 'modified';
}

const short = (sha: string | undefined) => (sha ? sha.slice(0, 7) : 'nothing');
