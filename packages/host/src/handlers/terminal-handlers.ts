import type {AppContext, Place} from '../app-context';
import type {Handlers} from '../dispatcher';
import type {ShellTarget} from '../terminals/host-terminals';

export type TerminalHandlers = Pick<
  Handlers,
  | 'getTabs'
  | 'openTerminalTab'
  | 'restartTab'
  | 'renameTab'
  | 'closeTab'
  | 'adoptTabs'
  | 'terminalSnapshot'
  | 'terminalWrite'
  | 'terminalResize'
  | 'terminalClear'
>;

/** Terminals on the computer the user sits at are the desktop app's; it answers for those places itself. */
const NOT_HERE =
  "Terminals on your computer open in the desktop app. This one can only open them on a project's cloud machine.";

/**
 * Terminal tabs on projects' cloud machines. Every client of the host (the desktop app, the web app) gets the same tabs
 * and the same shells. On a cloud-only host every place is the cloud machine's.
 */
export function terminalHandlers(ctx: AppContext): TerminalHandlers {
  const {terminals} = ctx;
  const inCloud = (place: Place) =>
    place.placement === 'cloud' || Boolean(ctx.env.cloudOnly);

  const target = (place: Place, index: number): ShellTarget => {
    const box = ctx.cloud.place(place.workspaceId, place.worktreeId);
    const folder = box.mounts[index];
    if (!folder) throw new Error("That folder isn't in this project anymore.");

    return {
      folder: {name: folder.name, path: folder.path},
      open: spec => box.openPty(spec),
      gitToken: host => ctx.cloud.gitToken(host),
      gitTokenHost: () => ctx.cloud.gitTokenHost,
      gitOrigins: () => box.gitOrigins(),
    };
  };

  /** Which of the checkout's folders a tab's shell started in, so a restart starts in the same one. */
  const indexOf = (place: Place, id: string) => {
    const tab = terminals.list(place).find(t => t.id === id);
    if (!tab) throw new Error('Tab not found.');
    const box = ctx.cloud.place(place.workspaceId, place.worktreeId);

    return Math.max(
      0,
      box.mounts.findIndex(m => m.path === tab.folder.path),
    );
  };

  return {
    getTabs(place) {
      return inCloud(place) ? terminals.list(place) : [];
    },

    openTerminalTab(place, owner, index = 0) {
      if (!inCloud(place)) throw new Error(NOT_HERE);

      return terminals.openTerminal(place, target(place, index), owner);
    },

    restartTab(place, id) {
      if (!inCloud(place)) throw new Error(NOT_HERE);

      return terminals.restart(place, id, target(place, indexOf(place, id)));
    },

    renameTab(place, id, title) {
      if (inCloud(place)) terminals.rename(place, id, title);
    },

    closeTab(place, id) {
      if (inCloud(place)) terminals.closeTab(place, id);
    },

    adoptTabs(place, from, to) {
      if (inCloud(place)) terminals.adopt(place, from, to);
    },

    terminalSnapshot(id) {
      return terminals.snapshot(id);
    },

    terminalWrite(id, data) {
      terminals.write(id, data);
    },

    terminalResize(id, cols, rows) {
      terminals.resize(id, cols, rows);
    },

    terminalClear(id) {
      terminals.clear(id);
    },
  };
}
