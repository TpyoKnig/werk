import type {NavRegion} from './contexts';

export type Direction = 'left' | 'down' | 'up' | 'right';

/** Which regions are on screen to move to; the panel by where it's docked. */
export interface NavLayout {
  sidebar: boolean;
  composer: boolean;
  panel: 'right' | 'left' | 'bottom' | null;
}

/**
 * The region next to `from` in a direction, or null at the window's edge. The sidebar is on the left, the composer
 * under the transcript, and the panel on the right, between the sidebar and the page, or along the bottom.
 */
export function neighbour(
  from: NavRegion,
  direction: Direction,
  layout: NavLayout,
): NavRegion | null {
  const sidebar = layout.sidebar ? 'sidebar' : null;
  const composer = layout.composer ? 'composer' : null;
  const right = layout.panel === 'right' ? 'panel' : null;
  const left = layout.panel === 'left' ? 'panel' : null;
  const bottom = layout.panel === 'bottom' ? 'panel' : null;
  // What's just left of the page: a panel docked there, else the sidebar.
  const beforePage = left ?? sidebar;

  const panel: Record<
    NonNullable<NavLayout['panel']>,
    Partial<Record<Direction, NavRegion | null>>
  > = {
    right: {left: 'transcript'},
    left: {left: sidebar, right: 'transcript'},
    bottom: {left: sidebar, up: composer ?? 'transcript'},
  };

  const map: Record<NavRegion, Partial<Record<Direction, NavRegion | null>>> = {
    sidebar: {right: left ?? 'transcript'},
    transcript: {left: beforePage, right, down: composer ?? bottom},
    composer: {left: beforePage, right, up: 'transcript', down: bottom},
    panel: layout.panel ? panel[layout.panel] : {},
  };

  return map[from][direction] ?? null;
}
