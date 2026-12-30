import {Code2Icon, type LucideIcon, SlidersHorizontalIcon} from 'lucide-react';

import {lucideIcon} from '../../lib/lucide-icons';

/** Names that drew something other than the Lucide icon of that name before any Lucide name worked; kept as they were. */
const MOD_ICON_ALIASES: Record<string, LucideIcon> = {
  code: Code2Icon,
  sliders: SlidersHorizontalIcon,
};

/** A mod's own icon by name: its older aliases first, then any Lucide name. */
export function namedModIcon(name: string): LucideIcon | undefined {
  const key = name.trim().toLowerCase();

  return Object.hasOwn(MOD_ICON_ALIASES, key)
    ? MOD_ICON_ALIASES[key]
    : lucideIcon(key);
}

/**
 * The icon the user picked for a mod, panel, page or pill: always a Lucide name, drawn as the picker showed it, without
 * the aliases kept for mods' own icons. Undefined when they picked none, or a name Lucide no longer has.
 */
export function pickedIcon(item: {
  customIcon?: string;
}): LucideIcon | undefined {
  return item.customIcon ? lucideIcon(item.customIcon) : undefined;
}
