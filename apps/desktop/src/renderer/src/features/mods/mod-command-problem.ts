import type {ModUiSnapshot} from '@n8n-werk/protocol/host-api/mods';

/** Why a mod's command can't run now, or null when it can. */
export function modCommandProblem(
  commands: ModUiSnapshot['commands'],
  modId: string,
  commandId: string,
  modsOn: boolean,
): string | null {
  if (!modsOn) return 'Mods are turned off in Settings → Feature flags';
  const own = commands.filter(c => c.modId === modId);
  if (own.some(c => c.id === commandId)) return null;
  if (own.length === 0)
    return `The mod "${modId}" isn't running, or adds no commands`;

  return `The mod "${modId}" has no command "${commandId}"; it has ${own.map(c => c.id).join(', ')}`;
}
