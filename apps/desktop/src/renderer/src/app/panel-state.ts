import type {ModPanelContribution} from '@n8n-werk/protocol/host-api/mods';

import {useSidebarWidth} from '../features/sidebar/use-sidebar-width';

export const PANEL_TABS = [
  'changes',
  'issue',
  'pulls',
  'files',
  'agents',
  'ports',
  'scripts',
  'schedules',
] as const;
export type BuiltInPanelTab = (typeof PANEL_TABS)[number];
export type ModPanelTab = `mod:${string}:${string}`;
export type PanelTab = BuiltInPanelTab | ModPanelTab;

export function modPanelTabId(modId: string, panelId: string): ModPanelTab {
  return `mod:${modId}:${panelId}`;
}

export function isModPanelTab(tab: PanelTab): tab is ModPanelTab {
  return tab.startsWith('mod:');
}

const GIT_ONLY: readonly BuiltInPanelTab[] = ['changes', 'ports'];

/** Each combination's list, made once, so the panel's memoized parts keep the same tabs between renders. */
const shownTabs = new Map<string, readonly PanelTab[]>();

/**
 * The right panel's tabs for a workspace: Source Control and Ports only appear when the workspace has git, Schedules
 * only while a thread that can have schedules (not a bot's conversation) is open, and Issue only while the open thread
 * is linked to an issue.
 */
export const visiblePanelTabs = (
  hasGit: boolean,
  schedules = false,
  issue = false,
  modPanels: readonly ModPanelContribution[] = [],
  pulls = false,
): readonly PanelTab[] => {
  const matchingMods = modPanels.filter(p => {
    if (p.when === 'git') return hasGit;
    if (p.when === 'thread') return schedules;

    return true;
  });

  const key = `${hasGit}:${schedules}:${issue}:${pulls}`;
  let base = shownTabs.get(key);

  if (!base) {
    base = PANEL_TABS.filter(
      t =>
        (hasGit || !GIT_ONLY.includes(t)) &&
        (pulls || t !== 'pulls') &&
        (schedules || t !== 'schedules') &&
        (issue || t !== 'issue'),
    );

    shownTabs.set(key, base);
  }

  if (matchingMods.length === 0) return base;

  return [...base, ...matchingMods.map(p => modPanelTabId(p.modId, p.id))];
};

/** The active tab to show, falling back to `files` when the stored tab isn't available in this workspace. */
export const resolvePanelTab = (
  tab: PanelTab,
  tabs: readonly PanelTab[],
): PanelTab => (tabs.includes(tab) ? tab : 'files');

/** The right panel's tabs in a bot's conversation. */
export const BOT_PANEL_TABS = ['requests', 'folders'] as const;
export type BotPanelTab = (typeof BOT_PANEL_TABS)[number];

/** Where the panel's tabs sit: across the top of the panel, or in a strip down its right edge. */
export const BAR_POSITIONS = ['top', 'side'] as const;
export type BarPosition = (typeof BAR_POSITIONS)[number];

/** Where the panel sits: on the page's right, or across its bottom (for tall, narrow windows such as a vertical monitor). */
export const PANEL_DOCKS = ['right', 'bottom'] as const;
export type PanelDock = (typeof PANEL_DOCKS)[number];

/** The panel's width, kept across launches, with the same limits as the left sidebar. */
export const usePanelWidth = () => useSidebarWidth({key: 'rokura.panel.width'});

/** The bottom panel's height limits; its default is the shortest. */
export const PANEL_MIN_HEIGHT = 240;
export const PANEL_MAX_HEIGHT = 1200;

/** The narrowest the panes above a bottom panel get before the panel gives way. */
export const PANES_MIN_HEIGHT = 200;

/** The bottom panel's height, kept apart from its width on the right, so switching back and forth keeps both. */
export const usePanelHeight = (): ReturnType<typeof useSidebarWidth> =>
  useSidebarWidth({
    key: 'rokura.panel.height',
    min: PANEL_MIN_HEIGHT,
    max: PANEL_MAX_HEIGHT,
  });

/** The bottom panel's height to draw: the stored height, lowered so the panes above it keep room in `areaHeight`. */
export const fitPanelHeight = (height: number, areaHeight: number): number =>
  Math.max(PANEL_MIN_HEIGHT, Math.min(height, areaHeight - PANES_MIN_HEIGHT));
