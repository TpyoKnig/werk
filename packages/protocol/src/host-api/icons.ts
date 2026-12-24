import {LUCIDE_ICON_ALIASES, LUCIDE_ICON_NAMES} from './lucide-icon-names.ts';

export {LUCIDE_ICON_ALIASES, LUCIDE_ICON_NAMES};
export type LucideIconName = (typeof LUCIDE_ICON_NAMES)[number];

const NAMES = new Set<string>(LUCIDE_ICON_NAMES);

/**
 * The Lucide icon a kebab-case name means today: the name itself, or the icon an older name now points to (`home` is
 * `house`); undefined when Lucide has no such name. See lucide.dev/icons.
 */
export function lucideIconName(name: string): LucideIconName | undefined {
  if (NAMES.has(name)) return name as LucideIconName;

  return Object.hasOwn(LUCIDE_ICON_ALIASES, name)
    ? LUCIDE_ICON_ALIASES[name]
    : undefined;
}

/** Whether `name` is a Lucide icon's kebab-case name, today's or an older one, e.g. `git-branch` or `home`. */
export function isLucideIconName(name: string): boolean {
  return lucideIconName(name) !== undefined;
}
