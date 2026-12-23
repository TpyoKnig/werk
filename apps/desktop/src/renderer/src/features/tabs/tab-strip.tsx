import {
  ARTIFACT_KIND_LABEL,
  type ArtifactKind,
} from '@n8n-werk/protocol/host-api/artifacts';
import {MessageSquareIcon, PinIcon} from 'lucide-react';
import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';

import {PlusIcon, TerminalIcon, XIcon} from '@/components/icons';
import {
  Tooltip,
  TooltipContent,
  TooltipShortcut,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import {ArtifactIcon} from '@/features/artifacts';
import {CHAT, type TabDrag} from '@/features/panes';
import {shortcutHint} from '@/lib/shortcuts';
import {moveTabFocus} from '@/lib/tab-keys';
import {cn} from '@/lib/utils';

import {type TabColor, tabColorValue} from './tab-marks';
import {type StripMenuTarget, type TabActions, WithTabMenu} from './tab-menu';
import {RenameField} from './tab-path';

/** Something the thread has open in a tab: an artifact, file, command, browser page or terminal. */
export interface StripItem {
  id: string;
  title: string;
  kind: ArtifactKind | 'terminal';
  /** Told apart by this when another tab has the same title, e.g. a file's folder. */
  hint?: string;
  /** A file with unsaved edits: a dot where the close button goes, until the tab is hovered. */
  unsaved?: boolean;
  /** Right-click file actions on local hosts (Copy full path, Open in browser, Reveal in Finder). */
  menu?: StripMenuTarget;
}

/** A page of the conversation that's open (Context, Code Review, …): a tab of its own until it's closed. */
export interface StripPage {
  id: string;
  label: string;
  icon: ReactNode;
  /** In front, rather than kept behind the chat or another tab. */
  shown: boolean;
  show: () => void;
  close: () => void;
}

/** An open thread. The one on screen is the chat of this strip's pane; picking another shows that one instead. */
export interface StripThread {
  /** Null for a new thread that hasn't started. */
  id: string | null;
  title: string;
  current: boolean;
  /** Its project, told in the tooltip, and in the tab when a thread of another project has the same title. */
  hint?: string;
  /** What it's doing or needs, in place of its icon. */
  status?: ReactNode;
  /** The same in words, for a screen reader. */
  need?: string;
  /** The colour given to its tab. */
  color?: TabColor;
  show: () => void;
  close?: () => void;
}

/** The strip's bottom line, drawn by everything but the tab in front, which stays open to the page below. */
const LINE = 'shadow-[inset_0_-1px_0_var(--color-hairline-soft)]';

const TAB =
  'relative flex h-full max-w-[220px] min-w-0 shrink-0 cursor-pointer items-center gap-1.5 border-r border-hairline-soft px-3 type-small outline-none transition-colors duration-(--duration-fast) ease-(--ease-out) focus-visible:text-ink [&_svg]:shrink-0';

/** How much of a long title's end stays in view when it's cut, so `component-with-a-long-name.tsx` keeps `name.tsx`. */
const TAIL = 8;

const PREV_TAB_KEY = shortcutHint('prev-tab');
const NEXT_TAB_KEY = shortcutHint('next-tab');
const NEW_TAB_KEY = shortcutHint('new-tab');

/**
 * The tabs along the top of the page: the open threads first, then what the one on screen has open in the order it
 * was opened, and the pages of its conversation (Context, Code Review, …) that are open. The thread on screen and +
 * stay in view however many tabs there are; the others scroll.
 *
 * With the thread area split there's one strip to a pane, each with the tabs of its pane: the threads and the chat's
 * pages are in one of them.
 */
export function TabStrip({
  items,
  activeId,
  pages,
  threads,
  focused,
  drag,
  actionsOf,
  onSelect,
  onNewArtifact,
  onRename,
  onClose,
}: {
  items: StripItem[];
  /** The tab in front, or null for the chat or the page. */
  activeId: string | null;
  pages: StripPage[];
  /** The open threads, in the strip of the pane that has the chat. */
  threads?: StripThread[];
  /** With the area split, whether this strip's pane has the focus: its tab in front is marked, the others' go quiet. */
  focused?: boolean;
  /** Lets the tabs be dragged to another pane, or to a pane's edge to split it. */
  drag?: TabDrag;
  /**
   * What a tab's right-click menu offers (moving it to a split, pinning, its colour, closing the others) and what
   * was set on it; the chat goes by `CHAT`.
   */
  actionsOf?: (id: string) => TabActions | undefined;
  onSelect: (id: string) => void;
  onNewArtifact: () => void;
  onRename: (id: string, title: string) => void;
  onClose: (id: string) => void;
}) {
  const [renaming, setRenaming] = useState<string | null>(null);
  const stripId = useId();
  const tabId = (id: string) => stripId + '-' + encodeURIComponent(id);
  const chat = threads !== undefined;
  const threadKey = (t: StripThread) => `thread:${t.id ?? 'new'}`;

  const owned = [
    ...(threads ?? []).map(threadKey),
    ...items.filter(item => item.id !== renaming).map(i => i.id),
    ...pages.map(p => p.id),
  ].map(tabId);

  const scroller = useRef<HTMLDivElement>(null);
  const active = items.find(i => i.id === activeId) ?? null;
  const pageInFront = active ? undefined : pages.find(p => p.shown);
  const chatInFront = chat && !active && !pageInFront;
  const noneSelected = !chatInFront && !active && !pageInFront;
  const firstTabbableId = noneSelected
    ? (items.find(item => item.id !== renaming)?.id ?? pages[0]?.id ?? null)
    : null;

  const look = {quiet: focused === false, marked: focused === true};
  const chatActions = actionsOf?.(CHAT);
  const canCycle = (threads?.length ?? 0) + items.length + pages.length > 1;

  // The field takes the tab's place once the menu that asked for it has closed, so the menu's closing can't take
  // the keyboard from it and end the rename.
  const renameSoon = (id: string) => setTimeout(() => setRenaming(id), 0);

  const dragging = (id: string) =>
    drag && {
      draggable: true,
      onDragStart: (e: React.DragEvent) => drag.start(id, e),
      onDragEnd: drag.end,
    };

  // Tabs that share a title show what tells them apart.
  const titles = new Map<string, number>();
  for (const i of items) titles.set(i.title, (titles.get(i.title) ?? 0) + 1);

  // The tab in front scrolls into view, e.g. one just opened past the strip's end.
  // Also when the tabs change (another thread) or the strip narrows.
  const current = threads?.find(t => t.current);
  const frontKey =
    active?.id ??
    pageInFront?.id ??
    (chatInFront && current ? threadKey(current) : null);

  const order = [
    ...(threads ?? []).map(threadKey),
    ...items.map(i => i.id),
  ].join('\n');

  useEffect(() => {
    const box = scroller.current;
    if (!frontKey || !box) return;

    const reveal = () => {
      const tab = box.querySelector<HTMLElement>('[aria-selected="true"]');
      if (!tab) return;
      const t = tab.getBoundingClientRect();
      const b = box.getBoundingClientRect();
      // The thread on screen sticks to the left edge, over the tabs that scroll past it.
      const stuck = tab.closest('[data-stuck]')
        ? 0
        : (box.querySelector('[data-stuck]')?.getBoundingClientRect().width ??
          0);

      const left = b.left + stuck;
      if (t.left < left) box.scrollLeft -= left - t.left;
      else if (t.right > b.right) box.scrollLeft += t.right - b.right;
    };

    reveal();
    const seen = new ResizeObserver(reveal);
    seen.observe(box);

    return () => seen.disconnect();
  }, [frontKey, order]);

  return (
    <div
      role="presentation"
      onKeyDown={moveTabFocus}
      className="flex h-9 shrink-0 items-stretch [background:var(--color-canvas)]"
    >
      {/* The tab list owns the tabs in the scroller. Each close or pin button stays outside the list. */}
      <div
        role={chat || owned.length ? 'tablist' : undefined}
        aria-label={chat || owned.length ? 'Open tabs' : undefined}
        aria-owns={owned.join(' ') || undefined}
      />
      <div
        ref={scroller}
        // A mouse wheel scrolls the tabs sideways.
        onWheel={e => {
          if (e.deltaX === 0 && scroller.current)
            scroller.current.scrollLeft += e.deltaY;
        }}
        className="flex min-w-0 items-stretch overflow-x-auto [scrollbar-width:none]"
      >
        {threads?.map((t, i) => {
          const actions = t.current ? chatActions : undefined;

          return (
            <WithTabMenu key={threadKey(t)} actions={actions} onClose={t.close}>
              <Tab
                id={tabId(threadKey(t))}
                // The first is padded so its icon lines up with the project's icon in the breadcrumb above (the bar's
                // 8px inset, its 2px gap and the crumb's 8px padding).
                className={i === 0 ? 'pl-4.5' : undefined}
                shrinks
                wide
                stuck={t.current}
                selected={t.current && chatInFront}
                {...look}
                {...(t.current && dragging(CHAT))}
                color={tabColorValue(t.color)}
                aria-description={t.need}
                title={t.title}
                canCycle={canCycle}
                hint={
                  threads.some(o => o.title === t.title && o.hint !== t.hint)
                    ? t.hint
                    : undefined
                }
                note={t.hint}
                icon={t.status ?? <MessageSquareIcon size={14} />}
                onSelect={t.show}
                onClose={t.close}
              />
            </WithTabMenu>
          );
        })}
        {items.map(i => {
          const actions = actionsOf?.(i.id);
          const pinned = Boolean(actions?.pinned);

          return renaming === i.id ? (
            <div key={i.id} className={cn(TAB, 'px-1.5', LINE)}>
              <RenameField
                initial={i.title}
                onDone={title => {
                  setRenaming(null);
                  if (title && title !== i.title) onRename(i.id, title);
                }}
              />
            </div>
          ) : (
            <WithTabMenu
              key={i.id}
              file={i.menu}
              actions={actions}
              onClose={() => onClose(i.id)}
              onRename={
                i.kind === 'terminal' ? () => renameSoon(i.id) : undefined
              }
            >
              <Tab
                id={tabId(i.id)}
                shrinks
                selected={i === active}
                tabbable={i.id === firstTabbableId}
                {...look}
                {...dragging(i.id)}
                color={tabColorValue(actions?.color)}
                title={i.title}
                canCycle={canCycle}
                hint={(titles.get(i.title) ?? 0) > 1 ? i.hint : undefined}
                note={
                  i.unsaved
                    ? 'Unsaved changes'
                    : i.kind === 'terminal'
                      ? 'Terminal'
                      : ARTIFACT_KIND_LABEL[i.kind]
                }
                unsaved={i.unsaved}
                icon={
                  i.kind === 'terminal' ? (
                    <TerminalIcon size={14} />
                  ) : (
                    <ArtifactIcon kind={i.kind} size={14} />
                  )
                }
                onSelect={() => onSelect(i.id)}
                onRename={
                  i.kind === 'terminal' ? () => setRenaming(i.id) : undefined
                }
                // A pinned tab has no close button: it's unpinned first, or closed from its menu or with the key.
                onClose={pinned ? undefined : () => onClose(i.id)}
                onUnpin={pinned ? () => actions?.onPin?.(false) : undefined}
              />
            </WithTabMenu>
          );
        })}
        {pages.map(p => (
          <Tab
            key={p.id}
            id={tabId(p.id)}
            shrinks
            selected={p === pageInFront}
            tabbable={p.id === firstTabbableId}
            {...look}
            title={p.label}
            canCycle={canCycle}
            icon={p.icon}
            onSelect={p.show}
            onClose={p.close}
          />
        ))}
      </div>
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              aria-label="New artefact"
              onClick={onNewArtifact}
              className={cn(
                'grid w-9 shrink-0 cursor-pointer place-items-center text-muted-ink outline-none transition-colors duration-(--duration-fast) hover:bg-floor-hover hover:text-ink focus-visible:bg-floor-hover',
                LINE,
              )}
            >
              <PlusIcon size={14} />
            </button>
          }
        />
        <TooltipContent side="bottom" sideOffset={6} className="gap-2">
          <span>New tab</span>
          <TooltipShortcut>{NEW_TAB_KEY}</TooltipShortcut>
        </TooltipContent>
      </Tooltip>
      <div className={cn('min-w-0 flex-1', LINE)} />
    </div>
  );
}

/**
 * One tab: in front it joins the page below it; behind it, the close button shows on hover. A pinned one shows its
 * pin instead, which unpins it; one given a colour is tinted with it.
 */
function Tab({
  className,
  shrinks,
  wide,
  stuck,
  selected,
  tabbable,
  quiet,
  marked,
  color,
  title,
  canCycle,
  hint,
  note,
  unsaved,
  icon,
  onSelect,
  onRename,
  onClose,
  onUnpin,
  ...rest
}: {
  className?: string;
  /** Narrows, like a browser's tabs, before the strip has to scroll. */
  shrinks?: boolean;
  /** Shrinks less, so a thread's title still reads. */
  wide?: boolean;
  /** Stays in view at the strip's edge while the other tabs scroll past under it. */
  stuck?: boolean;
  selected: boolean;
  /** Fallback roving tabindex target when no tab in the strip is selected. */
  tabbable?: boolean;
  /** In front in a pane that doesn't have the focus. */
  quiet?: boolean;
  /** In front in the pane with the focus, where there are others. */
  marked?: boolean;
  /** The colour it was given from its menu, as CSS. */
  color?: string;
  title: string;
  /** Whether the strip has another tab to cycle to, so the tooltip shows the switch shortcut. */
  canCycle?: boolean;
  hint?: string;
  note?: string;
  unsaved?: boolean;
  icon: ReactNode;
  onSelect: () => void;
  onRename?: () => void;
  onClose?: () => void;
  /** Present on a pinned tab. */
  onUnpin?: () => void;
} & Omit<
  React.ComponentPropsWithoutRef<'div'>,
  'children' | 'title' | 'onSelect' | 'color'
>) {
  // A long title is cut in the middle, keeping its end (a file's extension, a terminal's number).
  const cut = title.length > TAIL * 2;
  const head = cut ? title.slice(0, -TAIL) : title;
  const tail = cut ? title.slice(-TAIL) : '';
  const tinted = color !== undefined;
  const subline = [...new Set([hint, note, onUnpin && 'Pinned'])]
    .filter(Boolean)
    .join(' · ');

  return (
    <div
      data-stuck={stuck || undefined}
      className={cn(
        'group/tab relative flex min-w-0',
        shrinks ? 'min-w-[96px]' : 'shrink-0',
        wide && 'min-w-[150px]',
        stuck && 'sticky inset-x-0 z-10 [background:var(--color-canvas)]',
      )}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <div
              {...rest}
              role="tab"
              tabIndex={selected || tabbable ? 0 : -1}
              aria-selected={selected}
              aria-label={[title, hint].filter(Boolean).join(' ')}
              style={
                tinted
                  ? ({...rest.style, '--tab-color': color} as CSSProperties)
                  : rest.style
              }
              onClick={e => {
                rest.onClick?.(e);
                if (!e.defaultPrevented) onSelect();
              }}
              onDoubleClick={e => {
                rest.onDoubleClick?.(e);
                onRename?.();
              }}
              // Middle-click closes, as in a browser.
              onAuxClick={e => {
                rest.onAuxClick?.(e);

                if (e.button === 1 && onClose) {
                  e.preventDefault();
                  onClose();
                }
              }}
              onKeyDown={e => {
                rest.onKeyDown?.(e);
                // A key on its pin or close button is that button's.
                if (e.defaultPrevented || e.target !== e.currentTarget) return;

                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onSelect();
                } else if (e.key === 'Delete' && onClose) {
                  e.preventDefault();
                  onClose();
                } else if (e.key === 'F10' && e.shiftKey) {
                  // Its right-click menu from the keyboard, just under it: a Mac has no key of its own for that.
                  e.preventDefault();
                  const box = e.currentTarget.getBoundingClientRect();

                  e.currentTarget.dispatchEvent(
                    new MouseEvent('contextmenu', {
                      bubbles: true,
                      cancelable: true,
                      clientX: box.left + 12,
                      clientY: box.bottom,
                    }),
                  );
                }
              }}
              className={cn(
                TAB,
                shrinks && 'shrink min-w-[96px] w-full',
                (onClose || onUnpin) && 'pr-8',
                selected
                  ? cn(
                      tinted
                        ? '[background:color-mix(in_srgb,var(--tab-color)_24%,var(--color-surface))]'
                        : '[background:var(--color-surface)]',
                      quiet ? 'text-body' : 'font-medium text-ink',
                      marked && 'shadow-[inset_0_2px_0_var(--color-primary)]',
                    )
                  : cn(
                      'text-muted-ink hover:text-ink',
                      tinted
                        ? '[background:color-mix(in_srgb,var(--tab-color)_13%,transparent)] hover:[background:color-mix(in_srgb,var(--tab-color)_22%,transparent)]'
                        : 'hover:bg-floor-hover',
                      LINE,
                    ),
                className,
              )}
            >
              {/* Its icon takes the colour too, so the tab still reads as coloured where the tint is faint. */}
              <span
                className={cn('contents', tinted && '[color:var(--tab-color)]')}
              >
                {icon}
              </span>
              <span className="flex min-w-0 whitespace-pre">
                <span className="truncate">{head}</span>
                {tail && <span className="shrink-0">{tail}</span>}
              </span>
              {/* Not drawn between flex items, but it keeps the text the same as the label. */}
              {hint && ' '}
              {hint && (
                <span className="max-w-[80px] min-w-0 shrink truncate font-normal text-muted-soft">
                  {hint}
                </span>
              )}
            </div>
          }
        />
        <TooltipContent
          side="bottom"
          sideOffset={6}
          className="flex-col items-start gap-0.5 text-left"
        >
          <span>{title}</span>
          {subline && (
            <span className="text-[11px] leading-3.5 font-normal text-muted-soft">
              {subline}
            </span>
          )}
          {onRename && (
            <span className="text-[11px] leading-3.5 font-normal text-muted-soft">
              Double-click to rename
            </span>
          )}
          {canCycle && (
            <div className="mt-0.5 flex items-center gap-1.5 text-[11px] leading-3.5 font-normal text-muted-soft">
              <span>Switch tabs</span>
              <TooltipShortcut>{PREV_TAB_KEY}</TooltipShortcut>
              <TooltipShortcut>{NEXT_TAB_KEY}</TooltipShortcut>
            </div>
          )}
        </TooltipContent>
      </Tooltip>
      {onUnpin && (
        <TabButton
          label={`Unpin ${title}`}
          Icon={PinIcon}
          unsaved={unsaved}
          onClick={e => {
            // The button goes with the pin: the keyboard stays on its tab.
            e.currentTarget.parentElement
              ?.querySelector<HTMLElement>('[role=tab]')
              ?.focus();

            onUnpin();
          }}
        />
      )}
      {onClose && (
        <TabButton
          label={`Close ${title}`}
          Icon={XIcon}
          unsaved={unsaved}
          onClick={onClose}
          className={cn(
            'focus-visible:opacity-100',
            !selected &&
              !unsaved &&
              'opacity-0 group-hover/tab:opacity-100 group-focus-within/tab:opacity-100 max-md:opacity-100',
          )}
        />
      )}
    </div>
  );
}

/** A tab's pin or close button. On a file with unsaved edits it's a dot until the tab is hovered. */
function TabButton({
  label,
  Icon,
  unsaved,
  className,
  onClick,
}: {
  label: string;
  Icon: React.ComponentType<{size?: number; className?: string}>;
  unsaved?: boolean;
  className?: string;
  onClick: (e: React.MouseEvent<HTMLButtonElement>) => void;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={e => {
        e.stopPropagation();
        onClick(e);
      }}
      className={cn(
        'absolute inset-y-0 right-1 my-auto grid size-6 shrink-0 cursor-pointer place-items-center rounded-(--radius-sm) text-muted-soft outline-none hover:bg-floor-hover hover:text-ink focus-visible:bg-floor-hover focus-visible:text-ink',
        className,
      )}
    >
      {unsaved && (
        <span className="size-2 rounded-full bg-current group-hover/tab:hidden group-focus-within/tab:hidden" />
      )}
      <Icon
        size={12}
        className={
          unsaved
            ? 'hidden group-hover/tab:block group-focus-within/tab:block'
            : undefined
        }
      />
    </button>
  );
}
