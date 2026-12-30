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
      'Full-screen page in the left icon rail with optional native sidebar, header actions, scoped right panels, and embedded thread.',
    locationHint: 'Left rail',
    apiBadge: 'registerRailPage · leftSidebar · headerActions',
    meta: 'Up to 5 per mod · ViewSpec, UI kit or HTML',
    promptHint:
      'Add a full-screen App Rail page with a native sidebar that shows…',
  },
  {
    id: 'artifact-tab',
    label: 'Thread artefact tab',
    shortLabel: 'Artefact',
    category: 'surfaces',
    kind: 'ui',
    primaryView: 'window',
    views: ['window', 'board'],
    description:
      'Thread-scoped tab in the center strip that splits beside chat and appears in New artefact (Cmd+T).',
    locationHint: 'Thread tab · Cmd+T',
    apiBadge: 'registerArtifact',
    meta: 'Up to 10 per mod · Splits with chat',
    promptHint: 'Add a thread artefact tab that opens beside chat to inspect…',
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
      'Tab beside Changes & Terminal, dockable right, bottom, or scoped to a rail page; also in Cmd+T.',
    locationHint: 'Right · Bottom · Rail',
    apiBadge: 'registerPanel',
    meta: 'Up to 10 per mod · ViewSpec, UI kit or HTML',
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
    id: 'ui-prompts',
    label: 'Prompts, pickers & toasts',
    shortLabel: 'Prompts & toasts',
    category: 'thread',
    kind: 'ui',
    primaryView: 'window',
    views: ['window'],
    description:
      'Ask the user with native confirm, text, or picker dialogs, show toast notices, or navigate.',
    locationHint: 'Dialog · Toast',
    apiBadge: 'ctx.ui.confirm · input · pick · notify',
    meta: 'Permission: ui.slots',
    promptHint: 'Ask the user to pick an option in a native dialog before…',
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
    id: 'worktree-menu',
    label: 'Worktree ••• menu',
    shortLabel: '•••',
    category: 'menus',
    kind: 'ui',
    primaryView: 'window',
    views: ['window'],
    description: 'Action in a local worktree’s ••• menu in the sidebar.',
    locationHint: 'Worktree menu',
    apiBadge: 'registerWorktreeMenu',
    meta: 'Up to 10 per mod',
    promptHint: 'Add a worktree ••• menu action that…',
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
    label: 'Thread hooks & prompt context',
    shortLabel: 'Thread hooks',
    category: 'runtime',
    kind: 'runtime',
    primaryView: 'runtime',
    views: ['runtime'],
    description:
      'React to live thread events and completed turns, and inject dynamic context into threads.',
    locationHint: 'host.ts',
    apiBadge: 'onThreadEvent · onTurnFinished · extendThreadPrompt',
    meta: 'Permissions: threads.events · threads.prompt',
    promptHint: 'Listen for finished turns or inject thread context to…',
  },
  {
    id: 'thread-actions',
    label: 'Threads, drafts & approvals',
    shortLabel: 'Thread I/O',
    category: 'runtime',
    kind: 'runtime',
    primaryView: 'runtime',
    views: ['runtime'],
    description:
      'Create threads, pre-fill composer drafts, deliver messages, answer approvals, and save attachments.',
    locationHint: 'host.ts',
    apiBadge: 'threads.create · draft · deliver · approve',
    meta: 'Permissions: threads.*',
    promptHint:
      'Create a mod that starts threads, drafts messages, or handles approvals when…',
  },
  {
    id: 'agent-tools',
    label: 'Mod agent tools',
    shortLabel: 'Agent tools',
    category: 'runtime',
    kind: 'runtime',
    primaryView: 'runtime',
    views: ['runtime', 'bots'],
    description:
      'Register typed tools (namespace mod:<id>) that agents and bots can call directly during runs.',
    locationHint: 'Threads · Bots · host.ts',
    apiBadge: 'registerTool · mod:<id>',
    meta: 'Permission: agent.tools',
    promptHint: 'Register an agent tool that threads and bots can call to…',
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
      'Watch bot activity and inject instructions so bots know how to work with your mod.',
    locationHint: 'Bots · host.ts',
    apiBadge: 'onBotEvent · extendBotPrompt',
    meta: 'Permissions: bots.*',
    promptHint: 'Extend bots with instructions and event hooks so they can…',
  },
  {
    id: 'mcp-access',
    label: 'Connected MCP & portable slots',
    shortLabel: 'MCP & slots',
    category: 'runtime',
    kind: 'runtime',
    primaryView: 'runtime',
    views: ['runtime'],
    description:
      'Call connected MCP servers directly (read-only or user-approved writes) and declare portable mcpSlots for sharing.',
    locationHint: 'host.ts · mod.json',
    apiBadge: 'ctx.mcp.call · mcpSlots',
    meta: 'Permissions: mcp.read · mcp.write',
    promptHint: 'Connect my mod to Linear or Slack via portable MCP slots to…',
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
      'Expose typed methods to panels, rail pages, threads, and bots, and push live updates.',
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
    apiBadge: 'ctx.workspace.workspaces() · ctx.workspace.threads()',
    meta: 'Permission: workspace.read',
    promptHint: 'Inspect my workspaces and branches to…',
  },
  {
    id: 'storage-secrets',
    label: 'Settings, storage, secrets & network',
    shortLabel: 'Settings & secrets',
    category: 'runtime',
    kind: 'runtime',
    primaryView: 'runtime',
    views: ['runtime'],
    description:
      'Declare typed settings in Settings → Mods, persist disk state, store encrypted API keys, and call HTTP APIs.',
    locationHint: 'host.ts · mod.json',
    apiBadge: 'settings · storage · secrets · network',
    meta: 'Declarative settings · Encrypted secrets · network',
    promptHint:
      'Add declarative settings and an encrypted API token to sync with…',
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
 * Maps currently active mods and live UI contributions onto the 23 mod slots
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
  for (const a of snapshot.artifacts ?? []) add('artifact-tab', a.modId);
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
  for (const m of snapshot.worktreeMenus) add('worktree-menu', m.modId);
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
  if (perms.has('ui.slots')) add('ui-prompts', mod.id);

  if (perms.has('threads.events') || perms.has('threads.prompt')) {
    add('thread-hooks', mod.id);
  }

  if (
    perms.has('threads.create') ||
    perms.has('threads.draft') ||
    perms.has('threads.deliver') ||
    perms.has('threads.approvals') ||
    perms.has('threads.attachments')
  ) {
    add('thread-actions', mod.id);
  }

  if (perms.has('agent.tools') || mod.tools.length > 0) {
    add('agent-tools', mod.id);
  }

  if (
    perms.has('bots.read') ||
    perms.has('bots.events') ||
    perms.has('bots.prompt') ||
    perms.has('bots.triggers') ||
    mod.triggerEvents.length > 0
  ) {
    add('bot-hooks', mod.id);
  }

  if (
    perms.has('mcp.read') ||
    perms.has('mcp.write') ||
    (mod.mcp && Object.keys(mod.mcp).length > 0) ||
    (mod.mcpSlots && mod.mcpSlots.length > 0)
  ) {
    add('mcp-access', mod.id);
  }

  if (perms.has('workspace.read')) add('workspace-read', mod.id);
  if (mod.rpcMethods.length > 0) add('rpc-events', mod.id);

  if (
    mod.settings.length > 0 ||
    mod.secrets.length > 0 ||
    perms.has('network')
  ) {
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
