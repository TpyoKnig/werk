import {discoverProjectKnowledge, type MemoryModel} from '@n8n-werk/core';
import {
  type CoreEvent,
  type MemoryScope,
  memoryScopeKey,
  normalizeMemoryText,
} from '@n8n-werk/protocol';
import type {
  DiscoveredMemory,
  ProjectMemoryDiscovery,
} from '@n8n-werk/protocol/host-api/memory-discovery';

import type {AppContext} from '../app-context';
import type {Handlers} from '../dispatcher';
import {findSecrets} from '../secret-scan';
import type {ThreadMeta} from '../stores/workspace/types';
import {projectScope} from './project-evidence';
import {requireProjects} from './projects-flag';

/** Most threads one review reads, newest first. */
export const DISCOVER_MAX_THREADS = 30;
/** Most threads looked at to find those: ones without an answer are passed over, but not without end. */
const MAX_SCANNED = 90;
/** Most characters of one thread's conversation the model is shown, and of one message in it. */
export const DISCOVER_THREAD_CHARS = 6000;
const MESSAGE_CHARS = 1500;
/** Most conversation characters in one model call; four threads at their full size. */
export const DISCOVER_BATCH_CHARS = 24_000;
/** Most candidates one review returns, and one model call may add. */
export const DISCOVER_MAX_CANDIDATES = 20;
const BATCH_CANDIDATES = 8;
/** Most known statements (in memory, waiting, dismissed) the model is shown; all of them are still filtered out. */
const KNOWN_SHOWN = 60;

type Review = typeof discoverProjectKnowledge;

/**
 * The user's messages and the agent's final answer of each turn, from the UI event stream: never model history,
 * tool input or output, reasoning, or what the agent said before calling a tool.
 */
function* conversation(events: readonly CoreEvent[]) {
  let answer = '';

  for (const e of events) {
    if (e.type === 'assistant.delta') {
      if (answer.length < 4 * MESSAGE_CHARS) answer += e.text;
      continue;
    }

    if (e.type === 'tool.started' || e.type === 'tool.finished') {
      answer = '';
      continue;
    }

    if (
      e.type !== 'turn.started' &&
      e.type !== 'turn.steered' &&
      e.type !== 'turn.replied' &&
      e.type !== 'turn.finished'
    )
      continue;

    if (answer.trim()) yield {role: 'assistant' as const, text: answer};
    answer = '';
    if (
      (e.type === 'turn.started' || e.type === 'turn.steered') &&
      !e.intent &&
      e.text.trim()
    )
      yield {role: 'user' as const, text: e.text};
    if (e.type === 'turn.replied' && e.text.trim())
      yield {role: 'assistant' as const, text: e.text};
  }

  if (answer.trim()) yield {role: 'assistant' as const, text: answer};
}

/** One thread's conversation as the model is shown it: secrets and code blocks out, cut to the thread's budget. */
function transcript(
  events: readonly CoreEvent[],
  safe: (text: string) => string,
): {text: string; cut: boolean; answered: boolean} {
  const lines: string[] = [];
  let answered = false;
  let cut = false;

  for (const message of conversation(events)) {
    if (message.role === 'assistant') answered = true;
    const body = safe(message.text)
      .replace(/```[\s\S]*?(?:```|$)/g, ' [code] ')
      .replace(/[ \t]+/g, ' ')
      .replace(/\s*\n\s*/g, '\n')
      .trim();

    if (!body) continue;
    if (body.length > MESSAGE_CHARS) cut = true;
    lines.push(
      (message.role === 'user' ? 'User: ' : 'Assistant: ') +
        (body.length > MESSAGE_CHARS
          ? body.slice(0, MESSAGE_CHARS) + '…'
          : body),
    );
  }

  const size = (list: readonly string[]) =>
    list.reduce((n, line) => n + line.length + 1, 0);

  if (size(lines) <= DISCOVER_THREAD_CHARS)
    return {text: lines.join('\n'), cut, answered};

  // What was asked first, then as much of the end as fits: where a thread's decisions usually are.
  const [first = '', ...rest] = lines;
  const tail: string[] = [];
  let left = DISCOVER_THREAD_CHARS - first.length - 8;

  for (let i = rest.length - 1; i >= 0; i--) {
    const line = rest[i] ?? '';
    if (line.length + 1 > left) break;
    left -= line.length + 1;
    tail.unshift(line);
  }

  return {text: [first, '[…]', ...tail].join('\n'), cut: true, answered};
}

function redactor(ctx: AppContext) {
  const secrets = [
    ...ctx.settings.secretValues(),
    ...(ctx.mcp.secretValues?.() ?? []),
  ];

  return (text: string) =>
    findSecrets(text, secrets).length ? '[redacted]' : text;
}

/** The named project's memory, or why it has none to discover for. */
function memoryScope(
  ctx: AppContext,
  projectId: string,
  groupId: string,
): MemoryScope {
  requireProjects(ctx);
  const {project, isDefault} = projectScope(ctx, projectId, groupId);
  if (isDefault) throw new Error('“No project” has no memory of its own.');
  if (project.memoryOff)
    throw new Error('Memory is turned off for this workspace.');

  return {kind: 'group', projectId, groupId};
}

/**
 * The threads a review may read, newest first: the project's members as `isProjectMember` has them (no archived,
 * private, review, automation, bot or cloud-hidden thread, none of another project), and the project's own
 * Orchestrator conversation.
 */
export function discoveryThreads(
  ctx: AppContext,
  projectId: string,
  groupId: string,
): ThreadMeta[] {
  const {visible} = projectScope(ctx, projectId, groupId);
  const orchestrators = ctx.store.threads.filter(
    t =>
      t.projectId === projectId &&
      t.orchestratorGroupId === groupId &&
      !t.archivedAt &&
      !t.privateTo &&
      !ctx.cloudHidden(t),
  );

  return [...visible, ...orchestrators].sort(
    (a, b) => b.updatedAt - a.updatedAt,
  );
}

/** What the scope already holds, by normalized text: its entries (archived ones too), what waits, what was dismissed. */
async function knownTexts(ctx: AppContext, scope: MemoryScope) {
  const key = memoryScopeKey(scope);
  const texts = (list: readonly (string | undefined)[]) =>
    list.flatMap(text => (text?.trim() ? [text.trim()] : []));

  const adds = async (status?: 'rejected') =>
    (await ctx.memory.proposals([scope], status)).filter(
      p =>
        memoryScopeKey(p.scope) === key &&
        p.change.kind === 'add' &&
        (status
          ? p.status === 'rejected' && !p.rejectedBecause
          : p.status === 'pending'),
    );

  const entries = texts(
    (await ctx.memory.find({scopes: [scope], all: true, limit: 500}))
      .filter(e => memoryScopeKey(e.scope) === key)
      .map(e => e.text),
  );

  const text = (p: {change: {kind: string; fields?: {text?: string}}}) =>
    p.change.fields?.text;

  const pending = texts((await adds()).map(text));
  const dismissed = texts((await adds('rejected')).map(text));
  const set = (list: readonly string[]) =>
    new Set(list.map(normalizeMemoryText));

  return {
    entries: set(entries),
    pending: set(pending),
    dismissed: set(dismissed),
    all: set([...entries, ...pending, ...dismissed]),
    shown: [...entries, ...pending, ...dismissed].slice(0, KNOWN_SHOWN),
  };
}

/** The same statement but for case, spacing and closing punctuation, or nearly every word of it. */
export function nearlySame(a: string, b: string): boolean {
  const x = normalizeMemoryText(a);
  const y = normalizeMemoryText(b);
  if (x === y) return true;
  const words = (text: string) =>
    new Set(text.split(/[^\p{L}\p{N}]+/u).filter(Boolean));

  const p = words(x);
  const q = words(y);
  if (p.size < 4 || q.size < 4) return false;
  let shared = 0;
  for (const word of p) if (q.has(word)) shared++;

  return shared / (p.size + q.size - shared) >= 0.85;
}

function memoryModel(ctx: AppContext, projectId: string): MemoryModel {
  let model: MemoryModel | undefined;

  try {
    model = ctx.runtime(projectId, null).memoryModel;
  } catch {
    // The workspace can't run a model at all; said below.
  }

  if (!model)
    throw new Error(
      'No model is available to review the threads. Add a model and its key in Settings, then try again.',
    );

  return model;
}

const isSecret = (error: unknown) =>
  error instanceof Error && error.name === 'MemorySecretError';

interface ReviewedThread {
  meta: ThreadMeta;
  /** Its name for the model, `t1` for the oldest. */
  alias: string;
  index: number;
  title: string;
  text: string;
}

interface Found {
  id: string;
  text: string;
  thread: ReviewedThread;
  reversedBy?: ReviewedThread;
}

/**
 * The project's answered threads as the model is shown them, oldest first so a later one can be seen to reverse an
 * earlier one; null when the review was stopped while reading.
 */
async function readThreads(
  ctx: AppContext,
  projectId: string,
  groupId: string,
  signal: AbortSignal,
): Promise<{threads: ReviewedThread[]; truncated: boolean} | null> {
  const safe = redactor(ctx);
  const read: {meta: ThreadMeta; text: string}[] = [];
  let truncated = false;
  let scanned = 0;

  for (const meta of discoveryThreads(ctx, projectId, groupId)) {
    if (read.length === DISCOVER_MAX_THREADS || scanned === MAX_SCANNED) {
      truncated = true;
      break;
    }

    scanned++;
    let events: readonly CoreEvent[];

    try {
      events = await ctx.threads.peekEvents(meta.id);
    } catch {
      continue;
    }

    if (signal.aborted) return null;
    const {text, cut, answered} = transcript(events, safe);
    // A thread nobody answered in has nothing decided in it.
    if (!answered) continue;
    if (cut) truncated = true;
    read.push({meta, text});
  }

  // Reading took a while: a thread that left the project meanwhile is not shown to the model.
  memoryScope(ctx, projectId, groupId);
  const still = new Set(
    discoveryThreads(ctx, projectId, groupId).map(t => t.id),
  );

  const threads = read
    .filter(t => still.has(t.meta.id))
    .reverse()
    .map((t, index) => ({
      ...t,
      alias: `t${index + 1}`,
      index,
      title: safe(t.meta.title).slice(0, 160),
    }));

  return {threads, truncated};
}

/** Threads in the order given, as many to a model call as fit its budget. */
function batchesOf(threads: readonly ReviewedThread[]): ReviewedThread[][] {
  const batches: ReviewedThread[][] = [];
  let batch: ReviewedThread[] = [];
  let size = 0;

  for (const thread of threads) {
    if (batch.length && size + thread.text.length > DISCOVER_BATCH_CHARS) {
      batches.push(batch);
      batch = [];
      size = 0;
    }

    batch.push(thread);
    size += thread.text.length;
  }

  if (batch.length) batches.push(batch);

  return batches;
}

/** Adds one call's facts to what was found: only new ones, from a thread of this review, without secrets. */
function take(
  found: Found[],
  result: Awaited<ReturnType<Review>>,
  byAlias: ReadonlyMap<string, ReviewedThread>,
  known: ReadonlySet<string>,
  safe: (text: string) => string,
): void {
  for (const fact of result.facts) {
    const thread = byAlias.get(fact.thread.toLowerCase());
    const text = fact.text.trim();
    const same = normalizeMemoryText(text);
    if (
      !thread ||
      !same ||
      found.length >= DISCOVER_MAX_CANDIDATES ||
      known.has(same) ||
      found.some(f => nearlySame(f.text, text)) ||
      safe(text) !== text
    )
      continue;

    const later = byAlias.get(fact.reversedBy?.toLowerCase() ?? '');
    found.push({
      id: `c${found.length + 1}`,
      text,
      thread,
      ...(later && later.index > thread.index && {reversedBy: later}),
    });
  }

  // A fact from an earlier call that a thread of this one reversed.
  for (const {id, thread} of result.reversed) {
    const fact = found.find(f => f.id === id.toLowerCase());
    const later = byAlias.get(thread.toLowerCase());
    if (fact && later && !fact.reversedBy && later.index > fact.thread.index)
      fact.reversedBy = later;
  }
}

const candidate = (f: Found): DiscoveredMemory => ({
  id: f.id,
  text: f.text,
  threadId: f.thread.meta.id,
  threadTitle: f.thread.title,
  at: f.thread.meta.updatedAt,
  ...(f.reversedBy && {
    reversedBy: {
      threadId: f.reversedBy.meta.id,
      threadTitle: f.reversedBy.title,
    },
  }),
});

/**
 * "Discover project knowledge" for a named project's memory: a review of its existing threads the user starts, the
 * candidates it returns, and what the user then keeps or leaves out. Never runs by itself.
 */
export function projectMemoryDiscoveryHandlers(
  ctx: AppContext,
  review: Review = discoverProjectKnowledge,
): Pick<
  Handlers,
  | 'discoverProjectMemory'
  | 'cancelProjectDiscovery'
  | 'saveDiscoveredMemory'
  | 'dismissDiscoveredMemory'
> {
  // One review per named project; starting another stops the one before.
  const running = new Map<string, AbortController>();

  return {
    async discoverProjectMemory(projectId, groupId) {
      const scope = memoryScope(ctx, projectId, groupId);
      const key = memoryScopeKey(scope);
      running.get(key)?.abort();
      const run = new AbortController();
      running.set(key, run);
      const {signal} = run;
      const cancelled: ProjectMemoryDiscovery = {
        candidates: [],
        threads: 0,
        cancelled: true,
      };

      try {
        const read = await readThreads(ctx, projectId, groupId, signal);
        if (!read) return cancelled;
        const {threads} = read;
        let {truncated} = read;
        if (!threads.length) return {candidates: [], threads: 0};
        const model = memoryModel(ctx, projectId);
        const known = await knownTexts(ctx, scope);
        if (signal.aborted) return cancelled;
        const safe = redactor(ctx);
        const byAlias = new Map(threads.map(t => [t.alias, t]));
        const found: Found[] = [];
        let done = 0;
        const progress = () =>
          ctx.events.push('projectMemoryDiscoveryProgress', {
            projectId,
            groupId,
            done,
            total: threads.length,
          });

        for (const batch of batchesOf(threads)) {
          const remaining = Math.max(0, DISCOVER_MAX_CANDIDATES - found.length);
          if (remaining === 0) truncated = true;

          progress();
          let result;

          try {
            result = await review({
              model,
              threads: batch.map(t => ({
                id: t.alias,
                title: t.title,
                text: t.text,
              })),
              noted: found.map(f => ({id: f.id, text: f.text})),
              known: known.shown,
              max: Math.min(BATCH_CANDIDATES, remaining),
              signal,
            });
          } catch (error) {
            if (signal.aborted) return cancelled;

            throw new Error(
              'The threads could not be reviewed: ' +
                (error instanceof Error ? error.message : String(error)),
              {cause: error},
            );
          }

          if (signal.aborted) return cancelled;
          take(found, result, byAlias, known.all, safe);
          done += batch.length;
        }

        progress();

        return {
          // Newest thread first, as the project's thread list reads.
          candidates: found
            .sort((a, b) => b.thread.index - a.thread.index)
            .map(candidate),
          threads: done,
          ...(truncated && {truncated}),
        };
      } finally {
        if (running.get(key) === run) running.delete(key);
      }
    },

    cancelProjectDiscovery(projectId, groupId) {
      running.get(memoryScopeKey({kind: 'group', projectId, groupId}))?.abort();
    },

    async saveDiscoveredMemory(projectId, groupId, items) {
      const scope = memoryScope(ctx, projectId, groupId);
      const members = new Set(
        discoveryThreads(ctx, projectId, groupId).map(t => t.id),
      );

      const known = await knownTexts(ctx, scope);
      let saved = 0;
      let skipped = 0;

      for (const {text, threadId} of items) {
        const same = normalizeMemoryText(text);

        // Not what the memory has or what waits on a card, and only from a thread still in this project.
        if (
          !same ||
          !members.has(threadId) ||
          known.entries.has(same) ||
          known.pending.has(same)
        ) {
          skipped++;
          continue;
        }

        try {
          // The user read and confirmed it, so it is their change and no guess; the model worded it from the thread
          // it names.
          await ctx.memory.apply(
            scope,
            {
              kind: 'add',
              fields: {
                text,
                confidence: 'observed',
                evidence: {kind: 'transcript'},
              },
            },
            'user',
            'Kept from a review of the project’s threads.',
            `thread:${threadId}`,
            'agent',
          );
        } catch (error) {
          if (!isSecret(error)) throw error;
          skipped++;
          continue;
        }

        known.entries.add(same);
        saved++;
        ctx.telemetry.track('memory_updated', {
          action: 'remember',
          source: 'user',
          scope_kind: scope.kind,
        });
      }

      return {saved, skipped};
    },

    async dismissDiscoveredMemory(projectId, groupId, items) {
      const scope = memoryScope(ctx, projectId, groupId);
      const members = new Set(
        discoveryThreads(ctx, projectId, groupId).map(t => t.id),
      );

      const known = await knownTexts(ctx, scope);
      let dismissed = 0;

      for (const {text, threadId} of items) {
        const same = normalizeMemoryText(text);
        if (!same || known.all.has(same)) continue;

        try {
          // Kept the way a dismissed card is: a proposal the user rejected, which a later review and the
          // Orchestrator's own writes both look up.
          const made = await ctx.memory.propose({
            scope,
            change: {kind: 'add', fields: {text, confidence: 'inferred'}},
            source: members.has(threadId) ? `thread:${threadId}` : 'user',
            origin: 'agent',
            reason: 'Left out of a review of the project’s threads.',
          });

          await ctx.memory.reject(made.id);
        } catch (error) {
          if (!isSecret(error)) throw error;
          continue;
        }

        known.all.add(same);
        dismissed++;
      }

      return {dismissed};
    },
  };
}
