import type {NavRegion} from './contexts';

export type Direction = 'left' | 'down' | 'up' | 'right';

/** Which regions are on screen to move to; the panel by where it's docked. */
export interface NavLayout {
  sidebar: boolean;
  composer: boolean;
  panel: 'right' | 'bottom' | null;
}

/**
 * The region next to `from` in a direction, or null at the window's edge. The sidebar is on the left, the composer
 * under the transcript, and the panel on the right or along the bottom.
 */
export function neighbour(
  from: NavRegion,
  direction: Direction,
  layout: NavLayout,
): NavRegion | null {
  const sidebar = layout.sidebar ? 'sidebar' : null;
  const composer = layout.composer ? 'composer' : null;
  const right = layout.panel === 'right' ? 'panel' : null;
  const bottom = layout.panel === 'bottom' ? 'panel' : null;

  const map: Record<NavRegion, Partial<Record<Direction, NavRegion | null>>> = {
    sidebar: {right: 'transcript'},
    transcript: {left: sidebar, right, down: composer ?? bottom},
    composer: {left: sidebar, right, up: 'transcript', down: bottom},
    panel: bottom
      ? {left: sidebar, up: composer ?? 'transcript'}
      : {left: 'transcript'},
  };

  return map[from][direction] ?? null;
}
