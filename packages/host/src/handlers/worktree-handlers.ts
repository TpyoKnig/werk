import type {AppContext} from '../app-context';
import type {Handlers} from '../dispatcher';
import {
  worktreeService,
  type WorktreeService,
} from '../worktrees/worktree-service';

type WorktreeHandlers = Pick<
  Handlers,
  | 'getWorktreeStatus'
  | 'getWorktreePrs'
  | 'createWorktree'
  | 'listBranches'
  | 'listPullRequests'
  | 'fetchBranches'
  | 'listOutsideWorktrees'
  | 'importWorktrees'
  | 'deleteOutsideWorktrees'
  | 'listLocalBranches'
  | 'checkoutLocal'
  | 'renameWorktree'
  | 'reorderWorktrees'
  | 'swapWithLocal'
  | 'openPlace'
  | 'syncWorktree'
  | 'syncCurrent'
  | 'pullCurrent'
  | 'checkDefaultBranch'
  | 'gitJob'
  | 'mergeWorktree'
  | 'mergeCurrent'
  | 'removeWorktree'
  | 'getConflicts'
  | 'resolveConflict'
  | 'finishConflicts'
  | 'abortConflicts'
>;

/** The worktree calls, forwarded to the worktree service; the git queue's jobs are run or dropped here. */
export function worktreeHandlers(
  ctx: AppContext,
  s: WorktreeService = worktreeService(ctx),
): WorktreeHandlers {
  return {
    getWorktreeStatus: s.status,
    async getWorktreePrs(...args) {
      const prs = await s.prs(...args);

      for (const [worktreeId, pr] of Object.entries(prs)) {
        if (pr) void ctx.linearTriggers.worktreePr(args[0], worktreeId, pr);
      }

      return prs;
    },
    createWorktree: async (projectId, opts) => {
      const result = await s.create(projectId, opts);
      ctx.telemetry.track('worktree_created', {
        kind: opts.placement === 'cloud' ? 'cloud' : 'local',
        source: 'user',
      });

      return result;
    },
    listBranches: s.branches,
    listPullRequests: s.pullRequests,
    fetchBranches: s.fetch,
    listOutsideWorktrees: s.outside,
    importWorktrees: s.importMany,
    deleteOutsideWorktrees: s.deleteOutside,
    listLocalBranches: s.localBranches,
    checkoutLocal: s.checkout,
    renameWorktree: s.rename,
    reorderWorktrees: s.reorder,
    swapWithLocal: s.swap,
    openPlace: s.open,
    syncWorktree: s.sync,
    syncCurrent: s.syncMain,
    pullCurrent: s.pullMain,
    checkDefaultBranch: s.checkDefaultBranch,
    mergeWorktree: async (projectId, worktreeId, strategy) => {
      const result = await s.merge(projectId, worktreeId, strategy);
      ctx.telemetry.track('worktree_merged', {source: 'user'});

      return result;
    },
    mergeCurrent: s.mergeMain,
    removeWorktree: s.remove,
    getConflicts: s.conflicts,
    resolveConflict: s.resolveConflict,
    finishConflicts: async place => {
      const result = await s.finishConflicts(place);
      ctx.telemetry.track('conflict_resolved', {resolution: 'manual'});

      return result;
    },
    abortConflicts: s.abortConflicts,
    gitJob(id, action) {
      if (action === 'run') ctx.gitQueue.runNow(id);
      else ctx.gitQueue.remove(id);
    },
  };
}
