import type {
  Placement,
  Project,
  ProjectIssues,
  ThreadSummary,
} from '@n8n-werk/protocol/host-api/types';
import {type ComponentProps, type ReactNode, useContext, useMemo} from 'react';

import {useFeatureFlag} from '@/features/feature-flags';
import {groupByStatus} from '@/features/issues/group-by-status';
import {StatusIcon} from '@/features/issues/linear';
import {ProjectIssuesContext} from '@/features/issues/use-project-issues';
import {cn} from '@/lib/utils';

import {DraftItem} from './draft-item';
import {folderFoldScope, usePlaceFolds} from './place-folds';
import {PlaceTree} from './place-tree';
import {SidebarFold, SidebarFoldRow} from './sidebar-parts';
import {ThreadGroupItems} from './thread-group-items';
import {groupPlaceThreads} from './thread-groups';
import {useMainDraft} from './use-main-draft';

/**
 * A machine's places grouped by the status of their Linear issue: a caption per status (its icon, name and how many
 * places are in it) that folds it, and under it the usual place tree for just that status's worktrees and the main
 * checkout's threads linked to it. No issue comes first and holds the main checkout. Done and Canceled start folded;
 * folding is remembered like a place's.
 */
export function StatusGroupedTree(
  props: Omit<ComponentProps<typeof PlaceTree>, 'group'>,
): ReactNode {
  const {shared, placement: pl} = props;
  const {project, threads, activeThreadId, draftPlace} = shared;
  const issues = useContext(ProjectIssuesContext);
  const [folds, setFolded] = usePlaceFolds(project.id);
  const projectsOn = useFeatureFlag('projects');
  const hasMainDraft = useMainDraft(shared, pl);

  const placementWorktrees = useMemo(
    () => shared.visibleWorktrees.filter(w => (w.placement ?? 'local') === pl),
    [shared.visibleWorktrees, pl],
  );

  const isGit = props.status?.git === true || placementWorktrees.length > 0;

  const groups = useMemo(() => {
    const worktrees = placementWorktrees;

    return groupByStatus({
      worktrees: worktrees.map(w => ({
        id: w.id,
        issueId: issues?.worktrees[w.id] ?? null,
      })),
      mainThreads: threads
        .filter(t => t.worktreeId === null && t.placement === pl)
        .map(t => ({id: t.id, issueId: t.issue?.id ?? null})),
      issues: issues?.[pl] ?? null,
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
    placementWorktrees,
    threads,
    issues,
    pl,
    shared.groupId,
    shared.creating,
    hasMainDraft,
  ]);

  return (
    <>
      {groups.map((g, i) => {
        // Folds are kept by place; a group's key can't be taken for one. Done and Canceled remember being opened.
        const foldKey = `${folderFoldScope(pl, shared.groupId)}:${g.defaultFolded ? 'open' : 'folded'}:${g.key}`;
        const open = g.defaultFolded ? folds.has(foldKey) : !folds.has(foldKey);
        // Folded, it still shows the place being worked in, so the open thread or draft is never hidden: No issue's
        // main checkout too, while a thread is drafted there.
        const mainDraft = !g.status && draftPlace === pl;
        const shown = open
          ? g.worktrees
          : g.worktrees.filter(
              w =>
                draftPlace === w.id ||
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
          (g.status || !isGit || shared.groupId !== 'default'
            ? g.mainThreadIds.length
            : 0);

        return (
          // Each group starts like the sidebar's other sections: a full-strength hairline, 4px and a caption row.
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
                {g.status && (
                  <StatusIcon status={g.status} size={12} className="mr-0.5" />
                )}
                <span className="min-w-0 truncate">
                  {g.status?.name ?? 'No issue'}
                </span>
              </SidebarFold>
            </SidebarFoldRow>
            {(open ||
              shownThreads.length > 0 ||
              shown.length > 0 ||
              mainDraft) && (
              <PlaceTree
                {...props}
                // A folded group shows only what's open, without the Closed section.
                group={
                  g.status ? 'status' : open ? 'no-issue' : 'no-issue-folded'
                }
                // The whole project's worktrees stay in `shared`: the main checkout's merge and branch picker need them.
                listed={new Set(shown.map(w => w.id))}
                shared={{...shared, threads: shownThreads}}
              />
            )}
          </div>
        );
      })}
    </>
  );
}

/**
 * A plain (non-git) workspace's threads grouped by Linear issue status: a foldable caption per status
 * and its threads directly underneath, with No issue first holding unlinked threads and any active draft.
 */
export function PlainStatusGroupedList({
  groupId,
  project,
  placement,
  threads,
  activeThreadId,
  drafting,
  draftParentId,
  issues,
  onOpenThread,
}: {
  project: Project;
  groupId: string;
  placement: Placement;
  threads: ThreadSummary[];
  activeThreadId: string | null;
  drafting: boolean;
  draftParentId: string | null;
  issues: ProjectIssues | null;
  onOpenThread?: () => void;
}): ReactNode {
  const [folds, setFolded] = usePlaceFolds(project.id);
  const projectsOn = useFeatureFlag('projects');

  const groups = useMemo(() => {
    return groupByStatus({
      worktrees: [],
      mainThreads: threads.map(t => ({id: t.id, issueId: t.issue?.id ?? null})),
      issues,
    }).map(g => {
      const main = new Set(g.mainThreadIds);

      return {
        ...g,
        threads: threads.filter(t => main.has(t.id)),
      };
    });
  }, [threads, issues]);

  return (
    <>
      {groups.map((g, i) => {
        const foldKey = `${folderFoldScope(placement, groupId)}:${g.defaultFolded ? 'open' : 'folded'}:${g.key}`;
        const open = g.defaultFolded ? folds.has(foldKey) : !folds.has(foldKey);
        const mainDraft = !g.status && drafting && !draftParentId;
        const shownThreads = open
          ? g.threads
          : g.threads.filter(t => t.id === activeThreadId);

        const shownGroups = groupPlaceThreads(shownThreads);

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
                count={g.mainThreadIds.length}
                onClick={() =>
                  setFolded(foldKey, g.defaultFolded ? !open : open)
                }
                className="min-w-0"
              >
                {g.status && (
                  <StatusIcon status={g.status} size={12} className="mr-0.5" />
                )}
                <span className="min-w-0 truncate">
                  {g.status?.name ?? 'No issue'}
                </span>
              </SidebarFold>
            </SidebarFoldRow>
            {(open || shownGroups.length > 0 || mainDraft) && (
              <div className="mb-1.5">
                {!g.status && (
                  <ul className="mt-0.5 flex flex-col gap-px empty:hidden">
                    <DraftItem
                      project={project}
                      place={placement}
                      groupId={groupId}
                      active={mainDraft}
                      onOpen={onOpenThread}
                    />
                  </ul>
                )}
                {shownGroups.length > 0 && (
                  <ul className="mt-0.5 flex flex-col gap-px">
                    <ThreadGroupItems
                      project={project}
                      groups={shownGroups}
                      activeThreadId={activeThreadId}
                      draftParentId={drafting ? draftParentId : null}
                      onOpenThread={onOpenThread}
                    />
                  </ul>
                )}
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}
