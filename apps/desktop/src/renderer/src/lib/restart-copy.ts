import type {UpdateState} from '@n8n-werk/protocol/host-api/ipc';

const count = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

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
