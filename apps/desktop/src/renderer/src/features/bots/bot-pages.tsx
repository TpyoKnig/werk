import type {Bot, BotInput, BotsView} from '@n8n-werk/protocol/host-api/bots';
import type {ThreadSummary} from '@n8n-werk/protocol/host-api/types';

import {useProjects} from '@/features/settings/use-projects';
import {host} from '@/lib/host';

import {confirmDeleteBot} from './bot-delete';
import {BotEditPage} from './bot-edit-page';
import {routineBusyReason, runRoutineNow} from './run-routine';

/** One bot's settings, or a new bot's when the id is null. */
export function BotPages({
  page,
  view,
  threads,
  onLeave,
  onOpenBot,
}: {
  page: {page: 'bot'; id: string | null; draft?: BotInput};
  view: BotsView | null;
  threads: readonly ThreadSummary[];
  /** Leaves the page for a bot's conversation, never the one `gone` names (just deleted). */
  onLeave: (gone?: string) => void;
  onOpenBot: (bot: Bot) => void;
}) {
  const existing = page.id ? view?.bots.find(b => b.id === page.id) : undefined;
  const botProjects = new Set((view?.bots ?? []).map(b => b.projectId));
  // Triggers narrow to the user's own projects; bots' conversations never trigger one.
  const projects = useProjects().filter(p => !botProjects.has(p.id));

  if (page.id && !existing) return null;

  return (
    <BotEditPage
      // A new draft starts the form again.
      key={page.id ?? `new:${page.draft?.name ?? ''}`}
      existing={existing}
      start={page.draft}
      taken={(view?.bots ?? []).filter(b => b.id !== page.id)}
      // A bot's settings go back to its conversation.
      onCancel={() => (existing ? onOpenBot(existing) : onLeave())}
      onSave={async input => {
        // Saved, the bot's conversation opens: a new one ready to say hi to, a changed one where it was.
        onOpenBot(await host.saveBot(page.id, input));
      }}
      onDelete={bot => confirmDeleteBot(bot, () => onLeave(bot.id))}
      busyReason={
        existing &&
        routineBusyReason(
          existing,
          threads.find(t => t.id === existing.threadId),
        )
      }
      onRunRoutine={id => existing && runRoutineNow(existing, {id})}
      projects={projects}
    />
  );
}
