import {
  DEFAULT_MOD_PANEL_SURFACES,
  type ModPanelContribution,
  type ModPanelSurface,
} from '@n8n-werk/protocol/host-api/mods';

import {
  PAGE_MIN_WIDTH,
  SIDEBAR_MIN_WIDTH,
  useSidebarWidth,
} from '../features/sidebar/use-sidebar-width';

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

export function isModPanelTab(tab: string): tab is ModPanelTab {
  return tab.startsWith('mod:');
}

const panelSurfaces = (
  panel: Pick<ModPanelContribution, 'surfaces'>,
): readonly ModPanelSurface[] => panel.surfaces ?? DEFAULT_MOD_PANEL_SURFACES;

/**
 * Which conversation's panel opens a mod panel: the open one's when it shows there, else one it does show in, ready for
 * when the user gets there (a mod can open a thread and its panel at once, before the thread is in front).
 */
export const modPanelSurface = (
  panel: Pick<ModPanelContribution, 'surfaces'> | undefined,
  open: ModPanelSurface,
): ModPanelSurface => {
  if (!panel) return open;
  const surfaces = panelSurfaces(panel);

  return surfaces.includes(open) ? open : (surfaces[0] ?? open);
};

/** The mod tabs beside a conversation: panels that opted into its kind and whose `when` holds. */
const conversationModTabs = (
  modPanels: readonly ModPanelContribution[],
  surface: ModPanelSurface,
  hasGit: boolean,
  threadOpen: boolean,
): ModPanelTab[] =>
  modPanels
    .filter(p => {
      if (p.railPage || !panelSurfaces(p).includes(surface)) return false;
      if (p.when === 'git') return hasGit;
      if (p.when === 'thread') return threadOpen;

      return true;
    })
    .map(p => modPanelTabId(p.modId, p.id));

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
  activeRailPage?: {modId: string; id: string} | null,
): readonly PanelTab[] => {
  if (activeRailPage) {
    return modPanels
      .filter(p => {
        if (
          p.railPage !== activeRailPage.id ||
          p.modId !== activeRailPage.modId
        ) {
          return false;
        }

        if (p.when === 'git') return hasGit;
        if (p.when === 'thread') return schedules;

        return true;
      })
      .map(p => modPanelTabId(p.modId, p.id));
  }

  const modTabs = conversationModTabs(modPanels, 'thread', hasGit, schedules);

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

  return modTabs.length === 0 ? base : [...base, ...modTabs];
};

/** The active tab to show, falling back to `files` when the stored tab isn't available in this workspace. */
export const resolvePanelTab = (
  tab: PanelTab,
  tabs: readonly PanelTab[],
): PanelTab => (tabs.includes(tab) ? tab : (tabs[0] ?? 'files'));

/** The right panel's own tabs in a bot's conversation, before the ones mods add. */
export const BOT_PANEL_TABS = ['requests', 'folders'] as const;
export type BuiltInBotPanelTab = (typeof BOT_PANEL_TABS)[number];
export type BotPanelTab = BuiltInBotPanelTab | ModPanelTab;

export const isBotPanelTab = (value: unknown): value is BotPanelTab =>
  typeof value === 'string' &&
  (BOT_PANEL_TABS.some(t => t === value) || isModPanelTab(value));

/** The right panel's tabs in a bot's conversation: its own, then the mod panels that opted into bot chats. */
export const visibleBotPanelTabs = (
  hasGit: boolean,
  modPanels: readonly ModPanelContribution[] = [],
): readonly BotPanelTab[] => {
  const modTabs = conversationModTabs(modPanels, 'bot', hasGit, true);

  return modTabs.length === 0
    ? BOT_PANEL_TABS
    : [...BOT_PANEL_TABS, ...modTabs];
};

/** The bot tab to show, falling back to Requests when the stored one is gone (its mod was turned off). */
export const resolveBotPanelTab = (
  tab: BotPanelTab,
  tabs: readonly BotPanelTab[],
): BotPanelTab => (tabs.includes(tab) ? tab : 'requests');

/** Why the panel in front can't show a tab, as a sentence for the user; null when it can. */
export const whyNoPanelTab = (
  tab: string,
  tabs: readonly (PanelTab | BotPanelTab)[],
): string | null => {
  if (tabs.some(t => t === tab)) return null;
  const has = tabs.filter(t => !isModPanelTab(t));

  return has.length > 0
    ? `This panel has no ${tab} tab. It has ${has.join(', ')}.`
    : `This panel has no ${tab} tab.`;
};

/** Where the panel's tabs sit: across the top of the panel, or in a strip down its right edge. */
export const BAR_POSITIONS = ['top', 'side'] as const;
export type BarPosition = (typeof BAR_POSITIONS)[number];

/**
 * Where the panel sits: on the page's right, on its left (between the sidebar and the page), or across its bottom (for
 * tall, narrow windows such as a vertical monitor).
 */
export const PANEL_DOCKS = ['right', 'left', 'bottom'] as const;
export type PanelDock = (typeof PANEL_DOCKS)[number];

/**
 * Where to draw the panel: where the user put it, but across the bottom while the window has no room for it beside the
 * sidebar and a readable page (a tablet, an unfolded phone). The user's choice is kept for when there's room again.
 */
export const fitPanelDock = (
  dock: PanelDock,
  windowWidth: number,
  leftWidth: number,
): PanelDock =>
  windowWidth - leftWidth < PAGE_MIN_WIDTH + SIDEBAR_MIN_WIDTH
    ? 'bottom'
    : dock;

/** A side-docked panel's width to draw: the stored width, narrowed so the page beside it keeps room. */
export const fitPanelWidth = (
  width: number,
  windowWidth: number,
  leftWidth: number,
): number =>
  Math.max(
    SIDEBAR_MIN_WIDTH,
    Math.min(width, windowWidth - leftWidth - PAGE_MIN_WIDTH),
  );

/**
 * Raises a side-docked panel's drawn width to `minWidth` (for wider inspectors like todos or mods), capped so the
 * page beside it still keeps `PAGE_MIN_WIDTH`.
 */
export const fitMinPanelWidth = (
  drawnWidth: number,
  minWidth: number,
  windowWidth: number,
  leftWidth: number,
): number =>
  Math.max(
    drawnWidth,
    Math.min(minWidth, windowWidth - leftWidth - PAGE_MIN_WIDTH),
  );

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
