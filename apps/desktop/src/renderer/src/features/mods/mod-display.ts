import type {
  ModThreadBadgeContribution,
  ModUiTone,
} from '@n8n-werk/protocol/host-api/mods';

/** What needs the user most comes first. */
export const URGENCY: Record<ModUiTone, number> = {
  bad: 0,
  warn: 1,
  good: 2,
  neutral: 3,
};

/** The badges there's room for, the most urgent first, and the ones left out. */
export function splitBadges(
  badges: readonly ModThreadBadgeContribution[],
  max: number,
): {
  shown: ModThreadBadgeContribution[];
  hidden: ModThreadBadgeContribution[];
} {
  if (badges.length <= max) return {shown: [...badges], hidden: []};

  const rank = (b: ModThreadBadgeContribution) => URGENCY[b.tone ?? 'neutral'];
  const sorted = [...badges].sort((a, b) => rank(a) - rank(b));

  return {shown: sorted.slice(0, max), hidden: sorted.slice(max)};
}

/** An error from a mod, saying which mod it's from so it doesn't read as the app's own. */
export function modErrorText(
  modName: string,
  label: string,
  message: string,
): string {
  if (!message) return `${modName}: "${label}" didn't work`;

  return message.startsWith(`${modName} `) ? message : `${modName}: ${message}`;
}
