import type {ModPanelContribution} from '@n8n-werk/protocol/host-api/mods';
import {
  AlarmClockIcon,
  CircleDotIcon,
  FilesIcon,
  FolderIcon,
  GitBranchIcon,
  GitPullRequestIcon,
  HistoryIcon,
  type LucideIcon,
  PlugIcon,
  SendIcon,
  SquareTerminalIcon,
} from 'lucide-react';
import {memo, type ReactNode, useState} from 'react';

import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import {
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu';
import {Tabs, TabsList, TabsTrigger} from '@/components/ui/tabs';
import {
  Tooltip,
  TooltipContent,
  TooltipShortcut,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import {modIcon} from '@/features/mods';
import {SidebarResizeHandle} from '@/features/sidebar';
import {panelTarget} from '@/features/vim/nav-targets';
import {IS_MAC} from '@/lib/platform';
import {cn} from '@/lib/utils';

import {type PanelShortcut, panelShortcutLabel} from './panel-shortcut';
import {
  type BarPosition,
  type BotPanelTab,
  type BuiltInPanelTab,
  isModPanelTab,
  modPanelTabId,
  type PanelDock,
  PANEL_MAX_HEIGHT,
  PANEL_MIN_HEIGHT,
  PANEL_TABS,
  type PanelTab,
  type usePanelWidth,
} from './panel-state';

const TAB_INFO: Record<
  BuiltInPanelTab,
  {title: string; icon: LucideIcon; shortcut?: PanelShortcut}
> = {
  pulls: {title: 'Project pull requests', icon: GitPullRequestIcon},
  files: {title: 'Explorer', icon: FilesIcon, shortcut: 'files'},
  agents: {title: 'ADE Sessions', icon: HistoryIcon},
  changes: {title: 'Source Control', icon: GitBranchIcon, shortcut: 'changes'},
  ports: {title: 'Ports', icon: PlugIcon, shortcut: 'ports'},
  scripts: {title: 'Scripts', icon: SquareTerminalIcon},
  schedules: {title: 'Schedules', icon: AlarmClockIcon},
  issue: {title: 'Issue', icon: CircleDotIcon},
};

const tabShortcut = (tab: PanelTab) => {
  if (isModPanelTab(tab)) return undefined;
  const {shortcut} = TAB_INFO[tab];

  return shortcut ? panelShortcutLabel(shortcut, IS_MAC) : undefined;
};

/**
 * The panel's tabs as icons: across the top of the panel (`top`), or down its right edge (`side`). Right-click them to
 * move them, or to move the whole panel to the page's right or bottom.
 */
export function PanelTabs({
  tab,
  onTab,
  tabs = PANEL_TABS,
  badges,
  modPanels = [],
  position,
  onPosition,
  dock,
  onDock,
}: {
  tab: PanelTab;
  onTab: (tab: PanelTab) => void;
  tabs?: readonly PanelTab[];
  badges: Partial<Record<PanelTab, number>>;
  modPanels?: readonly ModPanelContribution[];
  position: BarPosition;
  onPosition: (position: BarPosition) => void;
  dock: PanelDock;
  onDock: (dock: PanelDock) => void;
}) {
  const side = position === 'side';
  const modPanelById = new Map(
    modPanels.map(p => [modPanelTabId(p.modId, p.id), p]),
  );

  return (
    <ContextMenu>
      <ContextMenuTrigger
        render={
          <Tabs
            value={tab}
            onValueChange={v => onTab(v as PanelTab)}
            orientation={side ? 'vertical' : 'horizontal'}
            className={cn(
              side
                ? 'w-10 shrink-0 justify-center gap-0 pt-2'
                : 'h-full shrink-0 justify-center gap-0 px-1',
            )}
          />
        }
      >
        <TabsList
          aria-label="Panel tools"
          variant="line"
          className={cn(side && 'gap-1')}
        >
          {tabs.map(id => {
            const modPanel = isModPanelTab(id)
              ? modPanelById.get(id)
              : undefined;

            const info = isModPanelTab(id)
              ? modPanel
                ? {title: modPanel.title, icon: modIcon(modPanel.icon)}
                : null
              : TAB_INFO[id];

            if (!info) return null;
            const {title, icon: Icon} = info;
            const shortcut = tabShortcut(id);
            const label = shortcut ? `${title} (${shortcut})` : title;
            const badge =
              id === tab ? undefined : (modPanel?.badge ?? badges[id]);

            return (
              <Tooltip key={id}>
                <TooltipTrigger
                  render={
                    <TabsTrigger
                      value={id}
                      aria-label={label}
                      className={cn(side && 'size-8 justify-center')}
                    />
                  }
                >
                  <Icon size={15} />
                  {badge !== undefined && badge !== '' && badge !== 0 && (
                    <span
                      aria-hidden
                      className="absolute -top-0.5 -right-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-ink px-1 text-[9px] leading-none font-semibold text-canvas tabular-nums"
                    >
                      {typeof badge === 'number' && badge > 99 ? '99+' : badge}
                    </span>
                  )}
                </TooltipTrigger>
                <TooltipContent side={side ? 'left' : 'bottom'}>
                  <span>{title}</span>
                  {shortcut && <TooltipShortcut>{shortcut}</TooltipShortcut>}
                </TooltipContent>
              </Tooltip>
            );
          })}
        </TabsList>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <DropdownMenuGroup>
          <DropdownMenuLabel>Tabs</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={position}
            onValueChange={v => onPosition(v as BarPosition)}
          >
            <DropdownMenuRadioItem value="top">
              At the top
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="side">
              On the side
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel>Panel</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={dock}
            onValueChange={v => onDock(v as PanelDock)}
          >
            <DropdownMenuRadioItem value="right">
              On the right
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="bottom">
              At the bottom
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </ContextMenuContent>
    </ContextMenu>
  );
}

/** A bot's panel tabs as icons: the requests it handed other bots, and the folders it works in. */
export function BotPanelTabs({
  tab,
  onTab,
}: {
  tab: BotPanelTab;
  onTab: (tab: BotPanelTab) => void;
}) {
  return (
    <Tabs
      value={tab}
      onValueChange={v => onTab(v as BotPanelTab)}
      className="h-full shrink-0 justify-center gap-0 px-1"
    >
      <TabsList variant="line">
        <Tooltip>
          <TooltipTrigger
            render={<TabsTrigger value="requests" aria-label="Requests" />}
          >
            <SendIcon size={15} />
          </TooltipTrigger>
          <TooltipContent side="bottom">Requests</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={<TabsTrigger value="folders" aria-label="Folders" />}
          >
            <FolderIcon size={15} />
          </TooltipTrigger>
          <TooltipContent side="bottom">Folders</TooltipContent>
        </Tooltip>
      </TabsList>
    </Tabs>
  );
}

/**
 * The panel on the page's right (or bottom), as in an editor: the project's files, past agent sessions, source control
 * and the ports its servers listen on. Its tabs sit across its top (`header`) or down its right edge (`tabs`). A tab is
 * drawn once first opened and then kept, so switching back keeps its state (a tree's open folders). Its inner edge
 * drags to resize it.
 */
export const RightPanel = memo(function RightPanel({
  tab,
  shown = PANEL_TABS,
  dock = 'right',
  size,
  header,
  tabs,
  panels,
}: {
  tab: PanelTab;
  /** The tabs available in this workspace; hidden ones are not rendered. */
  shown?: readonly PanelTab[];
  dock?: PanelDock;
  /** Its width on the right, or its height at the bottom. */
  size: PanelSize;
  /** The strip across the top of the panel: its tabs, when they sit there. */
  header?: ReactNode;
  /** The tab strip, when the tabs are on the side. */
  tabs?: ReactNode;
  panels: Partial<Record<PanelTab, ReactNode>>;
}) {
  const [opened, setOpened] = useState<ReadonlySet<PanelTab>>(
    () => new Set([tab]),
  );

  if (!opened.has(tab)) setOpened(new Set([...opened, tab]));

  return (
    <PanelAside dock={dock} size={size} header={header} tabs={tabs}>
      {shown
        .filter(id => opened.has(id))
        .map(id => (
          <div
            key={id}
            className={cn(
              'flex min-h-0 flex-1 flex-col',
              id !== tab && 'hidden',
            )}
          >
            {panels[id]}
          </div>
        ))}
    </PanelAside>
  );
});

/** The panel's size along the axis it resizes on: its width on the right, its height at the bottom. */
type PanelSize = ReturnType<typeof usePanelWidth>;

/**
 * The right panel's frame, its inner edge dragging to resize it: the files and changes, or a bot's requests; with
 * `header`, a top strip inside the panel, and with `tabs`, the tab strip down its right edge. Docked at the bottom it
 * spans the page's width and its top edge drags to resize it.
 */
export function PanelAside({
  dock = 'right',
  size,
  header,
  tabs,
  children,
}: {
  dock?: PanelDock;
  size: PanelSize;
  header?: ReactNode;
  tabs?: ReactNode;
  children: ReactNode;
}) {
  const bottom = dock === 'bottom';

  return (
    <aside
      aria-label={bottom ? 'Bottom panel' : 'Right panel'}
      // A place the keyboard moves to in Vim-style navigation, and the side it's on.
      {...panelTarget(dock)}
      style={bottom ? {height: size.width} : {width: size.width}}
      className={cn(
        'relative flex shrink-0 border-hairline-soft [background:var(--color-canvas)]',
        bottom ? 'border-t' : 'border-l',
      )}
    >
      <SidebarResizeHandle
        edge={bottom ? 'top' : 'left'}
        label={bottom ? 'Resize bottom panel' : 'Resize right panel'}
        width={size.width}
        onWidth={size.setWidth}
        onResizing={size.setResizing}
        {...(bottom ? {min: PANEL_MIN_HEIGHT, max: PANEL_MAX_HEIGHT} : {})}
      />
      <div className="flex min-w-0 flex-1 flex-col">
        {header && (
          <div className="h-9 shrink-0 border-b border-hairline-soft">
            {header}
          </div>
        )}
        <div className="flex min-h-0 flex-1 flex-col">{children}</div>
      </div>
      {tabs && (
        <div className="flex shrink-0 border-l border-hairline-soft">
          {tabs}
        </div>
      )}
    </aside>
  );
}
