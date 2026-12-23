import type {AppHandlers} from '../create-host';

/**
 * Calls only a desktop app serves (terminals, tabs, its dev-data switch). The dispatcher already refuses them for
 * remote clients; these answer anything that slips past the same way.
 */
export const noAppHandlers = new Proxy({} as AppHandlers, {
  get: (_, name) => () => {
    throw new Error(
      `${String(name)} only works in the desktop app on the computer running the host.`,
    );
  },
});
