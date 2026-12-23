import {readFileSync, rmSync} from 'node:fs';
import {join} from 'node:path';

import {RESUME_MESSAGE} from '@n8n-werk/protocol/constants';
import type {RunningWork} from '@n8n-werk/protocol/host-api/ipc';

import type {AppContext} from '../app-context';
import {writeFileAtomic} from '../stores/durable-file';

/** In the data folder: the threads an update's restart cut off, for the next launch to continue. */
const RESUME_FILE = 'resume-after-restart.json';
/** Older than this, the app didn't come straight back (a failed install): agents starting by themselves would surprise. */
const RESUME_WITHIN_MS = 15 * 60 * 1000;

/** What stopping the host now would cut short. */
export function runningWork(ctx: AppContext): RunningWork {
  const agents: RunningWork['agents'] = [];
  let queued = 0;

  for (const {id, title} of ctx.store.threads) {
    const status = ctx.threads.status(id);
    queued += ctx.queue.list(id).length;
    if (status !== 'idle' || ctx.isStartingTurn(id))
      agents.push({threadId: id, title, waiting: status === 'waiting'});
  }

  return {agents, commands: ctx.threads.runningJobs(), queued};
}

/** Notes the threads with a turn going, so the next launch continues them. Called just before the host stops. */
export function keepForRestart(ctx: AppContext): void {
  const threadIds = runningWork(ctx).agents.map(a => a.threadId);
  if (!threadIds.length) return;
  writeFileAtomic(
    join(ctx.env.dataDir, RESUME_FILE),
    JSON.stringify({at: Date.now(), threadIds}),
  );
}

/** The noted threads, once: the file goes first, so a turn that crashes the app isn't started again on every launch. */
function takeKept(dataDir: string): string[] {
  const file = join(dataDir, RESUME_FILE);

  try {
    const text = readFileSync(file, 'utf8');
    rmSync(file);
    const {at, threadIds} = JSON.parse(text) as {
      at: number;
      threadIds: string[];
    };

    const age = Date.now() - at;

    return age >= 0 && age < RESUME_WITHIN_MS && Array.isArray(threadIds)
      ? threadIds
      : [];
  } catch {
    // Nothing noted, or it can't be read: the threads still offer Continue.
    return [];
  }
}

/** Continues the turns an update's restart cut off, as Continue in the thread does. One that can't keeps that button. */
export async function resumeAfterRestart(ctx: AppContext): Promise<void> {
  await Promise.all(
    takeKept(ctx.env.dataDir).map(async id => {
      try {
        const meta = ctx.store.thread(id);
        if (!meta || meta.archivedAt) return;
        // Not the thread's `interrupted` flag: looking at the thread clears it.
        const last = (await ctx.threads.events(id)).findLast(
          e => e.type === 'turn.started' || e.type === 'turn.finished',
        );

        // It finished before the app stopped, or the user already continued it.
        if (last?.type !== 'turn.finished' || last.status !== 'interrupted')
          return;
        await ctx.startTurn(id, {
          text: RESUME_MESSAGE,
          attachments: [],
          intent: {kind: 'resume'},
        });
      } catch (err) {
        console.error('Could not continue a thread after the restart:', err);
      }
    }),
  );
}
