import {isLucideIconName} from './icons.ts';
import type {ProjectColor, ProjectIcon} from './types.ts';

/**
 * The first icon set a project's glyph was picked from, which the renderer draws; ids are stored, so never rename one.
 * Some (`book`, `pen`, `gamepad`) are also Lucide names but keep drawing the icon they always did.
 */
export const PROJECT_GLYPHS = [
  'stack',
  'box',
  'package',
  'rocket',
  'code',
  'terminal',
  'globe',
  'server',
  'database',
  'cloud',
  'cpu',
  'smartphone',
  'layout',
  'bot',
  'brain',
  'sparkles',
  'zap',
  'bug',
  'wrench',
  'puzzle',
  'flask',
  'book',
  'pen',
  'palette',
  'camera',
  'music',
  'gamepad',
  'cart',
  'briefcase',
  'users',
  'target',
  'compass',
  'anchor',
  'lock',
  'heart',
  'star',
  'flame',
  'leaf',
  'feather',
  'gem',
] as const;
export type ProjectGlyphId = (typeof PROJECT_GLYPHS)[number];

const FIRST_GLYPHS = new Set<string>(PROJECT_GLYPHS);

/** Whether `glyph` is a single emoji (a flag or ZWJ sequence counts as one). */
export function isEmojiGlyph(glyph: string): boolean {
  const segments = [
    ...new Intl.Segmenter(undefined, {granularity: 'grapheme'}).segment(glyph),
  ];

  return (
    segments.length === 1 &&
    /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(glyph)
  );
}

/** Whether a project icon can use `glyph`: one of the original ids, any Lucide icon name (kebab-case), or an emoji. */
export function isProjectGlyph(glyph: string): boolean {
  return (
    FIRST_GLYPHS.has(glyph) || isLucideIconName(glyph) || isEmojiGlyph(glyph)
  );
}

/** `stack` is the icon of a project without one, so a random pick is never it. */
const RANDOM_GLYPHS = PROJECT_GLYPHS.filter(g => g !== 'stack');

/** Gray reads as "no icon picked" and white disappears on a light sidebar. */
const RANDOM_COLORS: ProjectColor[] = [
  'red',
  'orange',
  'yellow',
  'lime',
  'green',
  'mint',
  'teal',
  'sky',
  'blue',
  'navy',
  'purple',
  'pink',
  'blush',
  'brown',
];

/** One of the values used least among `used`, at random, so a run of picks spreads over all of them before repeating. */
export function leastUsed<T>(
  values: readonly T[],
  used: readonly unknown[],
  random: () => number,
): T {
  const count = (value: T) => used.filter(u => u === value).length;
  const fewest = Math.min(...values.map(count));
  const pool = values.filter(v => count(v) === fewest);

  return pool[Math.floor(random() * pool.length)] ?? values[0]!;
}

/**
 * An icon for a new project the user didn't pick one for: a random glyph in a random color, preferring those the other
 * projects (`taken`) use least, so projects made together are easy to tell apart.
 */
export function randomProjectIcon(
  taken: readonly (ProjectIcon | undefined)[] = [],
  random: () => number = Math.random,
): ProjectIcon {
  return {
    glyph: leastUsed(
      RANDOM_GLYPHS,
      taken.map(i => i?.glyph),
      random,
    ),
    color: leastUsed(
      RANDOM_COLORS,
      taken.map(i => i?.color),
      random,
    ),
  };
}
