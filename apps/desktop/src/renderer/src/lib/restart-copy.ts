import type {RunningWork, UpdateState} from '@n8n-werk/protocol/host-api/ipc';

const count = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

/** What restarting into a downloaded update means right now, and whether there's anything to wait for first. */
export function restartOffer(work: RunningWork | null): {
  /** What's going on. */
  summary: string;
  /** What restarting now does to that work. */
  nowDetail: string;
  canWait: boolean;
} {
  const agents = work?.agents.length ?? 0;
  const queued = work?.queued ?? 0;
  const now: string[] = [];

  if (agents)
    now.push(
      agents === 1
        ? 'The agent continues after the update.'
        : 'Agents continue after the update.',
    );
  if (queued) now.push(`Loses ${count(queued, 'queued message')}.`);

  let summary = 'Restart to install the update.';
  if (agents)
    summary = `${count(agents, 'agent is', 'agents are')} still working.`;
  else if (queued)
    summary = `${count(queued, 'queued message is', 'queued messages are')} still to run.`;

  return {summary, nowDetail: now.join(' '), canWait: now.length > 0};
}

/** What a restart that waits for agents is up to: a headline, and what the user can do to move it along. */
export function restartProgress({
  work,
  at,
}: NonNullable<UpdateState['restart']>): {title: string; detail?: string} {
  if (at !== undefined)
    return {
      title: 'Restarting in a few seconds',
      detail: 'All agents have finished.',
    };

  const agents = work?.agents ?? [];
  const waiting = agents.filter(a => a.waiting);
  const first = waiting[0];

  const lines: string[] = [];
  if (first)
    lines.push(
      waiting.length === 1
        ? `“${first.title}” needs your answer first.`
        : `${waiting.length} threads need your answer first.`,
    );
  // Queued messages are only in memory; the turns themselves continue after the update.
  if (work?.queued)
    lines.push(`Restarting now loses ${count(work.queued, 'queued message')}.`);
  const detail = lines.join(' ') || undefined;

  if (agents.length)
    return {
      title:
        agents.length === 1
          ? 'Restarting when the agent finishes'
          : `Restarting when ${agents.length} agents finish`,
      detail,
    };

  if (work?.queued)
    return {
      title: `Restarting when ${count(work.queued, 'queued message is', 'queued messages are')} done`,
      detail,
    };

  return {title: 'Restarting when agents finish'};
}
