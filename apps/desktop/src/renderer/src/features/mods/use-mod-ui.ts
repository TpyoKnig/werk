import type {
  ModEventPayload,
  ModUiSnapshot,
} from '@n8n-werk/protocol/host-api/mods';
import {
  ActivityIcon,
  BellIcon,
  BlocksIcon,
  BotIcon,
  BugIcon,
  CircleCheckIcon,
  ClockIcon,
  Code2Icon,
  CpuIcon,
  DatabaseIcon,
  FlagIcon,
  FolderIcon,
  GaugeIcon,
  GitBranchIcon,
  GitPullRequestIcon,
  GlobeIcon,
  InboxIcon,
  LayersIcon,
  LayoutGridIcon,
  LifeBuoyIcon,
  LinkIcon,
  type LucideIcon,
  MessageSquareIcon,
  PlayIcon,
  RadioIcon,
  RocketIcon,
  ServerIcon,
  ShieldIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  TerminalIcon,
  TicketIcon,
  WrenchIcon,
  ZapIcon,
} from 'lucide-react';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import {host} from '@/lib/host';

import {keepDismissed} from './mod-banner';

export const EMPTY_MOD_UI: ModUiSnapshot = {
  panels: [],
  railPages: [],
  commands: [],
  threadBadges: [],
  threadMenus: [],
  workspaceMenus: [],
  sourceControlMenus: [],
  statusPills: [],
  composerBanners: [],
};

const NONE_DISMISSED: ReadonlySet<string> = new Set();

const MOD_ICONS: Record<string, LucideIcon> = {
  activity: ActivityIcon,
  bell: BellIcon,
  blocks: BlocksIcon,
  bot: BotIcon,
  bug: BugIcon,
  'circle-check': CircleCheckIcon,
  clock: ClockIcon,
  code: Code2Icon,
  cpu: CpuIcon,
  database: DatabaseIcon,
  flag: FlagIcon,
  folder: FolderIcon,
  gauge: GaugeIcon,
  'git-branch': GitBranchIcon,
  'git-pull-request': GitPullRequestIcon,
  globe: GlobeIcon,
  inbox: InboxIcon,
  layers: LayersIcon,
  'layout-grid': LayoutGridIcon,
  'life-buoy': LifeBuoyIcon,
  link: LinkIcon,
  'message-square': MessageSquareIcon,
  play: PlayIcon,
  radio: RadioIcon,
  rocket: RocketIcon,
  server: ServerIcon,
  shield: ShieldIcon,
  sliders: SlidersHorizontalIcon,
  sparkles: SparklesIcon,
  terminal: TerminalIcon,
  ticket: TicketIcon,
  wrench: WrenchIcon,
  zap: ZapIcon,
};

export interface ModUiContextValue {
  openBrowserTab?: (
    threadId: string | undefined,
    url: unknown,
  ) => Promise<void>;
  snapshot: ModUiSnapshot;
  /** True once the initial modsUiList() call has resolved. */
  loaded: boolean;
  /** Bumps when a mod starts or is reloaded, or its slots change, so open slots draw again. */
  revision: number;
  /** Subscribe to live `ctx.emit(event, data)` pushes for a specific mod. */
  subscribeEvent: (
    modId: string,
    fn: (payload: ModEventPayload) => void,
  ) => () => void;
  refresh: () => Promise<void>;
  /** Composer banners the user closed, by `bannerKey`, until their message changes. */
  dismissedBanners: ReadonlySet<string>;
  dismissBanner: (key: string) => void;
}

export const ModUiContext = createContext<ModUiContextValue>({
  snapshot: EMPTY_MOD_UI,
  loaded: false,
  revision: 0,
  subscribeEvent: () => () => {},
  refresh: async () => {},
  dismissedBanners: NONE_DISMISSED,
  dismissBanner: () => {},
});

export function useModUiContext(): ModUiContextValue {
  return useContext(ModUiContext);
}

/** Resolves a mod's icon name to a Lucide icon, with developer-focused defaults and `BlocksIcon` fallback. */
export function modIcon(name?: string): LucideIcon {
  if (!name) return BlocksIcon;
  const key = name.trim().toLowerCase();

  return MOD_ICONS[key] ?? BlocksIcon;
}

/** Subscribes to active mod UI contributions and live ctx.emit events from the host. */
export function useModUi(enabled = true): ModUiContextValue {
  const [snapshot, setSnapshot] = useState<ModUiSnapshot>(EMPTY_MOD_UI);
  const [loaded, setLoaded] = useState(false);
  const [revision, setRevision] = useState(0);
  const [dismissedBanners, setDismissedBanners] = useState(NONE_DISMISSED);
  const listenersRef = useRef(
    new Map<string, Set<(payload: ModEventPayload) => void>>(),
  );

  const slotKeyRef = useRef('');

  const slotKey = (snap: ModUiSnapshot) =>
    [
      ...snap.panels.map(p => `p:${p.modId}:${p.id}:${p.title}:${p.version}`),
      ...snap.railPages.map(
        p => `r:${p.modId}:${p.id}:${p.title}:${p.version}`,
      ),
    ].join('|');

  const syncSnapshot = useCallback(
    async (forceBump: boolean) => {
      if (!enabled) return;

      try {
        const next = await host.modsUiList();
        const nextKey = slotKey(next);
        const slotsChanged = nextKey !== slotKeyRef.current;
        slotKeyRef.current = nextKey;
        setSnapshot({...EMPTY_MOD_UI, ...next});
        setDismissedBanners(old =>
          keepDismissed(old, next.composerBanners ?? []),
        );

        setLoaded(true);
        if (forceBump || slotsChanged) setRevision(r => r + 1);
      } catch {
        // Host may not be ready yet; next modsUiChanged event will sync.
      }
    },
    [enabled],
  );

  const refresh = useCallback(() => syncSnapshot(true), [syncSnapshot]);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    void host
      .modsUiList()
      .then(next => {
        if (!active) return;
        slotKeyRef.current = slotKey(next);
        setSnapshot({...EMPTY_MOD_UI, ...next});
        setLoaded(true);
        setRevision(r => r + 1);
      })
      .catch(() => {
        // Host may not be ready yet; next modsUiChanged event will sync.
      });

    const offUi = host.onModsUiChanged(() => {
      void syncSnapshot(false);
    });

    // Not a reason to draw every panel again: this also fires when one fails, which would only fail again.
    const offMods = host.onModsChanged(() => {
      void syncSnapshot(false);
    });

    const offEvt = host.onModEvent(payload => {
      const set = listenersRef.current.get(payload.modId);
      if (!set) return;
      for (const fn of set) fn(payload);
    });

    return () => {
      active = false;
      offUi();
      offMods();
      offEvt();
      setSnapshot(EMPTY_MOD_UI);
      setLoaded(false);
    };
  }, [enabled, syncSnapshot]);

  const subscribeEvent = useCallback(
    (modId: string, fn: (payload: ModEventPayload) => void) => {
      let set = listenersRef.current.get(modId);

      if (!set) {
        set = new Set();
        listenersRef.current.set(modId, set);
      }

      set.add(fn);

      return () => {
        const cur = listenersRef.current.get(modId);
        if (!cur) return;
        cur.delete(fn);
        if (cur.size === 0) listenersRef.current.delete(modId);
      };
    },
    [],
  );

  const dismissBanner = useCallback(
    (key: string) => setDismissedBanners(old => new Set(old).add(key)),
    [],
  );

  return useMemo(
    () => ({
      snapshot: enabled ? snapshot : EMPTY_MOD_UI,
      loaded: enabled ? loaded : true,
      revision: enabled ? revision : 0,
      subscribeEvent,
      refresh,
      dismissedBanners,
      dismissBanner,
    }),
    [
      enabled,
      snapshot,
      loaded,
      revision,
      subscribeEvent,
      refresh,
      dismissedBanners,
      dismissBanner,
    ],
  );
}
