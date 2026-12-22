import type {Handlers} from '@n8n-werk/host';

import type {AppBrowser} from '../browser';

type BrowserHandlers = Pick<
  Handlers,
  | 'browserTabs'
  | 'browserOpen'
  | 'browserClose'
  | 'browserNavigate'
  | 'browserGo'
  | 'browserSetBounds'
  | 'browserSetCurrent'
  | 'browserThumb'
>;

/** The browser tabs' controls: only on the computer showing the window. */
export function browserHandlers(browser: AppBrowser): BrowserHandlers {
  return {
    browserTabs: () => browser.list(),
    browserOpen: threadId => browser.open(threadId),
    browserClose: id => browser.close(id),
    browserNavigate: (id, url, options) => browser.navigate(id, url, options),
    browserGo: (id, where) => browser.go(id, where),
    browserSetBounds: (id, bounds) => browser.setBounds(id, bounds),
    browserSetCurrent: id => browser.setCurrent(id),
    browserThumb: id => browser.thumb(id),
  };
}
