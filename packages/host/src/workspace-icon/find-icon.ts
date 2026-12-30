import {resolve} from 'node:path';

import type {AppContext} from '../app-context';
import {insideFoldersRoot} from '../folders-root';
import {mapLimit} from '../map-limit';
import {findRepoLogo} from './repo-logo';

/** Workspaces looked at together: an import can bring in dozens, and the app is in use meanwhile. */
const AT_ONCE = 3;

/** The logo of the repository in `folder`, as a workspace icon's data URL, or null when there is none. Never throws. */
export async function logoIn(
  ctx: AppContext,
  folder: string,
): Promise<string | null> {
  // Resolved first, so what is checked is what is looked in: git would follow a link before the `..` after it.
  const dir = resolve(folder);
  // As when a workspace is made: a cloud host has no folders, and a server's must be inside its root.
  if (ctx.env.cloudOnly || !insideFoldersRoot(ctx.env.foldersRoot, dir))
    return null;

  // A plain folder, which can be anything, even the user's home, isn't searched: git turns it down.
  return findRepoLogo(dir, ctx.env.images).catch(() => null);
}

/**
 * Gives new workspaces their repository's logo, in the background, where the user didn't pick an icon; one without a
 * logo keeps its random icon. The first folder decides, as it does the workspace's name. Never throws.
 */
export async function findWorkspaceIcons(
  ctx: AppContext,
  ids: readonly string[],
): Promise<void> {
  const {store} = ctx;

  await mapLimit(ids, AT_ONCE, async id => {
    if (!store.awaitsIcon(id)) return;
    const source = store.workspace(id)?.sources[0];
    const logo =
      source?.kind === 'folder' && source.path
        ? await logoIn(ctx, source.path)
        : null;

    if (store.settleIcon(id, logo)) ctx.broadcastWorkspace();
  });
}
