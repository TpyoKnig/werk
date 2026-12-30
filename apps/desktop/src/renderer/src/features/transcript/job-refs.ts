import {createContext} from 'react';

import {flash} from '../../lib/motion';
import type {Item} from './transcript-reducer';
import {holdTranscriptScroll} from './use-transcript-scroll';

type ToolItem = Extract<Item, {kind: 'tool'}>;

/** The tools that act on a command already running in the background; they show on that command's row. */
export const JOB_TOOLS: ReadonlySet<string> = new Set([
  'command_output',
  'command_stop',
]);

/** A background command, as the calls that wait on or stop it find it. */
export interface JobRef {
  /** The run_command call that started it, whose row shows it. */
  callId: string;
  command: string;
  /** What the agent said the command does, when it said. */
  description?: string;
  waiting: boolean;
}

export interface JobIndex {
  byId: ReadonlyMap<string, JobRef>;
  /** The job the agent is waiting on right now, for a wait that didn't name one. */
  waitingId?: string;
}

/** Every background command in the transcript, by job id. */
export function jobIndex(items: readonly Item[]): JobIndex {
  const byId = new Map<string, JobRef>();
  let waitingId: string | undefined;

  for (const item of items) {
    if (item.kind !== 'tool' || !item.job) continue;
    const {command, description} = (item.input ?? {}) as {
      command?: unknown;
      description?: unknown;
    };

    byId.set(item.job.id, {
      callId: item.id,
      command: typeof command === 'string' ? command : item.job.id,
      ...(typeof description === 'string' &&
        description.trim() && {description: description.trim()}),
      waiting: item.job.waiting,
    });

    if (item.job.state === 'running' && item.job.waiting)
      waitingId = item.job.id;
  }

  return {byId, waitingId};
}

/**
 * Whether two indexes find the same commands. Every row reads the index, so a new one that says the same re-renders
 * every row in the transcript; the view keeps the old one instead.
 */
export function sameJobIndex(a: JobIndex, b: JobIndex): boolean {
  if (a.waitingId !== b.waitingId || a.byId.size !== b.byId.size) return false;

  for (const [id, x] of a.byId) {
    const y = b.byId.get(id);
    if (
      !y ||
      x.callId !== y.callId ||
      x.command !== y.command ||
      x.description !== y.description ||
      x.waiting !== y.waiting
    )
      return false;
  }

  return true;
}

export const JobIndexContext = createContext<JobIndex>({byId: new Map()});

/**
 * The job a `command_output` or `command_stop` call acted on: the id it named, or when it named none, the one its
 * result names. While a wait without an id runs, that's the job the agent is waiting on.
 */
export function jobOfCall(
  item: ToolItem,
  waitingId?: string,
): string | undefined {
  const {job} = (item.input ?? {}) as {job?: unknown};
  if (typeof job === 'string' && job) return job;
  const named = /\[(job_[0-9a-f]+) /.exec(item.output)?.[1];
  if (named) return named;

  return item.status === 'running' ? waitingId : undefined;
}

/**
 * Brings a background command's row into view and flashes it, opening the folded groups around it. A row of a turn
 * that isn't rendered (scrolled far up) can't be shown, so the command opens in its own tab instead.
 */
export function showJobRow(
  jobId: string,
  ref: JobRef,
  openTab?: (callId: string, command: string) => void,
): void {
  const row = document.querySelector<HTMLElement>(
    `[data-job-id="${CSS.escape(jobId)}"]`,
  );

  if (!row) {
    openTab?.(ref.callId, ref.command);

    return;
  }

  for (
    let d = row.parentElement?.closest('details');
    d;
    d = d.parentElement?.closest('details')
  )
    d.open = true;

  holdTranscriptScroll(row);
  flash(row);
}
