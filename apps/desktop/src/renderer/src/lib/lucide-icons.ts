import {
  LUCIDE_ICON_ALIASES,
  LUCIDE_ICON_NAMES,
} from '@n8n-werk/protocol/host-api/icons';
import {icons, type LucideIcon} from 'lucide-react';

/** A kebab-case Lucide name as lucide-react's export name: `arrow-down-0-1` is `ArrowDown01`. */
const toPascal = (name: string): string =>
  name
    .split('-')
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');

const byPascal = icons as Partial<Record<string, LucideIcon>>;

/** Every name, today's and older ones (so an icon saved before Lucide renamed it still draws), to its icon. */
const BY_NAME: Partial<Record<string, LucideIcon>> = Object.fromEntries([
  ...LUCIDE_ICON_NAMES.map(name => [name, byPascal[toPascal(name)]]),
  ...Object.entries(LUCIDE_ICON_ALIASES).map(([alias, name]) => [
    alias,
    name && byPascal[toPascal(name)],
  ]),
]);

/**
 * The Lucide icon with this kebab-case name, today's or an older one (any case, trimmed), or undefined when there is
 * none. Takes anything, since a view or mod can send a number or null where a name belongs.
 */
export function lucideIcon(name: unknown): LucideIcon | undefined {
  if (typeof name !== 'string' || !name) return undefined;
  const key = name.trim().toLowerCase();

  return Object.hasOwn(BY_NAME, key) ? BY_NAME[key] : undefined;
}
