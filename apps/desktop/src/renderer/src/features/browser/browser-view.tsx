import type {BrowserTab} from '@n8n-werk/protocol/host-api/ipc';
import {cn} from 'cn';
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ExternalLinkIcon,
  RotateCwIcon,
  XIcon,
} from 'lucide-react';
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

import {IconButton} from '@/features/artifacts/parts';
import {local as localApi} from '@/lib/host';

import {browserTitle} from './browser-tabs';

const POPUPS =
  '[data-slot="dropdown-menu-content"], [data-slot="popover-content"], [data-slot="select-content"], [data-slot="dialog-overlay"], [data-slot="dialog-content"], [data-slot="pane-drop"], [role="menu"], [role="listbox"]';

/** Whether an open menu, popover, select or dialog, or a pane's drop area while a tab is dragged, reaches into `area`. */
const popupOverlaps = (area: DOMRect): boolean => {
  for (const p of document.querySelectorAll(POPUPS)) {
    const r = p.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    if (
      r.left < area.right &&
      r.right > area.left &&
      r.top < area.bottom &&
      r.bottom > area.top
    )
      return true;
  }

  return false;
};

/**
 * A browser tab, laid out like every artifact: the header names it, and the page sits in the same framed area. The
 * page is a native view over the window, so its slot reports where it sits whenever it moves, and nothing while the
 * tab is hidden.
 */
export function BrowserView({
  tab,
  active,
  focused,
  aside,
  onBack,
}: {
  tab: BrowserTab;
  active: boolean;
  /** It has the keyboard too: with the thread area split, a page in another pane doesn't. */
  focused: boolean;
  /** Shown beside the page, e.g. what the agent needs from the user; the page narrows to make room. */
  aside?: ReactNode;
  /** Brings the conversation to the front, leaving the tab open. */
  onBack: () => void;
}) {
  const local = localApi();
  const root = useRef<HTMLDivElement>(null);
  const slot = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const [address, setAddress] = useState(tab.url);
  const [editing, setEditing] = useState(false);
  const id = tab.id;

  useEffect(() => {
    if (!editing) setAddress(tab.url);
  }, [tab.url, editing]);

  // Like an artifact, the tab takes focus when it comes to the front; an empty one goes to its address bar.
  useEffect(() => {
    if (!focused) return;
    if (tab.url) root.current?.focus();
    else field.current?.focus();
    // Only on coming to the front, not each time the page changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focused]);

  // The page in front of the pane in focus is the one the thread's agent acts in. Said as it comes there, not each
  // time it's placed: beside another page in view, both are placed again whenever the panes change.
  useEffect(() => {
    if (focused) void local?.browserSetCurrent(id).catch(() => undefined);
  }, [focused, local, id]);

  useLayoutEffect(() => {
    const el = slot.current;
    if (!local || !el) return;

    if (!active) {
      void local.browserSetBounds(id, null);

      return;
    }

    let last = '';

    const report = () => {
      const r = el.getBoundingClientRect();
      const b = {
        x: Math.max(0, r.left),
        y: Math.max(0, r.top),
        width: Math.max(0, r.width),
        height: Math.max(0, r.height),
      };

      // The page is a native view drawn above the whole renderer, so a menu or dialog that reaches into
      // it would be hidden behind it. Hide the page while one does.
      const covered = popupOverlaps(r);
      const key = covered ? 'hidden' : `${b.x},${b.y},${b.width},${b.height}`;
      if (key === last) return;
      last = key;
      void local.browserSetBounds(id, covered ? null : b);
    };

    report();
    let rafId = 0;

    const scheduleReport = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        report();
      });
    };

    const observer = new ResizeObserver(scheduleReport);
    observer.observe(el);
    observer.observe(document.documentElement);
    // Popups mount in portals as direct children of body; avoid subtree observation so
    // streaming tokens in the transcript don't trigger layout reads on every DOM mutation.
    const popups = new MutationObserver(scheduleReport);
    popups.observe(document.body, {
      childList: true,
    });

    // The sidebar resizing moves the slot without resizing it.
    const timer = setInterval(report, 500);

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      observer.disconnect();
      popups.disconnect();
      clearInterval(timer);
      void local.browserSetBounds(id, null).catch(() => undefined);
    };
  }, [active, local, id]);

  if (!local) return null;

  const go = (where: 'back' | 'forward' | 'reload' | 'stop') =>
    void local.browserGo(id, where).catch((err: Error) => console.error(err));

  return (
    <div
      ref={root}
      tabIndex={-1}
      role="tabpanel"
      aria-label={browserTitle(tab)}
      onKeyDown={e => {
        if (e.key !== 'Escape' || e.target === field.current) return;
        e.preventDefault();
        onBack();
      }}
      className="absolute inset-0 flex flex-col bg-surface-soft outline-none"
    >
      {/* The tab names the page and closes it; this bar moves around in it. */}
      <div className="flex items-center gap-3 px-4 py-2">
        <form
          className="flex min-w-0 flex-1 items-center gap-1"
          onSubmit={e => {
            e.preventDefault();
            const url = address.trim();
            if (!url) return;
            field.current?.blur();
            void local
              .browserNavigate(id, url)
              .catch((err: Error) => console.error(err));
          }}
        >
          <IconButton
            label="Back"
            onClick={() => go('back')}
            className={cn('size-7', !tab.canGoBack && 'opacity-40')}
          >
            <ArrowLeftIcon size={14} />
          </IconButton>
          <IconButton
            label="Forward"
            onClick={() => go('forward')}
            className={cn('size-7', !tab.canGoForward && 'opacity-40')}
          >
            <ArrowRightIcon size={14} />
          </IconButton>
          <IconButton
            label={tab.loading ? 'Stop' : 'Reload'}
            onClick={() => go(tab.loading ? 'stop' : 'reload')}
            className="size-7"
          >
            {tab.loading ? <XIcon size={14} /> : <RotateCwIcon size={14} />}
          </IconButton>
          <input
            ref={field}
            aria-label="Address"
            value={address}
            placeholder="Search or enter an address"
            spellCheck={false}
            className="h-7 min-w-0 flex-1 rounded-full bg-surface px-3 type-small text-ink ring-1 ring-hairline-soft outline-none placeholder:text-muted-soft focus:ring-hairline-strong"
            onChange={e => setAddress(e.target.value)}
            onFocus={e => {
              setEditing(true);
              e.target.select();
            }}
            onBlur={() => setEditing(false)}
            onKeyDown={e => {
              if (e.key !== 'Escape') return;
              setAddress(tab.url);
              e.currentTarget.blur();
            }}
          />
        </form>
        {/^https?:\/\//.test(tab.url) && (
          // The window's open handler sends http(s) links to the system browser.
          <IconButton
            label="Open in your browser"
            onClick={() => window.open(tab.url, '_blank')}
            className="size-7"
          >
            <ExternalLinkIcon size={14} />
          </IconButton>
        )}
      </div>

      {/* The same frame as an artifact's page. */}
      <div className="relative flex min-h-0 flex-1 flex-col gap-3 px-4 pt-1 pb-4">
        <div
          ref={slot}
          className={cn(
            'min-h-0 w-full flex-1 overflow-hidden rounded-[10px] shadow-(--shadow-md) ring-1 ring-hairline-soft',
            tab.url ? 'bg-white' : 'bg-surface',
          )}
        >
          {!tab.url && (
            <div className="flex size-full items-center justify-center px-6 text-center type-small text-muted-ink">
              Enter an address above, or ask the agent to open a page.
            </div>
          )}
        </div>
        {aside}
      </div>
    </div>
  );
}
