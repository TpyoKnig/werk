import {
  dream,
  type LearnedSkills,
  type MemoryModel,
  skillPass,
} from '@n8n-werk/core';
import {
  type MemoryEntry,
  type MemoryScope,
  type MemoryStore,
  memoryScopeKey,
} from '@n8n-werk/protocol';
import type {StepUsage} from '@n8n-werk/protocol';

import {documentStorage} from '../data/file-documents';
import {JsonDoc} from '../data/json-doc';
import type {DocumentStorage} from '../data/storage';
import type {HostEnv} from '../env';

/** What a day's dreaming used, as kept before the usage ledger recorded each call; read only to import it there. */
export interface LegacyDreamUsage {
  day: string;
  usage: StepUsage;
  calls: number;
  model?: string;
}

/** How often memory is tidied, and how often the host checks whether it's time. */
const EVERY_MS = 24 * 60 * 60_000;
const CHECK_MS = 60 * 60_000;
/** A run that hasn't finished by then is taken to have died, and another copy may start one. */
const LEASE_MS = 30 * 60_000;
/** Entries checked against their source per scope when the user asks for a tidy-up; a nightly run checks fewer. */
const TIDY_CHECKS = 20;

/**
 * Whether the copy of the app that took a lease is still running. A copy that quit or crashed mid-run would otherwise
 * hold dreaming, and the user's own "clean up", for up to `LEASE_MS`.
 */
export function ownerAlive(owner: string): boolean {
  const pid = Number(owner.split('-')[0]);
  if (!Number.isInteger(pid) || pid <= 0) return true;

  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    // EPERM: it runs, as another user. Only "no such process" frees the lease.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

interface DreamState {
  lastRun?: number;
  /** Which copy of the app is dreaming, and until when its claim holds. */
  lease?: {owner: string; until: number};
  /** What each day's runs used, from before the usage ledger; kept until it's imported there. */
  usage?: LegacyDreamUsage[];
}

export interface DreamerDeps {
  env: Pick<HostEnv, 'dataDir'>;
  /** Where dreaming keeps its state; files in the data folder when absent. */
  storage?: DocumentStorage;
  memory: MemoryStore;
  /** Every scope a run without a list goes over: the user's, each project's and each outside system's. */
  scopes(): MemoryScope[] | Promise<MemoryScope[]>;
  /** The model to dream on, or undefined when none can be called yet. */
  model(): MemoryModel | undefined;
  /**
   * A thread's transcript, for checking the entries of `scope` against where they came from; undefined when it's
   * gone, or when that scope may not read it (a named project's memory only reads its own threads).
   */
  transcript?(
    threadId: string,
    scope: MemoryScope,
  ): Promise<string | undefined>;
  /** A file's current text, for checking code facts; undefined when it can't be found. */
  readSource?(scope: MemoryScope, from: string): Promise<string | undefined>;
  /** Threads worked in since the last run in a scope's projects, newest first. */
  recentThreads?(scope: MemoryScope, since: number): Promise<string[]>;
  /** In how many conversations each entry was seen, by id (memory watch's evidence). */
  seen?(): Record<string, number>;
  /** The code each entry names that the scope's folders no longer have, by entry id. */
  gone?(
    scope: MemoryScope,
    entries: readonly MemoryEntry[],
  ): Promise<Record<string, string[]>>;
  /**
   * The learned skills kept for a scope, with the other skills its project sees, when it's a project's with memory
   * on; their pass runs after memory's.
   */
  skills?(scope: MemoryScope): Promise<
    | {
        store: LearnedSkills;
        others: {name: string; description: string}[];
      }
    | undefined
  >;
  /** Called after a dreaming/tidy pass completes with metadata-only counts. */
  onRunComplete?(report: DreamReport): void;
}

/** What a run changed. */
export interface DreamReport {
  /** Changes waiting for the user. */
  proposed: number;
  /** Changes made directly. */
  applied: number;
  /** Entries checked against the thread or file they came from. */
  checked: number;
}

/**
 * Runs dreaming once a day in the background, on the memory model. Copies of the app share one state file and take
 * a lease on it, so only one dreams at a time. A server would call `runOnce` from a cron instead.
 */
export class Dreamer {
  private readonly doc: JsonDoc<DreamState>;
  /** `<pid>-<start>`: the pid lets a later copy see that the lease's holder has exited. */
  private readonly owner = `${process.pid}-${Date.now()}`;
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(private readonly deps: DreamerDeps) {
    this.doc = new JsonDoc<DreamState>(
      documentStorage(deps.storage ?? deps.env.dataDir).documents,
      'memory/dreaming.json',
      () => ({}),
    );
  }

  start(): void {
    // Not right at launch: the app has better things to do while it starts.
    this.timer = setInterval(() => void this.tick(), CHECK_MS);
    this.timer.unref();
    this.first = setTimeout(() => void this.tick(), 5 * 60_000);
    this.first.unref();
  }

  private first: NodeJS.Timeout | undefined;

  stop(): void {
    clearInterval(this.timer);
    clearTimeout(this.first);
  }

  private async read(): Promise<DreamState> {
    return this.doc.read();
  }

  /** Dreaming's model calls from before the usage ledger, per day and model, to import there. */
  async legacyUsage(): Promise<LegacyDreamUsage[]> {
    return (await this.read()).usage ?? [];
  }

  private async tick(now = Date.now()): Promise<void> {
    const state = await this.read();
    if (state.lastRun && now - state.lastRun < EVERY_MS) return;
    await this.runOnce(now);
  }

  /** Dreams over every scope now, unless another copy holds the lease. Returns how many changes it made or proposed. */
  async runOnce(now = Date.now()): Promise<number> {
    const report = await this.run(now);

    return report.proposed + report.applied;
  }

  /**
   * Tidies some scopes now, because the user asked: the same pass as the daily one, checking more entries against
   * their source. The daily run still happens when it's due.
   */
  tidy(scopes: readonly MemoryScope[], now = Date.now()): Promise<DreamReport> {
    return this.run(now, scopes);
  }

  private async run(
    now: number,
    only?: readonly MemoryScope[],
  ): Promise<DreamReport> {
    const none = {proposed: 0, applied: 0, checked: 0};
    if (this.running) return none;
    const state = await this.read();
    if (
      state.lease &&
      state.lease.owner !== this.owner &&
      state.lease.until > now &&
      ownerAlive(state.lease.owner)
    )
      return none;
    const model = this.deps.model();
    if (!model) return none;

    this.running = true;
    await this.doc.write({
      ...state,
      lease: {owner: this.owner, until: now + LEASE_MS},
    });

    let proposed = 0;
    let applied = 0;
    let checked = 0;
    const runId = new Date(now).toISOString().slice(0, 10);
    const seen = new Set<string>();

    try {
      const since = state.lastRun ?? now - EVERY_MS;

      for (const scope of only ?? (await this.deps.scopes())) {
        const key = memoryScopeKey(scope);
        if (seen.has(key)) continue;
        seen.add(key);

        try {
          const result = await dream({
            store: this.deps.memory,
            scope,
            model,
            runId,
            ...(this.deps.transcript && {
              transcript: threadId => this.deps.transcript!(threadId, scope),
            }),
            ...(this.deps.readSource && {readSource: this.deps.readSource}),
            ...(this.deps.gone && {gone: this.deps.gone}),
            // Asked for by the user: worth looking at more of the backlog than a nightly run does.
            ...(only && {maxChecks: TIDY_CHECKS}),
            ...(this.deps.seen && {seen: async () => this.deps.seen!()}),
            ...(this.deps.recentThreads && {
              recentThreads: () => this.deps.recentThreads!(scope, since),
            }),
          });

          proposed += result.proposed;
          applied += result.applied;
          checked += result.checked;
        } catch (err) {
          console.warn(`[memory] dreaming over ${key} failed:`, err);
        }

        // After memory's pass, so a skill made from entries sees them tidied.
        try {
          const skills = await this.deps.skills?.(scope);

          if (skills) {
            const result = await skillPass({
              store: skills.store,
              model,
              runId,
              memory: {store: this.deps.memory, scope},
              others: skills.others,
              now,
            });

            applied += result.applied;
            for (const line of result.log)
              console.info(`[skills] ${key}: ${line}`);
          }
        } catch (err) {
          console.warn(`[skills] the skill pass over ${key} failed:`, err);
        }
      }
    } finally {
      this.running = false;
      // Its model calls are in the usage ledger, each recorded as it ends, whether or not the run gets this far.
      const usage = (await this.read()).usage;
      await this.doc.write({
        // A tidy-up of a few scopes doesn't stand in for the daily run over all of them.
        ...(only
          ? state.lastRun !== undefined && {lastRun: state.lastRun}
          : {lastRun: now}),
        ...(usage?.length && {usage}),
      });
    }

    const report = {proposed, applied, checked};

    if (proposed || applied || checked) {
      console.info(
        `[memory] dreaming checked ${checked} entries, made ${applied} changes, proposed ${proposed}`,
      );

      this.deps.onRunComplete?.(report);
    }

    return report;
  }
}
