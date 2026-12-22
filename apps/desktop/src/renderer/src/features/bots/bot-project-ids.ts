import type {BotsView} from '@n8n-werk/protocol/host-api/bots';
import type {Project} from '@n8n-werk/protocol/host-api/types';

/** Collects bot backing project ids from both the bots list and project-level `botId` markers. */
export function collectBotProjectIds(
  view: BotsView | null,
  projects?: readonly Pick<Project, 'id' | 'botId'>[],
): ReadonlySet<string> {
  const ids = new Set<string>();

  if (view) {
    for (const bot of view.bots) ids.add(bot.projectId);
  }

  if (projects) {
    for (const project of projects) {
      if (project.botId) ids.add(project.id);
    }
  }

  return ids;
}
