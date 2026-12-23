import {
  AlertCircleIcon,
  CheckIcon,
  GitMergeIcon,
  GitPullRequestClosedIcon,
  GitPullRequestDraftIcon,
  GitPullRequestIcon,
  MessageSquareIcon,
} from 'lucide-react';
import {type ComponentProps, type ReactNode, useMemo} from 'react';

import {useFeatureFlag} from '@/features/feature-flags';
import {cn} from '@/lib/utils';

import {groupByPr, type PrGroupKey} from './group-by-pr';
import {folderFoldScope, usePlaceFolds} from './place-folds';
import {PlaceTree} from './place-tree';
import {SidebarFold, SidebarFoldRow} from './sidebar-parts';
import {useMainDraft} from './use-main-draft';

function PrGroupIcon({kind}: {kind: PrGroupKey}): ReactNode {
  switch (kind) {
    case 'changes':
      return (
        <MessageSquareIcon
          size={12}
          className="mr-0.5 shrink-0 text-warning-ink"
        />
      );
    case 'failing':
      return (
        <AlertCircleIcon size={12} className="mr-0.5 shrink-0 text-danger" />
      );
    case 'approved':
      return (
        <CheckIcon
          size={12}
          strokeWidth={2.5}
          className="mr-0.5 shrink-0 text-success-ink"
        />
      );
    case 'open':
      return (
        <GitPullRequestIcon
          size={12}
          className="mr-0.5 shrink-0 text-success-ink"
        />
      );
    case 'draft':
      return (
        <GitPullRequestDraftIcon
          size={12}
          className="mr-0.5 shrink-0 text-muted-soft"
        />
      );
    case 'merged':
      return (
        <GitMergeIcon size={12} className="mr-0.5 shrink-0 text-violet-500" />
      );
    case 'closed':
      return (
        <GitPullRequestClosedIcon
          size={12}
          className="mr-0.5 shrink-0 text-danger"
        />
      );
    default:
      return null;
  }
}

/**
 * A machine's places grouped by GitHub PR status: Changes requested, CI failing, Approved, Open, Draft, No PR,
 * Merged (folded), and Closed (folded). Works with or without Linear.
 */
export function PrGroupedTree(
  props: Omit<ComponentProps<typeof PlaceTree>, 'group'>,
): ReactNode {
  const {shared, placement: pl, prs} = props;
  const {project, threads, activeThreadId, draftPlace} = shared;
  const [folds, setFolded] = usePlaceFolds(project.id);
  const projectsOn = useFeatureFlag('projects');
  const hasMainDraft = useMainDraft(shared, pl);

  const groups = useMemo(() => {
    const worktrees = shared.visibleWorktrees.filter(
      w => (w.placement ?? 'local') === pl,
    );

    return groupByPr({
      worktrees,
      mainThreads: threads.filter(
        t => t.worktreeId === null && t.placement === pl,
      ),
      prs: prs ?? {},
      // Outside Default there is no main checkout to list, so an empty fallback group only stays for a thread being
      // drafted in the project or a worktree being made.
      emptyFallback:
        shared.groupId === 'default' ||
        hasMainDraft ||
        shared.creating.some(
          c => c.groupId === shared.groupId && c.placement === pl,
        ),
    }).map(g => {
      const ids = new Set(g.worktreeIds);
      const main = new Set(g.mainThreadIds);

      return {
        ...g,
        worktrees: worktrees.filter(w => ids.has(w.id)),
        threads: threads.filter(t =>
          t.worktreeId === null ? main.has(t.id) : ids.has(t.worktreeId),
        ),
      };
    });
  }, [
    shared.visibleWorktrees,
    threads,
    prs,
    pl,
    shared.groupId,
    shared.creating,
    hasMainDraft,
  ]);

  return (
    <>
      {groups.map((g, i) => {
        const foldKey = `${folderFoldScope(pl, shared.groupId)}:pr:${g.defaultFolded ? 'open' : 'folded'}:${g.key}`;
        const open = g.defaultFolded ? folds.has(foldKey) : !folds.has(foldKey);
        const mainDraft = g.key === 'none' && draftPlace === pl;
        const shown = open
          ? g.worktrees
          : g.worktrees.filter(
              w =>
                w.id === draftPlace ||
                g.threads.some(
                  t => t.worktreeId === w.id && t.id === activeThreadId,
                ),
            );

        const shownThreads = open
          ? g.threads
          : g.threads.filter(t =>
              t.worktreeId === null
                ? t.id === activeThreadId
                : shown.some(w => w.id === t.worktreeId),
            );

        const count =
          g.worktrees.length +
          (shared.groupId === 'default' ? 0 : g.mainThreadIds.length);

        return (
          <div
            key={g.key}
            className={cn(
              i > 0 && 'mt-1 border-t border-hairline-soft pt-1',
              i > 0 && !projectsOn && '-ml-2 pl-2',
            )}
          >
            <SidebarFoldRow
              className={cn(
                g.defaultFolded &&
                  !open &&
                  'opacity-[0.72] transition-opacity duration-(--duration-fast) hover:opacity-100 dark:opacity-[0.52] dark:hover:opacity-[0.92]',
              )}
            >
              <SidebarFold
                open={open}
                count={count}
                onClick={() =>
                  setFolded(foldKey, g.defaultFolded ? !open : open)
                }
                className="min-w-0"
              >
                <PrGroupIcon kind={g.key} />
                <span className="min-w-0 truncate">{g.label}</span>
              </SidebarFold>
            </SidebarFoldRow>
            {(open ||
              shownThreads.length > 0 ||
              shown.length > 0 ||
              mainDraft) && (
              <PlaceTree
                {...props}
                group={
                  g.key !== 'none'
                    ? 'status'
                    : open
                      ? 'no-issue'
                      : 'no-issue-folded'
                }
                listed={new Set(shown.map(w => w.id))}
                shared={{...shared, threads: shownThreads}}
                hideClosedSection
              />
            )}
          </div>
        );
      })}
    </>
  );
}
