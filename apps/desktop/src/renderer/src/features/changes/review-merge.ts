import type {SavedReviewComment} from '@n8n-werk/protocol/host-api/review';

type Marked = Pick<SavedReviewComment, 'id' | 'recheck' | 'sha'>;

/**
 * The window's comments, with the host's word on which need another look. Updating a PR review marks comments made on
 * an older head (`recheck`); the window keeps its own comments, and takes only that mark from the host, so its next
 * save doesn't drop it. The mark is taken only for the head the window's comment is on: a comment re-confirmed here
 * (moved to the new head) keeps its confirmation when the host's state from before that save comes in.
 */
export function withHostRecheck<C extends Marked>(
  local: C[],
  host: Marked[],
): C[] {
  const marked = new Map(host.map(c => [c.id, c]));
  let changed = false;

  const next = local.map(c => {
    const theirs = marked.get(c.id);
    if (!theirs || theirs.sha !== c.sha) return c;
    const recheck = theirs.recheck;
    if (recheck === c.recheck) return c;
    changed = true;
    const {recheck: _old, ...rest} = c;

    return (recheck ? {...rest, recheck} : rest) as C;
  });

  return changed ? next : local;
}

/** The comments without the given ones, e.g. those a posted review just sent. */
export function withoutComments<C extends {id: string}>(
  comments: C[],
  ids: ReadonlySet<string>,
): C[] {
  return comments.filter(c => !ids.has(c.id));
}

/** A held comment confirmed for the head shown: it goes out with the next review. */
export function reconfirmed<C extends Marked>(
  comments: C[],
  id: string,
  sha: string,
): C[] {
  return comments.map(c => (c.id === id ? {...c, sha, recheck: false} : c));
}
