import type {BrowserTab} from '@n8n-werk/protocol/host-api/ipc';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useLayoutEffect,
} from 'react';

import {local as localApi} from '@/lib/host';
import {telemetry} from '@/lib/telemetry';

export const isBrowserTabId = (id: string): boolean =>
  id.startsWith('browser:');

/** What a browser tab is called in the path and its header. */
export const browserTitle = (t: BrowserTab): string =>
  (isBlank(t.url) ? '' : t.title || hostOf(t.url)) || 'New tab';

/** A page with nothing loaded yet, which Chromium titles with its URL. */
const isBlank = (url: string) => !url || url === 'about:blank';

/** The site a browser tab shows, which tells apart tabs of the same title. */
export const hostOf = (url: string) => {
  try {
    return url ? new URL(url).host : '';
  } catch {
    return '';
  }
};

const samePage = (a: BrowserTab, b: BrowserTab) =>
  a.url === b.url &&
  a.title === b.title &&
  a.loading === b.loading &&
  a.canGoBack === b.canGoBack &&
  a.canGoForward === b.canGoForward &&
  a.threadId === b.threadId;

/**
 * The browser tabs open in a thread. Main keeps every thread's tabs, like artifact tabs are kept while the app runs;
 * `onReveal` runs when the agent opens a page in the current thread, with the tab to bring to the front. `loaded`
 * once main has said which tabs there are: until then a tab that isn't among them may only be on its way.
 */
export function useBrowserTabs(
  threadId: string | null,
  onReveal: (id: string) => void,
  /** The user pressed or typed in a page of the current thread: the keyboard is in that page now. */
  onPressed?: (id: string) => void,
) {
  const [all, setAll] = useState<readonly BrowserTab[]>([]);
  // Where no page can open (the web app) there are none to wait for.
  const [loaded, setLoaded] = useState(() => !localApi());
  const reveal = useRef(onReveal);
  const pressed = useRef(onPressed);
  const thread = useRef(threadId);
  useLayoutEffect(() => {
    reveal.current = onReveal;
    pressed.current = onPressed;
    thread.current = threadId;
  });

  useEffect(() => {
    const local = localApi();
    if (!local) return;
    let live = true;
    const off = local.onBrowserChanged(
      ({tab, closed, reveal: show, pressed: byUser}) => {
        setAll(prev => {
          const rest = prev.filter(t => t.id !== tab.id);
          if (closed) return rest;
          const at = prev.findIndex(t => t.id === tab.id);
          // A press in the page says nothing new about it: nothing to draw again.
          if (at >= 0 && samePage(prev[at]!, tab)) return prev;

          return at < 0
            ? [...prev, tab]
            : [...rest.slice(0, at), tab, ...rest.slice(at)];
        });

        if (show && !closed && tab.threadId === thread.current)
          reveal.current(tab.id);
        if (byUser && !closed && tab.threadId === thread.current)
          pressed.current?.(tab.id);
      },
    );

    local
      .browserTabs()
      .then(tabs => {
        if (!live) return;
        setAll(tabs);
        setLoaded(true);
      })
      .catch(() => undefined);

    return () => {
      live = false;
      off();
    };
  }, []);

  const tabs = useMemo(
    () => (threadId ? all.filter(t => t.threadId === threadId) : []),
    [all, threadId],
  );

  /** Opens an empty browser tab in the thread; resolves to its id. */
  const open = useCallback(
    async (source: 'user' | 'mod' = 'user'): Promise<string | null> => {
      const local = localApi();
      if (!local || !threadId) return null;
      const tab = await local.browserOpen(threadId);
      telemetry.track('browser_opened', {source});
      setAll(prev => (prev.some(t => t.id === tab.id) ? prev : [...prev, tab]));

      return tab.id;
    },
    [threadId],
  );

  const close = useCallback((id: string) => {
    setAll(prev => prev.filter(t => t.id !== id));
    void localApi()
      ?.browserClose(id)
      .catch((err: unknown) => console.error(err));
  }, []);

  return {tabs, open, close, loaded};
}
