import type {BranchPr} from '@n8n-werk/protocol/host-api/types';

import {prSignals} from './pr-signals';

export type PrGroupKey =
  | 'changes'
  | 'failing'
  | 'approved'
  | 'open'
  | 'draft'
  | 'none'
  | 'merged'
  | 'closed';

/** A section of the Threads list grouped by pull request state. */
export interface PrGroup {
  key: PrGroupKey;
  label: string;
  worktreeIds: string[];
  mainThreadIds: string[];
  defaultFolded: boolean;
}

const ORDER: readonly {
  key: PrGroupKey;
  label: string;
  defaultFolded: boolean;
}[] = [
  {key: 'changes', label: 'Changes requested', defaultFolded: false},
  {key: 'failing', label: 'CI failing', defaultFolded: false},
  {key: 'approved', label: 'Approved', defaultFolded: false},
  {key: 'open', label: 'Open', defaultFolded: false},
  {key: 'draft', label: 'Draft', defaultFolded: false},
  {key: 'none', label: 'No PR', defaultFolded: false},
  {key: 'merged', label: 'Merged', defaultFolded: true},
  {key: 'closed', label: 'Closed', defaultFolded: true},
];

function bucketOf(pr: BranchPr | null | undefined): PrGroupKey {
  if (!pr) return 'none';
  if (pr.state === 'merged') return 'merged';
  if (pr.state === 'closed') return 'closed';

  const {dot, approved, changes} = prSignals(pr);
  if (changes) return 'changes';
  if (dot === 'failure') return 'failing';
  if (approved) return 'approved';
  if (pr.state === 'draft') return 'draft';

  return 'open';
}

/**
 * Groups worktrees by their GitHub PR state (using the PR data #73 already loads), so non-Linear users also get
 * status-based sidebar grouping. Main-checkout threads live under No PR. Merged and Closed start folded.
 * No PR is listed even when empty, as the main checkout shows there; `emptyFallback: false` leaves it out then, for a
 * project without the main checkout.
 */
export function groupByPr({
  worktrees,
  mainThreads,
  prs,
  emptyFallback = true,
}: {
  worktrees: readonly {id: string}[];
  mainThreads: readonly {id: string}[];
  prs: Record<string, BranchPr | null | undefined>;
  emptyFallback?: boolean;
}): PrGroup[] {
  const map = new Map<PrGroupKey, PrGroup>(
    ORDER.map(o => [
      o.key,
      {
        key: o.key,
        label: o.label,
        worktreeIds: [],
        mainThreadIds: [],
        defaultFolded: o.defaultFolded,
      },
    ]),
  );

  for (const w of worktrees) {
    map.get(bucketOf(prs[w.id]))!.worktreeIds.push(w.id);
  }

  for (const t of mainThreads) {
    map.get('none')!.mainThreadIds.push(t.id);
  }

  return ORDER.map(o => map.get(o.key)!).filter(
    g =>
      g.worktreeIds.length > 0 ||
      (g.key === 'none' && (emptyFallback || g.mainThreadIds.length > 0)),
  );
}
