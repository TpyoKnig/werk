interface ModBrowser {
  threadId: string;
  pending: Map<string, Promise<string>>;
  focus: Map<string, symbol>;
  opened?: Map<string, {id: string; url: string}>;
  view(): object;
  list(): Promise<readonly {id: string; url: string; threadId: string}[]>;
  open(): Promise<string | null>;
  close(id: string): void;
  navigate(
    id: string,
    url: string,
  ): Promise<{url: string; loadFailed?: boolean; redirected?: boolean}>;
  select(id: string): void;
  current(): boolean;
}

/** A panel may open a local tool, never a file, search or external browser. */
export async function openModTab(
  input: unknown,
  browser: ModBrowser,
): Promise<void> {
  const url =
    typeof input === 'string' && URL.canParse(input) ? new URL(input) : null;

  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  ) {
    throw new Error('Expected an HTTP(S) loopback URL without credentials.');
  }

  if (!browser.current()) throw new Error('Open a local thread first.');
  // Repeated clicks share navigation, but each click gets a new claim on focus.
  const {threadId, pending, focus} = browser;
  const view = browser.view();
  const request = Symbol();
  focus.set(threadId, request);
  const key = JSON.stringify([threadId, url.href]);
  const opening = pending.get(key) ?? findOrOpen(key, url.href, browser);
  pending.set(key, opening);

  try {
    const id = await opening;
    if (!browser.current()) throw new Error('The active thread changed.');

    // Selecting leaves the rail page. Wait for success and respect newer choices.
    if (focus.get(threadId) === request && browser.view() === view) {
      browser.select(id);
    }
  } finally {
    if (pending.get(key) === opening) pending.delete(key);
    if (focus.get(threadId) === request) focus.delete(threadId);
  }
}

async function findOrOpen(key: string, href: string, browser: ModBrowser) {
  // The renderer snapshot can lag behind a just-completed navigation.
  const tabs = await browser.list();
  if (!browser.current()) throw new Error('The active thread changed.');
  const existing = tabs.find(
    tab => tab.threadId === browser.threadId && tab.url === href,
  );

  if (existing) return existing.id;

  const remembered = browser.opened?.get(key);

  if (remembered) {
    const redirected = tabs.find(
      tab =>
        tab.threadId === browser.threadId &&
        tab.id === remembered.id &&
        tab.url === remembered.url,
    );

    if (redirected) return redirected.id;
    browser.opened?.delete(key);
  }

  const id = await browser.open();
  if (!id) throw new Error('Could not create a browser tab.');

  if (!browser.current()) {
    browser.close(id);
    throw new Error('The active thread changed.');
  }

  const result = await browser.navigate(id, href);

  if (result.loadFailed) {
    // Don't close a tab the user has already navigated elsewhere.
    if (!result.url || result.url === href) browser.close(id);
    throw new Error('Could not load the local tool.');
  }

  if (result.redirected && result.url && result.url !== href) {
    browser.opened?.set(key, {id, url: result.url});
  }

  return id;
}
