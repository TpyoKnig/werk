import type {ModPanelContribution} from '@n8n-werk/protocol/host-api/mods';
import {
  AlarmClockIcon,
  CircleCheckIcon,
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
import {memo, type ReactNode, useEffect, useRef, useState} from 'react';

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
import {ModSlotMenuItems, modIcon} from '@/features/mods';
import {SidebarResizeHandle} from '@/features/sidebar';
import {panelTarget} from '@/features/vim/nav-targets';
import {IS_MAC} from '@/lib/platform';
import {cn} from '@/lib/utils';

import {type PanelShortcut, panelShortcutLabel} from './panel-shortcut';
import {
  type BarPosition,
  BOT_PANEL_TABS,
  type BotPanelTab,
  type BuiltInBotPanelTab,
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
  issue: {title: 'Tasks', icon: CircleCheckIcon},
};

const BOT_TAB_INFO: Record<
  BuiltInBotPanelTab,
  {title: string; icon: LucideIcon}
> = {
  requests: {title: 'Requests', icon: SendIcon},
  folders: {title: 'Folders', icon: FolderIcon},
};

/** One tab of the panel: its icon, with its name on hover and a count over it. */
function PanelTabIcon({
  id,
  title,
  icon: Icon,
  shortcut,
  badge,
  side = false,
  tooltipSide = 'left',
}: {
  id: string;
  title: string;
  icon: LucideIcon;
  shortcut?: string;
  badge?: string | number;
  side?: boolean;
  /** Where a side strip's tooltips open: toward the page, away from the window's edge. */
  tooltipSide?: 'left' | 'right';
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <TabsTrigger
            value={id}
            aria-label={shortcut ? `${title} (${shortcut})` : title}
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
      <TooltipContent side={side ? tooltipSide : 'bottom'}>
        <span>{title}</span>
        {shortcut && <TooltipShortcut>{shortcut}</TooltipShortcut>}
      </TooltipContent>
    </Tooltip>
  );
}

const panelsByTab = (modPanels: readonly ModPanelContribution[]) =>
  new Map(modPanels.map(p => [modPanelTabId(p.modId, p.id), p]));

const tabShortcut = (tab: PanelTab) => {
  if (isModPanelTab(tab)) return undefined;
  const {shortcut} = TAB_INFO[tab];

  return shortcut ? panelShortcutLabel(shortcut, IS_MAC) : undefined;
};

/**
 * The panel's tabs as icons: across the top of the panel (`top`), or down its outer edge (`side`). Right-click them to
 * move them, or to move the whole panel to the page's right, left or bottom.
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
  dock?: PanelDock;
  onDock?: (dock: PanelDock) => void;
}) {
  const side = position === 'side';
  const modPanelById = panelsByTab(modPanels);
  const tabsListRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (side) return;
    const container = tabsListRef.current;
    if (!container) return;

    const scrollActiveIntoView = () => {
      const active = container.querySelector<HTMLElement>(
        '[aria-selected="true"], [data-active]',
      );

      active?.scrollIntoView({inline: 'nearest', block: 'nearest'});
    };

    scrollActiveIntoView();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(scrollActiveIntoView);
    observer.observe(container);
    if (container.parentElement) observer.observe(container.parentElement);

    return () => observer.disconnect();
  }, [tab, side, tabs.length]);

  // The mod tab the menu was opened on, if any, so the menu can say which mod added it.
  const [menuPanel, setMenuPanel] = useState<ModPanelContribution | null>(null);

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
                : 'h-full min-w-0 shrink-0 justify-start gap-0 overflow-x-auto px-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
            )}
          />
        }
      >
        <TabsList
          ref={tabsListRef}
          aria-label="Panel tools"
          variant="line"
          className={cn(side && 'gap-1')}
          onContextMenuCapture={() => setMenuPanel(null)}
        >
          {tabs.map(id => {
            const modPanel = isModPanelTab(id)
              ? modPanelById.get(id)
              : undefined;

            const info = isModPanelTab(id)
              ? modPanel
                ? {title: modPanel.title, icon: modIcon(modPanel)}
                : null
              : TAB_INFO[id];

            if (!info) return null;

            const tabButton = (
              <PanelTabIcon
                key={id}
                id={id}
                title={info.title}
                icon={info.icon}
                shortcut={tabShortcut(id)}
                badge={id === tab ? undefined : (modPanel?.badge ?? badges[id])}
                side={side}
                tooltipSide={dock === 'left' ? 'right' : 'left'}
              />
            );

            return modPanel ? (
              <span
                key={id}
                className="contents"
                onContextMenu={() => setMenuPanel(modPanel)}
              >
                {tabButton}
              </span>
            ) : (
              tabButton
            );
          })}
        </TabsList>
      </ContextMenuTrigger>
      <ContextMenuContent>
        {menuPanel && (
          <>
            <ModSlotMenuItems slot={menuPanel} />
            <DropdownMenuSeparator />
          </>
        )}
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
        {dock && onDock && (
          <>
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
                <DropdownMenuRadioItem value="left">
                  On the left
                </DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="bottom">
                  At the bottom
                </DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
            </DropdownMenuGroup>
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}

/** A bot's panel tabs as icons: the requests it handed other bots, the folders it works in, and any mods added. */
export function BotPanelTabs({
  tab,
  onTab,
  tabs = BOT_PANEL_TABS,
  modPanels = [],
}: {
  tab: BotPanelTab;
  onTab: (tab: BotPanelTab) => void;
  tabs?: readonly BotPanelTab[];
  modPanels?: readonly ModPanelContribution[];
}) {
  const modPanelById = panelsByTab(modPanels);

  return (
    <Tabs
      value={tab}
      onValueChange={v => onTab(v as BotPanelTab)}
      className="h-full shrink-0 justify-center gap-0 px-1"
    >
      <TabsList aria-label="Bot panel" variant="line">
        {tabs.map(id => {
          if (!isModPanelTab(id))
            return <PanelTabIcon key={id} id={id} {...BOT_TAB_INFO[id]} />;

          const panel = modPanelById.get(id);
          if (!panel) return null;

          return (
            <PanelTabIcon
              key={id}
              id={id}
              title={panel.title}
              icon={modIcon(panel)}
              badge={id === tab ? undefined : panel.badge}
            />
          );
        })}
      </TabsList>
    </Tabs>
  );
}

/**
 * The panel on the page's right (or left, or bottom), as in an editor: the project's files, past agent sessions, source control
 * and the ports its servers listen on. Its tabs sit across its top (`header`) or down its outer edge (`tabs`). A tab is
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
  tab: PanelTab | BotPanelTab;
  /** The tabs available in this workspace or bot's chat; hidden ones are not rendered. */
  shown?: readonly (PanelTab | BotPanelTab)[];
  dock?: PanelDock;
  /** Its width on the right, or its height at the bottom. */
  size: PanelSize;
  /** The strip across the top of the panel: its tabs, when they sit there. */
  header?: ReactNode;
  /** The tab strip, when the tabs are on the side. */
  tabs?: ReactNode;
  panels: Partial<Record<PanelTab | BotPanelTab, ReactNode>>;
}) {
  const [opened, setOpened] = useState<ReadonlySet<PanelTab | BotPanelTab>>(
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

/** How the panel's frame sits at each dock: its name, the border toward the page, and the edge that resizes it. */
const DOCK_FRAME: Record<
  PanelDock,
  {label: string; border: string; edge: 'left' | 'right' | 'top'}
> = {
  right: {label: 'Right panel', border: 'border-l', edge: 'left'},
  left: {label: 'Left panel', border: 'order-first border-r', edge: 'right'},
  bottom: {label: 'Bottom panel', border: 'border-t', edge: 'top'},
};

/** The panel's size along the axis it resizes on: its width on a side, its height at the bottom. */
type PanelSize = ReturnType<typeof usePanelWidth>;

/**
 * The right panel's frame, its inner edge dragging to resize it: the files and changes, or a bot's requests; with
 * `header`, a top strip inside the panel, and with `tabs`, the tab strip down its outer edge. Docked on the left it
 * sits before the page and its right edge drags to resize it; docked at the bottom it spans the page's width and its
 * top edge drags to resize it.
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
  const left = dock === 'left';
  const frame = DOCK_FRAME[dock];

  return (
    <aside
      aria-label={frame.label}
      // A place the keyboard moves to in Vim-style navigation, and the side it's on.
      {...panelTarget(dock)}
      style={bottom ? {height: size.width} : {width: size.width}}
      className={cn(
        'relative flex shrink-0 border-hairline-soft [background:var(--color-canvas)]',
        // On the left it comes before the page, whatever order it's rendered in.
        frame.border,
      )}
    >
      <SidebarResizeHandle
        edge={frame.edge}
        label={`Resize ${frame.label.toLowerCase()}`}
        width={size.width}
        onWidth={size.setWidth}
        onResizing={size.setResizing}
        // On the left the handle's edge is where the content's scrollbar is, so it sits just outside it.
        outside={left}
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
        <div
          className={cn(
            'flex shrink-0 border-hairline-soft',
            left ? 'order-first border-r' : 'border-l',
          )}
        >
          {tabs}
        </div>
      )}
    </aside>
  );
}
