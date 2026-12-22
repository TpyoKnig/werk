import type {
  BranchPr,
  Placement,
  Worktree,
} from '@n8n-werk/protocol/host-api/types';

export type WorktreePrs = Record<string, BranchPr | null>;

export function projectPrRows<T extends Pick<Worktree, 'id'>>(
  trees: T[],
  prs: WorktreePrs,
): {pr: BranchPr; trees: T[]}[] {
  const rows = new Map<string, {pr: BranchPr; trees: T[]}>();

  for (const tree of trees) {
    const pr = prs[tree.id];
    if (!pr || (pr.state !== 'open' && pr.state !== 'draft')) continue;
    const existing = rows.get(pr.url);
    if (existing) existing.trees.push(tree);
    else rows.set(pr.url, {pr, trees: [tree]});
  }

  return [...rows.values()];
}

export function needsAttention({pr}: {pr: BranchPr}): boolean {
  return pr.review === 'changes' || pr.checks === 'failure';
}

export function projectPrBatches(
  trees: Pick<Worktree, 'id' | 'placement'>[],
): [Placement, string[]][] {
  const ids: Record<Placement, string[]> = {local: [], cloud: []};
  for (const tree of trees) ids[tree.placement ?? 'local'].push(tree.id);
  const batches: [Placement, string[]][] = [];
  if (ids.local.length) batches.push(['local', ids.local.sort()]);
  if (ids.cloud.length) batches.push(['cloud', ids.cloud.sort()]);

  return batches;
}
