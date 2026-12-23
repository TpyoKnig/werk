import type {NetworkAccess} from '@n8n-werk/protocol';

import type {ThreadMeta} from '../stores/workspace/types';

/**
 * The network a PR review's run is held to, whatever its own or the app's: none for a fork's reviewer and for the
 * diagram runner (which only reads), so nothing they're talked into reading can be sent anywhere. Undefined
 * for other threads, which keep theirs.
 */
export function prRunNetwork(
  meta: Pick<ThreadMeta, 'reviewOf' | 'reviewMode'>,
  parent?: Pick<ThreadMeta, 'prReview'>,
): NetworkAccess | undefined {
  if (!meta.reviewOf) return undefined;
  if (meta.reviewMode === 'pr-fork' || meta.reviewMode === 'slots')
    return 'off';

  // A reviewer of a PR review that lost its mode is taken for a fork's (see `reviewSessionFor`).
  return !meta.reviewMode && parent?.prReview ? 'off' : undefined;
}

/** {@link prRunNetwork} for a thread by id, its parent looked up in `store`. */
export function prRunNetworkOf(
  store: {thread(id: string): ThreadMeta | undefined},
  threadId: string | null | undefined,
): NetworkAccess | undefined {
  const meta = threadId ? store.thread(threadId) : undefined;
  if (!meta?.reviewOf) return undefined;

  return prRunNetwork(meta, store.thread(meta.reviewOf));
}
