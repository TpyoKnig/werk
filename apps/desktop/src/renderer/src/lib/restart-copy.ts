import type {RunningWork, UpdateState} from '@n8n-werk/protocol/host-api/ipc';

const count = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

/** Whether a restart would cut anything short. */
export function anyWork(w: RunningWork): boolean {
  return w.agents.length > 0 || w.commands > 0 || w.queued > 0;
}

/** The headline and consequences of restarting while `work` goes on; null: the host couldn't say what does. */
export function restartWarning(work: RunningWork | null): {
  title: string;
  lines: string[];
  /** Whether waiting would spare anything. Background commands may never end, so a restart doesn't wait for them. */
  canWait: boolean;
} {
  if (!work)
    return {
      title: 'Restart to update?',
      lines: [
        'n8n Werk couldn’t check whether agents are working. Any that are will stop, then continue after the update.',
      ],
      canWait: false,
    };

  const {agents, commands, queued} = work;
  const one = agents.length === 1;
  const lines: string[] = [];

  if (agents.length)
    lines.push(
      `If you restart now, ${one ? 'it stops and continues' : 'they stop and continue'} from the last finished step after the update.`,
    );
  if (queued)
    lines.push(
      `${count(queued, 'queued message')} will be lost if you restart now.`,
    );
  if (commands)
    lines.push(
      `${count(commands, 'background command')} will stop${agents.length || queued ? ' either way' : ''} and won’t start again.`,
    );

  return {
    title: agents.length
      ? `${count(agents.length, 'agent')} ${one ? 'is' : 'are'} still working`
      : queued
        ? `${count(queued, 'message')} ${queued === 1 ? 'is' : 'are'} still queued`
        : commands
          ? `${count(commands, 'command')} ${commands === 1 ? 'is' : 'are'} still running`
          : 'Ready to restart',
    lines: lines.length ? lines : ['Nothing is running any more.'],
    canWait: agents.length > 0 || queued > 0,
  };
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

  const detail = first
    ? waiting.length === 1
      ? `“${first.title}” needs your answer first.`
      : `${waiting.length} threads need your answer first.`
    : undefined;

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
    };

  return {title: 'Restarting when agents finish'};
}
