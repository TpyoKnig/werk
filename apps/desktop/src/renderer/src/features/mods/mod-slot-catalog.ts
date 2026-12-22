import type {ModUiSnapshot, ModView} from '@n8n-werk/protocol/host-api/mods';

export type ModSlotCategory =
  | 'surfaces'
  | 'pills'
  | 'thread'
  | 'menus'
  | 'runtime';

export type ModSlotFilter = 'all' | ModSlotCategory;

export type ModMapSurfaceId =
  | 'window'
  | 'palette'
  | 'board'
  | 'bots'
  | 'runtime';

export interface ModSlotEntry {
  readonly id: string;
  readonly label: string;
  readonly shortLabel: string;
  readonly category: ModSlotCategory;
  readonly kind: 'ui' | 'runtime';
  readonly primaryView: ModMapSurfaceId;
  readonly views: readonly ModMapSurfaceId[];
  readonly description: string;
  readonly locationHint: string;
  readonly apiBadge: string;
  readonly meta: string;
  readonly promptHint: string;
}

export const MOD_MAP_SURFACES: readonly {
  readonly id: ModMapSurfaceId;
  readonly label: string;
}[] = [
  {id: 'window', label: 'App window'},
  {id: 'palette', label: 'Command Palette'},
  {id: 'board', label: 'Board & Cmd+T'},
  {id: 'bots', label: 'Bots'},
  {id: 'runtime', label: 'Host runtime'},
];

export const MOD_SLOT_CATEGORIES: readonly {
  readonly id: ModSlotCategory;
  readonly label: string;
}[] = [
  {id: 'surfaces', label: 'Panels & pages'},
  {id: 'pills', label: 'Pills'},
  {id: 'thread', label: 'Thread'},
  {id: 'menus', label: 'Menus'},
  {id: 'runtime', label: 'Hooks & APIs'},
];

export const MOD_SLOT_ENTRIES: readonly ModSlotEntry[] = [
  {
    id: 'rail-page',
    label: 'App Rail page',
    shortLabel: 'Rail page',
    category: 'surfaces',
    kind: 'ui',
    primaryView: 'window',
    views: ['window', 'palette'],
    description:
      'Full-screen page in the left icon rail and searchable in Cmd+K.',
    locationHint: 'Left rail',
    apiBadge: 'registerRailPage',
    meta: 'Up to 5 per mod',
    promptHint: 'Add a full-screen App Rail page that shows…',
  },
  {
    id: 'panel-tab',
    label: 'Dockable panel tab',
    shortLabel: 'Panel tab',
    category: 'surfaces',
    kind: 'ui',
    primaryView: 'window',
    views: ['window', 'palette', 'board'],
    description:
      'Tab beside Changes & Terminal, dockable right or bottom, also in Cmd+T.',
    locationHint: 'Right · Bottom',
    apiBadge: 'registerPanel',
    meta: 'Up to 10 per mod',
    promptHint: 'Add a dockable panel tab that displays…',
  },
  {
    id: 'browser-tab',
    label: 'Signed-in browser tab',
    shortLabel: 'Browser tab',
    category: 'surfaces',
    kind: 'ui',
    primaryView: 'window',
    views: ['window'],
    description:
      'Open or focus a localhost tool inside the thread’s built-in browser.',
    locationHint: 'Thread tab',
    apiBadge: 'openBrowserTab',
    meta: 'Permission: browser.open',
    promptHint: 'Open my local dev tool in the thread browser tab when…',
  },
  {
    id: 'windowbar-pill',
    label: 'Window bar pill',
    shortLabel: 'Windowbar',
    category: 'pills',
    kind: 'ui',
    primaryView: 'window',
    views: ['window'],
    description:
      'Compact status chip in the top window bar across every workspace.',
    locationHint: 'Top bar',
    apiBadge: 'pill · windowbar',
    meta: 'Up to 3 per mod',
    promptHint: 'Add a window bar status pill that shows…',
  },
  {
    id: 'sidebar-pill',
    label: 'Sidebar footer pill',
    shortLabel: 'Sidebar footer',
    category: 'pills',
    kind: 'ui',
    primaryView: 'window',
    views: ['window'],
    description: 'Compact status chip anchored above the sidebar footer.',
    locationHint: 'Sidebar footer',
    apiBadge: 'pill · sidebar-footer',
    meta: 'Up to 3 per mod',
    promptHint: 'Add a sidebar footer status pill that tracks…',
  },
  {
    id: 'composer-pill',
    label: 'Composer pill',
    shortLabel: 'Composer pill',
    category: 'pills',
    kind: 'ui',
    primaryView: 'window',
    views: ['window'],
    description:
      'Compact status chip inside the message composer controls bar.',
    locationHint: 'Composer',
    apiBadge: 'pill · composer',
    meta: 'Up to 3 per mod',
    promptHint: 'Add a composer status pill that shows…',
  },
  {
    id: 'bots-pill',
    label: 'Bots overview pill',
    shortLabel: 'Bots pill',
    category: 'pills',
    kind: 'ui',
    primaryView: 'bots',
    views: ['bots'],
    description:
      'Status chip on the Bots overview page, right under the header.',
    locationHint: 'Bots page',
    apiBadge: 'pill · bots',
    meta: 'Up to 3 per mod',
    promptHint: 'Add a Bots overview status pill that reports…',
  },
  {
    id: 'composer-banner',
    label: 'Composer banner',
    shortLabel: 'Composer banner',
    category: 'thread',
    kind: 'ui',
    primaryView: 'window',
    views: ['window'],
    description:
      'Attention bar above the message box with an optional action button.',
    locationHint: 'Above composer',
    apiBadge: 'setComposerBanner',
    meta: 'Up to 20 per mod',
    promptHint: 'Show a composer banner above the message box when…',
  },
  {
    id: 'thread-badge',
    label: 'Thread badge',
    shortLabel: 'Badge',
    category: 'thread',
    kind: 'ui',
    primaryView: 'window',
    views: ['window', 'board'],
    description:
      'Short status tag on a thread’s sidebar row and its Board card.',
    locationHint: 'Sidebar · Board',
    apiBadge: 'setThreadBadge',
    meta: 'Up to 3 per thread',
    promptHint: 'Add a thread badge on sidebar rows and board cards when…',
  },
  {
    id: 'workspace-menu',
    label: 'Workspace ••• menu',
    shortLabel: '•••',
    category: 'menus',
    kind: 'ui',
    primaryView: 'window',
    views: ['window'],
    description: 'Action in a workspace’s ••• menu in the sidebar.',
    locationHint: 'Workspace menu',
    apiBadge: 'registerWorkspaceMenu',
    meta: 'Up to 10 per mod',
    promptHint: 'Add a workspace ••• menu action that…',
  },
  {
    id: 'thread-menu',
    label: 'Thread context menu',
    shortLabel: 'Menu',
    category: 'menus',
    kind: 'ui',
    primaryView: 'window',
    views: ['window'],
    description: 'Action in a thread’s right-click menu in the sidebar.',
    locationHint: 'Thread menu',
    apiBadge: 'registerThreadMenu',
    meta: 'Up to 10 per mod',
    promptHint: 'Add a thread right-click menu action that…',
  },
  {
    id: 'sc-menu',
    label: 'Source Control menu',
    shortLabel: '•••',
    category: 'menus',
    kind: 'ui',
    primaryView: 'window',
    views: ['window'],
    description: 'Action in the menu beside Commit in Source Control.',
    locationHint: 'Source Control',
    apiBadge: 'registerSourceControlMenu',
    meta: 'Up to 10 per mod',
    promptHint: 'Add a Source Control menu action beside Commit that…',
  },
  {
    id: 'command',
    label: 'Command Palette',
    shortLabel: 'Cmd+K',
    category: 'menus',
    kind: 'ui',
    primaryView: 'palette',
    views: ['palette'],
    description: 'Searchable command in Cmd+K under Mods or a custom group.',
    locationHint: 'Command Palette',
    apiBadge: 'registerCommand',
    meta: 'Up to 50 per mod',
    promptHint: 'Add a Cmd+K command that…',
  },
  {
    id: 'thread-hooks',
    label: 'Thread & turn hooks',
    shortLabel: 'Thread hooks',
    category: 'runtime',
    kind: 'runtime',
    primaryView: 'runtime',
    views: ['runtime'],
    description:
      'React to live thread events and completed turns in the background.',
    locationHint: 'host.ts',
    apiBadge: 'onThreadEvent · onTurnFinished',
    meta: 'Permission: threads.events',
    promptHint: 'Listen for finished turns and automatically…',
  },
  {
    id: 'thread-actions',
    label: 'Approvals, messages & files',
    shortLabel: 'Thread I/O',
    category: 'runtime',
    kind: 'runtime',
    primaryView: 'runtime',
    views: ['runtime'],
    description:
      'Deliver messages into threads, answer approvals, and handle attachments.',
    locationHint: 'host.ts',
    apiBadge:
      'ctx.bots.deliver() · ctx.threads.respondApproval() · ctx.threads.saveAttachment()',
    meta: 'Permissions: threads.*',
    promptHint:
      'Create a mod that delivers messages or handles approvals when…',
  },
  {
    id: 'bot-hooks',
    label: 'Bot events & prompt extension',
    shortLabel: 'Bot hooks',
    category: 'runtime',
    kind: 'runtime',
    primaryView: 'bots',
    views: ['bots', 'runtime'],
    description:
      'Watch bot activity and inject instructions so bots can call your mod.',
    locationHint: 'Bots · host.ts',
    apiBadge: 'onBotEvent · extendBotPrompt',
    meta: 'Permissions: bots.*',
    promptHint: 'Extend bots with instructions and RPC tools so they can…',
  },
  {
    id: 'rpc-events',
    label: 'RPC & live push events',
    shortLabel: 'RPC & emit',
    category: 'runtime',
    kind: 'runtime',
    primaryView: 'runtime',
    views: ['runtime', 'bots'],
    description:
      'Expose typed methods to panels, threads, and bots, and push live updates.',
    locationHint: 'host.ts',
    apiBadge: 'rpc.handle · emit',
    meta: 'Always available',
    promptHint: 'Expose an RPC method and live event stream for…',
  },
  {
    id: 'workspace-read',
    label: 'Workspace read',
    shortLabel: 'Workspaces',
    category: 'runtime',
    kind: 'runtime',
    primaryView: 'runtime',
    views: ['runtime'],
    description:
      'Read open workspaces, folder paths, and git context from host.ts.',
    locationHint: 'host.ts',
    apiBadge: 'ctx.workspace.projects() · ctx.workspace.threads()',
    meta: 'Permission: workspace.read',
    promptHint: 'Inspect my workspaces and branches to…',
  },
  {
    id: 'storage-secrets',
    label: 'Storage, secrets & network',
    shortLabel: 'Storage & secrets',
    category: 'runtime',
    kind: 'runtime',
    primaryView: 'runtime',
    views: ['runtime'],
    description:
      'Persist state on disk, store encrypted API keys in Settings, and call APIs.',
    locationHint: 'host.ts',
    apiBadge: 'storage · secrets · network',
    meta: 'Permission: network · Encrypted secrets',
    promptHint: 'Store configuration and an encrypted API token to sync with…',
  },
];

export const MOD_SLOT_BY_ID: ReadonlyMap<string, ModSlotEntry> = new Map(
  MOD_SLOT_ENTRIES.map(s => [s.id, s]),
);

export interface ModSlotOccupancy {
  /** Unique mod ids contributing to each slot id. */
  bySlot: ReadonlyMap<string, readonly ModView[]>;
  /** Slot ids used by each mod id. */
  byMod: ReadonlyMap<string, readonly string[]>;
  /** Number of active mods per slot id (only slots with >= 1 mod). */
  counts: ReadonlyMap<string, number>;
}

/**
 * Maps currently active mods and live UI contributions onto the 19 mod slots
 * and host runtime capabilities.
 */
const PILL_SLOT_IDS: Record<string, string> = {
  windowbar: 'windowbar-pill',
  'sidebar-footer': 'sidebar-pill',
  composer: 'composer-pill',
  bots: 'bots-pill',
};

function addSnapshotSlots(
  snapshot: ModUiSnapshot,
  add: (slotId: string, modId: string) => void,
): void {
  for (const p of snapshot.railPages) add('rail-page', p.modId);
  for (const p of snapshot.panels) add('panel-tab', p.modId);

  for (const modId of snapshot.browserOpenModIds ?? []) {
    add('browser-tab', modId);
  }

  for (const pill of snapshot.statusPills) {
    const slotId = PILL_SLOT_IDS[pill.slot];

    if (slotId) add(slotId, pill.modId);
  }

  for (const b of snapshot.composerBanners) add('composer-banner', b.modId);
  for (const b of snapshot.threadBadges) add('thread-badge', b.modId);
  for (const m of snapshot.workspaceMenus) add('workspace-menu', m.modId);
  for (const m of snapshot.threadMenus) add('thread-menu', m.modId);
  for (const m of snapshot.sourceControlMenus) add('sc-menu', m.modId);
  for (const c of snapshot.commands) add('command', c.modId);
}

function addModPermissionSlots(
  mod: ModView,
  add: (slotId: string, modId: string) => void,
): void {
  if (!mod.enabled || mod.status !== 'active') return;

  const perms = new Set(mod.permissions);

  if (perms.has('browser.open')) add('browser-tab', mod.id);
  if (perms.has('threads.events')) add('thread-hooks', mod.id);

  if (
    perms.has('threads.deliver') ||
    perms.has('threads.approvals') ||
    perms.has('threads.attachments')
  ) {
    add('thread-actions', mod.id);
  }

  if (
    perms.has('bots.read') ||
    perms.has('bots.events') ||
    perms.has('bots.prompt')
  ) {
    add('bot-hooks', mod.id);
  }

  if (perms.has('workspace.read')) add('workspace-read', mod.id);
  if (mod.rpcMethods.length > 0) add('rpc-events', mod.id);

  if (mod.secrets.length > 0 || perms.has('network')) {
    add('storage-secrets', mod.id);
  }
}

export function computeModSlotOccupancy(
  mods: readonly ModView[],
  snapshot: ModUiSnapshot,
  paused: boolean,
): ModSlotOccupancy {
  if (paused) {
    return {bySlot: new Map(), byMod: new Map(), counts: new Map()};
  }

  const modById = new Map<string, ModView>(mods.map(m => [m.id, m]));
  const bySlotSets = new Map<string, Set<string>>();
  const byModSets = new Map<string, Set<string>>();

  const add = (slotId: string, modId: string): void => {
    const mod = modById.get(modId);

    if (!mod || !mod.enabled || mod.status !== 'active') return;

    const slotSet = bySlotSets.get(slotId) ?? new Set<string>();
    slotSet.add(modId);
    bySlotSets.set(slotId, slotSet);

    const modSet = byModSets.get(modId) ?? new Set<string>();
    modSet.add(slotId);
    byModSets.set(modId, modSet);
  };

  addSnapshotSlots(snapshot, add);

  for (const mod of mods) {
    addModPermissionSlots(mod, add);
  }

  const bySlot = new Map<string, readonly ModView[]>();
  const counts = new Map<string, number>();

  for (const [slotId, ids] of bySlotSets) {
    const list = Array.from(ids)
      .map(id => modById.get(id))
      .filter((m): m is ModView => Boolean(m));

    if (list.length > 0) {
      bySlot.set(slotId, list);
      counts.set(slotId, list.length);
    }
  }

  const byMod = new Map<string, readonly string[]>();

  for (const [modId, slotIds] of byModSets) {
    byMod.set(modId, Array.from(slotIds));
  }

  return {bySlot, byMod, counts};
}
