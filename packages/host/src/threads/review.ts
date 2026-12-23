import {mkdir, rename, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

import {answerReviewQuestion, generateReviewGuideSteps} from '@n8n-werk/core';
import {
  EMPTY_REVIEW,
  type ReviewFindings,
  type ReviewGuide,
  type ReviewQuestion,
  ReviewState,
} from '@n8n-werk/protocol/host-api/review';
import type {DiffScope, FileDiff} from '@n8n-werk/protocol/host-api/types';

import type {AppContext} from '../app-context';
import {eventsTranscript} from '../memory-watch/transcript';
import {readJsonFileAsync} from '../stores/json-file';
import {threadModel} from '../thread-model';

const reviewPath = (threadDir: string) => join(threadDir, 'review.json');

/** A thread's saved review, or an empty one when none was saved or the file can't be read. */
export async function readReview(threadDir: string): Promise<ReviewState> {
  return readJsonFileAsync(reviewPath(threadDir), EMPTY_REVIEW, {
    parse: raw => ReviewState.parse(raw),
  });
}

export async function writeReview(
  threadDir: string,
  state: ReviewState,
): Promise<void> {
  await mkdir(threadDir, {recursive: true});
  // Written aside then moved, so a crash mid-write never leaves half a file.
  const tmp = `${reviewPath(threadDir)}.tmp`;
  await writeFile(tmp, JSON.stringify(state));
  await rename(tmp, reviewPath(threadDir));
}

// One write at a time per review file, so a slow save never lands over a newer one.
const writes = new Map<string, Promise<void>>();

/** Settles once every change to the review in `threadDir` queued so far, and any queued meanwhile, is written. */
export async function reviewWritesSettled(threadDir: string): Promise<void> {
  for (let w = writes.get(threadDir); w; w = writes.get(threadDir)) await w;
}

/** Changes a thread's saved review, after any change to it still being written. */
export function updateReview(
  threadDir: string,
  change: (s: ReviewState) => ReviewState,
): Promise<ReviewState> {
  let saved = EMPTY_REVIEW;
  const next = (writes.get(threadDir) ?? Promise.resolve()).then(async () => {
    saved = change(await readReview(threadDir));
    await writeReview(threadDir, saved);
  });

  const settled = next.catch(() => {});
  writes.set(threadDir, settled);
  void settled.then(() => {
    if (writes.get(threadDir) === settled) writes.delete(threadDir);
  });

  return next.then(() => saved);
}

/**
 * The findings the host keeps, with the decisions a client made on them: a client that loaded before the agent review
 * found more mustn't drop what it found, and the host never decides for the reviewer.
 */
function withDecisions(
  host: ReviewFindings | null,
  client: ReviewFindings | null,
): ReviewFindings | null {
  if (!host || !client) return host ?? client;
  const decided = new Map(client.findings.map(f => [f.id, f]));

  return {
    ...host,
    findings: host.findings.map(f => {
      const c = decided.get(f.id);

      return c ? {...f, decision: c.decision, commentId: c.commentId} : f;
    }),
  };
}

export type Diffs = (
  threadId: string,
  paths: string[],
  scope?: DiffScope,
) => (FileDiff | {error: string})[] | Promise<(FileDiff | {error: string})[]>;

export type ScopeContext = (
  threadId: string,
  scope: DiffScope,
) => Promise<string>;

/** The whole diff the model reads, capped so a huge change still fits; past the cap files are listed by name only. */
const DIFF_BUDGET = 120_000;
const FILE_BUDGET = 16_000;

/** A file's change as unified-ish hunks: removed and added lines with a little context. */
export function compactDiff(original: string, modified: string): string {
  const a = original.split('\n');
  const b = modified.split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;

  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }

  const ctx = 3;
  const out: string[] = [`@@ line ${start + 1} @@`];
  for (const line of a.slice(Math.max(0, start - ctx), start))
    out.push(`  ${line}`);
  for (const line of a.slice(start, endA + 1)) out.push(`- ${line}`);
  for (const line of b.slice(start, endB + 1)) out.push(`+ ${line}`);
  for (const line of b.slice(endB + 1, endB + 1 + ctx)) out.push(`  ${line}`);

  return out.join('\n');
}

/** Past this many line pairs the changed middle isn't matched up line by line, and shows as removed then added. */
const MATCH_LIMIT = 4_000_000;

/** How the changed middle of two files lines up: kept, removed and added lines in order, by longest common run. */
function matchLines(a: string[], b: string[]): ('=' | '-' | '+')[] {
  if (a.length * b.length > MATCH_LIMIT)
    return [...a.map(() => '-' as const), ...b.map(() => '+' as const)];

  const w = b.length + 1;
  // common[i * w + j]: the longest common run of a from i and b from j.
  const common = new Uint32Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      common[i * w + j] =
        a[i] === b[j]
          ? common[(i + 1) * w + j + 1]! + 1
          : Math.max(common[(i + 1) * w + j]!, common[i * w + j + 1]!);

  const ops: ('=' | '-' | '+')[] = [];
  let i = 0;
  let j = 0;

  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      ops.push('=');
      i++;
      j++;
    } else if (
      j >= b.length ||
      (i < a.length && common[(i + 1) * w + j]! >= common[i * w + j + 1]!)
    ) {
      ops.push('-');
      i++;
    } else {
      ops.push('+');
      j++;
    }
  }

  return ops;
}

/**
 * A file's change as hunks where each kept or added line carries its line number in the file as it is now, so the
 * model can point at lines. Unchanged runs past a little context are cut to a marker.
 */
export function numberedDiff(original: string, modified: string): string {
  const a = original === '' ? [] : original.split('\n');
  const b = modified === '' ? [] : modified.split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;

  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const ops = [
    ...Array.from({length: start}, () => '=' as const),
    ...matchLines(a.slice(start, endA), b.slice(start, endB)),
    ...Array.from({length: b.length - endB}, () => '=' as const),
  ];

  const width = String(b.length).length;
  const rows: {changed: boolean; text: string}[] = [];
  let i = 0;
  let j = 0;

  for (const op of ops) {
    if (op === '-') {
      rows.push({changed: true, text: `- ${' '.repeat(width)} ${a[i++]}`});
    } else {
      const n = String(j + 1).padStart(width);
      rows.push({
        changed: op === '+',
        text: `${op === '+' ? '+' : ' '} ${n} ${b[j]}`,
      });

      j++;
      if (op === '=') i++;
    }
  }

  const ctx = 3;
  const near = rows.map(() => false);
  rows.forEach((r, k) => {
    if (!r.changed) return;
    for (
      let x = Math.max(0, k - ctx);
      x <= Math.min(rows.length - 1, k + ctx);
      x++
    )
      near[x] = true;
  });

  const out: string[] = [];
  rows.forEach((r, k) => {
    if (near[k]) out.push(r.text);
    else if (k === 0 || near[k - 1]) out.push('…');
  });

  return out.join('\n');
}

export function diffText(
  paths: string[],
  diffs: (FileDiff | {error: string})[],
  format: (original: string, modified: string) => string = compactDiff,
) {
  let used = 0;

  return paths
    .map((path, i) => {
      const d = diffs[i];
      if (!d || 'error' in d) return `### ${path}\n(could not read the diff)`;

      const status =
        d.original === '' ? 'new file' : d.modified === '' ? 'deleted' : '';

      let body = format(d.original, d.modified);
      if (body.length > FILE_BUDGET)
        body = `${body.slice(0, FILE_BUDGET)}\n[…]`;
      if (used + body.length > DIFF_BUDGET)
        return `### ${path} ${status}\n(diff left out for length)`;
      used += body.length;

      return `### ${path} ${status}\n${body}`;
    })
    .join('\n\n');
}

/** The end of the conversation, which says what the change was for. */
export async function conversation(
  ctx: AppContext,
  threadId: string,
  max = 12_000,
) {
  try {
    const text = eventsTranscript(
      (await ctx.store.loadThread(threadId)).events,
    );

    return text.length > max ? `[…]\n${text.slice(-max)}` : text;
  } catch {
    return '';
  }
}

const PR_DESCRIPTION_MAX = 4000;

/** A pull request's description for the model's context, cut to length. Empty when there is none. */
export function prContext(description: string): string {
  const text = description.trim();

  return text ? `PR description:\n${text.slice(0, PR_DESCRIPTION_MAX)}` : '';
}

export function reviewHandlers(
  ctx: AppContext,
  diffs: Diffs,
  scopeContext?: ScopeContext,
  /** A pull request thread's description, which says what the change is for. */
  prDescription?: (threadId: string) => Promise<string>,
) {
  const {store} = ctx;

  const dir = (threadId: string) => {
    if (!store.thread(threadId)) throw new Error('Thread not found.');

    return store.attachmentsDir(threadId);
  };

  const model = (threadId: string, preferSubagent: boolean) =>
    threadModel(ctx, threadId, preferSubagent);

  const save = (threadId: string, change: (s: ReviewState) => ReviewState) =>
    updateReview(dir(threadId), change).then(() => {});

  ctx.agentReviews.diffs = diffs;
  ctx.agentReviews.scopeContext = scopeContext;
  ctx.agentReviews.prDescription = prDescription;

  const reviewContext = async (
    threadId: string,
    scope: DiffScope | undefined,
    max = 12_000,
  ) => {
    const [conv, branch, description] = await Promise.all([
      conversation(ctx, threadId, max),
      scope && scopeContext
        ? scopeContext(threadId, scope).catch(() => '')
        : '',
      prDescription
        ? prDescription(threadId)
            .then(prContext)
            .catch(() => '')
        : '',
    ]);

    return [description, branch, conv].filter(Boolean).join('\n\n');
  };

  return {
    getReview: async (threadId: string) =>
      ctx.prReviews.settled(
        threadId,
        ctx.agentReviews.settled(await readReview(dir(threadId))),
      ),

    saveReview: (threadId: string, state: ReviewState) =>
      save(threadId, prev => mergeSavedReview(prev, state)),

    startAgentReview: (
      threadId: string,
      paths: string[],
      fingerprint: string,
      scope?: DiffScope,
    ) => {
      ctx.telemetry.track('agent_review_started', {mode: 'review'});

      return ctx.agentReviews.start(threadId, paths, fingerprint, diffs, scope);
    },

    stopAgentReview: (threadId: string) => ctx.agentReviews.stop(threadId),

    async generateReviewGuide(
      threadId: string,
      paths: string[],
      fingerprint: string,
      scope?: DiffScope,
    ): Promise<ReviewGuide> {
      ctx.telemetry.track('agent_review_started', {mode: 'guide'});
      const loaded = await diffs(threadId, paths, scope);
      const {model: m, providerOptions} = model(threadId, false);
      const proposed = await generateReviewGuideSteps({
        model: m,
        providerOptions,
        conversation: await reviewContext(threadId, scope),
        diff: diffText(paths, loaded),
        paths,
      });

      // Keep only real paths, each once; files the model skipped go in a last step so none go missing.
      const left = new Set(paths);
      const steps: ReviewGuide['steps'] = proposed.steps.flatMap((s, i) => {
        const files = s.files.filter(f => left.delete(f.path));

        return files.length
          ? [
              {
                id: `s${i + 1}`,
                title: s.title,
                why: s.why,
                supporting: s.supporting,
                files,
              },
            ]
          : [];
      });

      if (left.size)
        steps.push({
          id: 'other',
          title: 'Other changes',
          why: 'Files the guide didn’t place in a step.',
          supporting: true,
          files: [...left].map(path => ({path, note: ''})),
        });

      const guide: ReviewGuide = {fingerprint, steps};

      await save(threadId, prev => ({...prev, guide}));

      return guide;
    },

    async askReview(threadId: string, q: ReviewQuestion): Promise<string> {
      const state = await readReview(dir(threadId));
      const step = q.stepId
        ? state.guide?.steps.find(s => s.id === q.stepId)
        : undefined;

      const paths = step
        ? step.files.map(f => f.path)
        : q.path
          ? [q.path]
          : (state.guide?.steps.flatMap(s => s.files.map(f => f.path)) ?? []);

      const about = [
        step && `The review step "${step.title}": ${step.why}`,
        q.path && `File: ${q.path}`,
        q.code &&
          `Selected ${q.side === 'old' ? 'removed ' : ''}lines ${q.startLine}–${q.endLine}:\n${q.code}`,
      ]
        .filter(Boolean)
        .join('\n');

      const loaded = paths.length ? await diffs(threadId, paths, q.scope) : [];
      const {model: m, providerOptions} = model(threadId, true);
      const text = await answerReviewQuestion({
        model: m,
        providerOptions,
        conversation: await reviewContext(threadId, q.scope, 8000),
        diff: diffText(paths, loaded),
        about: about || 'The change as a whole.',
        question: q.question,
        earlier: q.earlier,
      });

      return text || 'No answer came back.';
    },
  };
}

/**
 * What a review saved by the window becomes. The guide, the findings, the agent review and a PR review's results are
 * the host's to make; a page that loaded before they were made (or made again) mustn't drop or roll them back. The
 * decisions on findings are the page's.
 */
export function mergeSavedReview(
  prev: ReviewState,
  state: ReviewState,
): ReviewState {
  return {
    ...state,
    guide: prev.guide ?? state.guide,
    findings: withDecisions(prev.findings, state.findings),
    agentReview: prev.agentReview,
    guideError: prev.guideError,
    prSlots: prev.prSlots,
    prDiagram: prev.prDiagram,
  };
}
