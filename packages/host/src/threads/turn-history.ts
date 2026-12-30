import {existsSync, mkdirSync, readFileSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {gunzipSync, gzipSync} from 'node:zlib';

import type {GitHost} from '../git/git-host';
import {dropTurnSnapshots} from '../git/snapshot';
import {writeFileAtomic} from '../stores/durable-file';
import {readJsonFile} from '../stores/json-file';
import {type NotCarried, turnDiff} from './turns';

/**
 * Each turn's changes to a thread's files, kept beside its transcript so the thread can rebuild its files on another
 * checkout or device without anything having been pushed. Stored as `threads/<id>.turns/`: an index plus one patch per
 * repository per turn.
 */

/** A repository a thread works in, as the history knows it. */
interface HistoryRepo {
  /** Stable across machines: the repository's canonical remote, else its folder's name. */
  key: string;
  /** Its canonical remote, e.g. `github.com/acme/api`, or null when it has none. */
  remote: string | null;
  /** The commit the first recorded turn started from; every patch applies on top of it, in order. */
  base: string;
  /** The branch it was on then, if any, to find the base on another machine. */
  branch: string | null;
}

export interface TurnRepoEntry {
  /** The snapshot commit at the end of the turn, in this host's copy of the repository. */
  commit: string;
  /** The files' tree then, to check a rebuild against. */
  tree: string;
  /** The patch file in the history folder, or null when the turn changed nothing here. */
  patch: string | null;
  bytes: number;
  files: number;
  notCarried: NotCarried[];
}

export interface TurnEntry {
  turn: number;
  at: number;
  repos: Record<string, TurnRepoEntry>;
  /** This entry's patches also hold every turn before it that was squashed away to keep the history small. */
  squashed?: boolean;
}

export interface TurnIndex {
  version: 1;
  repos: HistoryRepo[];
  turns: TurnEntry[];
}

/** A repository as the snapshotter sees it this turn. */
export interface LiveRepo {
  key: string;
  remote: string | null;
  /** A folder inside the repository. */
  dir: string;
  host: GitHost;
}

const EMPTY: TurnIndex = {version: 1, repos: [], turns: []};

export class TurnHistory {
  constructor(
    /** `threads/<id>.turns`. */
    private readonly dir: string,
    private readonly threadId: string,
  ) {}

  read(): TurnIndex {
    const parsed = readJsonFile<TurnIndex | null>(
      join(this.dir, 'index.json'),
      null,
    );

    if (!parsed) return {...EMPTY, repos: [], turns: []};

    return parsed.version === 1 ? parsed : {...EMPTY};
  }

  patch(name: string): string {
    const primary = join(this.dir, name);
    const alt = name.endsWith('.gz')
      ? join(this.dir, name.slice(0, -3))
      : join(this.dir, `${name}.gz`);

    const raw = existsSync(primary) ? readFileSync(primary) : readFileSync(alt);

    return raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b
      ? gunzipSync(raw).toString('utf8')
      : raw.toString('utf8');
  }

  /** The patches to apply on each repository's base, in order, to get to the last recorded turn. */
  patches(index = this.read()): Map<string, string[]> {
    const out = new Map<string, string[]>();

    for (const repo of index.repos) {
      out.set(
        repo.key,
        index.turns.flatMap(t => {
          const name = t.repos[repo.key]?.patch;

          return name ? [this.patch(name)] : [];
        }),
      );
    }

    return out;
  }

  totalBytes(index = this.read()): number {
    return index.turns.reduce(
      (n, t) => n + Object.values(t.repos).reduce((m, r) => m + r.bytes, 0),
      0,
    );
  }

  /**
   * Records a finished turn: for each repository, the diff from the previous turn's snapshot (or the base, on the first
   * turn) to this one's. Then squashes the oldest turns together while the history is over `maxBytes`.
   */
  async record(
    turn: number,
    snapshots: {
      repo: LiveRepo;
      root: string;
      commit: string;
      tree: string;
      base: string;
      branch: string | null;
    }[],
    maxBytes: number,
  ): Promise<TurnEntry | null> {
    const index = this.read();
    const entry: TurnEntry = {turn, at: Date.now(), repos: {}};
    mkdirSync(this.dir, {recursive: true});

    for (const s of snapshots) {
      let known = index.repos.find(r => r.key === s.repo.key);

      if (!known) {
        known = {
          key: s.repo.key,
          remote: s.repo.remote,
          base: s.base,
          branch: s.branch,
        };

        index.repos.push(known);
      }

      const previous = [...index.turns].reverse().find(t => t.repos[s.repo.key])
        ?.repos[s.repo.key]?.commit;

      const diff = await turnDiff({
        root: s.root,
        from: previous ?? known.base,
        to: s.commit,
        host: s.repo.host,
      });

      entry.repos[s.repo.key] = this.store(turn, s.repo.key, diff, s);
    }

    if (Object.keys(entry.repos).length === 0) return null;
    index.turns.push(entry);
    const dropped = await this.squash(index, snapshots, maxBytes);
    this.write(index);

    // Once the index no longer names them, and waited for, so a quit doesn't leave them in the repository.
    for (const s of snapshots)
      await dropTurnSnapshots(s.root, this.threadId, dropped, s.repo.host);

    return entry;
  }

  /** Deletes the history, e.g. with its thread. */
  remove(): void {
    rmSync(this.dir, {recursive: true, force: true});
  }

  private store(
    turn: number,
    key: string,
    diff: Awaited<ReturnType<typeof turnDiff>>,
    s: {commit: string; tree: string},
  ): TurnRepoEntry {
    const name = diff.patch ? `${turn}-${fileKey(key)}.patch.gz` : null;
    const gz = name ? gzipSync(Buffer.from(diff.patch, 'utf8')) : null;

    if (name && gz) {
      writeFileAtomic(join(this.dir, name), gz);
      rmSync(join(this.dir, name.slice(0, -3)), {force: true});
    }

    return {
      commit: s.commit,
      tree: s.tree,
      patch: name,
      bytes: gz?.byteLength ?? 0,
      files: diff.files.length,
      notCarried: diff.notCarried,
    };
  }

  /**
   * Drops the oldest turns until the history fits in `maxBytes`, folding them into the oldest turn kept: its patch is
   * remade as the diff from the base to its snapshot. The newest turn is always kept. Squashing needs the repositories,
   * so a repository not at hand this turn keeps its turns. Gives the turns that are gone, whose snapshots can go too.
   */
  private async squash(
    index: TurnIndex,
    live: {repo: LiveRepo; root: string}[],
    maxBytes: number,
  ): Promise<number[]> {
    if (this.totalBytes(index) <= maxBytes || index.turns.length < 2) return [];
    const dropped: TurnEntry[] = [];

    while (index.turns.length > 1 && this.totalBytes(index) > maxBytes) {
      const first = index.turns.shift()!;
      dropped.push(first);
      const next = index.turns[0]!;

      for (const repo of index.repos) {
        const here = live.find(l => l.repo.key === repo.key);
        const kept = next.repos[repo.key];
        const old = first.repos[repo.key];
        if (!old) continue;

        if (!here || !kept) {
          // Nothing to fold into, or no repository to remake the patch with: carry the old turn's entry forward.
          if (!kept) next.repos[repo.key] = old;
          else {
            index.turns.unshift(first);
            dropped.pop();

            return this.cleanup(index, dropped);
          }

          continue;
        }

        const diff = await turnDiff({
          root: here.root,
          from: repo.base,
          to: kept.commit,
          host: here.repo.host,
        });

        if (kept.patch) rmSync(join(this.dir, kept.patch), {force: true});
        next.repos[repo.key] = this.store(next.turn, repo.key, diff, kept);
      }

      next.squashed = true;
    }

    return this.cleanup(index, dropped);
  }

  /** Deletes the patches only the dropped turns used, and gives those turns. */
  private cleanup(index: TurnIndex, dropped: TurnEntry[]): number[] {
    const stillUsed = new Set(
      index.turns.flatMap(t => Object.values(t.repos).map(r => r.patch)),
    );

    for (const t of dropped)
      for (const r of Object.values(t.repos))
        if (r.patch && !stillUsed.has(r.patch))
          rmSync(join(this.dir, r.patch), {force: true});

    return dropped.map(t => t.turn);
  }

  private write(index: TurnIndex): void {
    writeFileAtomic(join(this.dir, 'index.json'), JSON.stringify(index));
  }

  exists(): boolean {
    return existsSync(join(this.dir, 'index.json'));
  }
}

const fileKey = (key: string) => key.replace(/[^\w.-]+/g, '_').slice(0, 80);
