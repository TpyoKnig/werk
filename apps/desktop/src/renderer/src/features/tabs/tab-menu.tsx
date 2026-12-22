import {canOpenInBrowser} from '@n8n-werk/protocol/host-api/preview';
import {
  ArrowRightToLineIcon,
  BanIcon,
  CopyIcon,
  CopyXIcon,
  GlobeIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  SquareSplitHorizontalIcon,
} from 'lucide-react';
import {Fragment, type ReactElement, type ReactNode, useRef} from 'react';

import {revealLabel} from '@/components/file-paths';
import {FolderIcon, XIcon} from '@/components/icons';
import {
  ContextMenu,
  ContextMenuChip,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import {menuMetaClass} from '@/components/ui/menu-styles';
import {host, local as localApi} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {notify} from '@/lib/notify';
import {shortcutHint} from '@/lib/shortcuts';
import {cn} from '@/lib/utils';

import {TAB_COLORS, type TabColor} from './tab-marks';

/** Where a tab's file or saved `show_page` HTML sits on this computer, for its right-click menu. */
export type StripMenuTarget =
  | {kind: 'file'; path: string; unsavedNew?: boolean}
  | {kind: 'page'; threadId: string; callId: string; file: string};

/** A place a tab can move to from its menu: a side of its pane to split on, or another pane. */
export interface PaneAction {
  /** Tells apart two that could share a label: the pane it moves to. */
  id?: string;
  label: string;
  icon?: ReactNode;
  run: () => void;
}

/** What a tab's right-click menu offers beyond its file's actions, and what the user set on the tab from it. */
export interface TabActions {
  /** Move tab to split: the sides of its pane it can split on, then the other panes it can join. */
  moves: PaneAction[][];
  pinned: boolean;
  /** Absent on a tab that can't be pinned: the chat, which is first already. */
  onPin?: (pinned: boolean) => void;
  color: TabColor | undefined;
  onColor: (color: TabColor | null) => void;
  /** Closes the other tabs of its pane; absent when there are none to close. */
  onCloseOthers?: () => void;
  /** Closes the tabs to its right in its pane; absent when there are none to close. */
  onCloseToRight?: () => void;
}

const SWATCH =
  'grid size-5 shrink-0 cursor-default place-items-center rounded-full outline-none transition-transform duration-(--duration-fast) data-highlighted:scale-115';

/** The ring round the swatch of the tab's colour. */
const PICKED = 'ring-2 ring-ink ring-offset-2 ring-offset-surface';

/**
 * A tab's right-click menu: Move tab to split (a side of its pane, or another pane), Pin tab, its file's actions
 * when the host runs on this machine (Copy full path, Open in browser, Reveal in Finder), Close, Close others and
 * Close to the right, Change title for a tab that can be renamed, and its colour. Each part shows only where it
 * applies; with none, the tab has no menu.
 */
export function WithTabMenu({
  file: target,
  actions,
  onClose,
  onRename,
  children,
}: {
  file?: StripMenuTarget;
  actions?: TabActions;
  onClose?: () => void;
  onRename?: () => void;
  children: ReactElement;
}) {
  const local = localApi();
  // What was picked takes the keyboard itself (a tab in its new pane, the field its title is typed in): the menu
  // and its submenu don't hand it back to the tab they opened on. Cleared each time the menu opens.
  const leaves = useRef(false);
  const handsBack = () => !leaves.current;
  const file = target && (local || target.kind === 'file') ? target : undefined;
  if (!file && !actions && !onClose && !onRename) return children;

  const browser =
    file &&
    local &&
    (file.kind === 'page' || (!file.unsavedNew && canOpenInBrowser(file.path)));

  const copyPath = async () => {
    if (!file) return;

    try {
      const fullPath = !local
        ? file.kind === 'file'
          ? file.path
          : null
        : file.kind === 'file'
          ? await local.filePath(file.path)
          : await local.pagePath(file.threadId, file.callId, file.file);

      if (!fullPath) {
        notify("Couldn't find the file on disk", 'error');

        return;
      }

      await navigator.clipboard.writeText(fullPath);
      notify('Copied path');
    } catch (err) {
      notify(`Couldn't copy path: ${ipcErrorMessage(err)}`, 'error');
    }
  };

  const open = async (action: 'browser' | 'reveal') => {
    if (!local || !file) return;

    try {
      if (file.kind === 'file') await local.openFile(file.path, action);
      else await local.openPage(file.threadId, file.callId, file.file, action);
    } catch (err) {
      notify(ipcErrorMessage(err), 'error');
    }
  };

  const hasSplit = (actions?.moves[0]?.length ?? 0) > 0;
  const moves = actions?.moves.filter(group => group.length > 0) ?? [];

  // Cmd+W is the app's on this computer; in a browser, which keeps it for itself, Alt+W stands in.
  const closeKey = shortcutHint('close-tab');

  const sections = (
    [
      [
        'split',
        moves.length > 0 && (
          <ContextMenuSub key="split">
            <ContextMenuSubTrigger>
              <SquareSplitHorizontalIcon />
              {hasSplit ? 'Move tab to split' : 'Move tab to pane'}
            </ContextMenuSubTrigger>
            <ContextMenuSubContent className="max-w-64" finalFocus={handsBack}>
              {moves.map((group, g) => (
                <Fragment key={group[0]?.label}>
                  {g > 0 && <ContextMenuSeparator />}
                  {group.map(move => (
                    <ContextMenuItem
                      key={move.id ?? move.label}
                      title={move.label}
                      onClick={() => {
                        leaves.current = true;
                        move.run();
                      }}
                    >
                      {move.icon}
                      <span className="truncate">{move.label}</span>
                    </ContextMenuItem>
                  ))}
                </Fragment>
              ))}
            </ContextMenuSubContent>
          </ContextMenuSub>
        ),
      ],
      [
        'tab',
        actions?.onPin && (
          <ContextMenuItem
            key="pin"
            onClick={() => actions.onPin?.(!actions.pinned)}
          >
            {actions.pinned ? <PinOffIcon /> : <PinIcon />}
            {actions.pinned ? 'Unpin tab' : 'Pin tab'}
          </ContextMenuItem>
        ),
        file && (
          <ContextMenuItem key="copy" onClick={() => void copyPath()}>
            <CopyIcon />
            {local ? 'Copy full path' : 'Copy path'}
          </ContextMenuItem>
        ),
        browser && (
          <ContextMenuItem key="browser" onClick={() => void open('browser')}>
            <GlobeIcon />
            Open in browser
          </ContextMenuItem>
        ),
        file && local && (
          <ContextMenuItem key="reveal" onClick={() => void open('reveal')}>
            <FolderIcon />
            {revealLabel(host.platform)}
          </ContextMenuItem>
        ),
      ],
      [
        'close',
        onClose && (
          <ContextMenuItem key="close" onClick={onClose}>
            <XIcon />
            Close
            {!actions?.pinned && (
              <span className={menuMetaClass}>{closeKey}</span>
            )}
          </ContextMenuItem>
        ),
        actions?.onCloseOthers && (
          <ContextMenuItem key="close-others" onClick={actions.onCloseOthers}>
            <CopyXIcon />
            Close others
          </ContextMenuItem>
        ),
        actions?.onCloseToRight && (
          <ContextMenuItem
            key="close-to-right"
            onClick={actions.onCloseToRight}
          >
            <ArrowRightToLineIcon />
            Close to the right
          </ContextMenuItem>
        ),
      ],
      [
        'look',
        onRename && (
          <ContextMenuItem
            key="rename"
            onClick={() => {
              leaves.current = true;
              onRename();
            }}
          >
            <PencilIcon />
            Change title
          </ContextMenuItem>
        ),
        actions && (
          <ContextMenuGroup key="color">
            <ContextMenuLabel>Tab colour</ContextMenuLabel>
            <div className="flex items-center gap-1.5 px-2 pt-0.5 pb-1.5">
              <ContextMenuChip
                aria-label="No colour"
                title="No colour"
                onClick={() => actions.onColor(null)}
                className={cn(
                  SWATCH,
                  actions.color ? 'text-muted-soft' : 'text-ink',
                )}
              >
                <BanIcon size={20} />
              </ContextMenuChip>
              {TAB_COLORS.map(c => (
                <ContextMenuChip
                  key={c.id}
                  aria-label={c.label}
                  title={c.label}
                  onClick={() => actions.onColor(c.id)}
                  style={{background: c.value}}
                  className={cn(SWATCH, actions.color === c.id && PICKED)}
                />
              ))}
            </div>
          </ContextMenuGroup>
        ),
      ],
    ] satisfies [string, ...ReactNode[]][]
  )
    .map(([key, ...items]) => ({key, items: items.filter(Boolean)}))
    .filter(section => section.items.length > 0);

  return (
    <ContextMenu
      onOpenChange={open => {
        if (open) leaves.current = false;
      }}
    >
      <ContextMenuTrigger render={children} />
      <ContextMenuContent finalFocus={handsBack}>
        {sections.map((section, i) => (
          <Fragment key={section.key}>
            {i > 0 && <ContextMenuSeparator />}
            {section.items}
          </Fragment>
        ))}
      </ContextMenuContent>
    </ContextMenu>
  );
}
