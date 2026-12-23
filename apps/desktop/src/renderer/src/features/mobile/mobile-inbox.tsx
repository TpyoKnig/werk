import type {Project, ThreadSummary} from '@n8n-werk/protocol/host-api/types';
import {memo, useMemo} from 'react';

import {NEED_DOT, sideNeed} from '@/features/sidebar/thread-needs';

import {
  FilterChip,
  SectionHeader,
  ThreadOriginFilter,
} from './mobile-primitives';
import {MobileThreadRow} from './mobile-rows';
import {
  ADD_ON_COMPUTER,
  type InboxFilter,
  partitionThreads,
  RECENT_PAGE,
  type ThreadOrigin,
  threadStateKey,
} from './mobile-types';

export const MobileInboxView = memo(function MobileInboxView({
  projectsCount,
  projectById,
  worktreeNameById,
  isCloudOnly,
  cloudThreads,
  localThreads,
  origin,
  onOriginChange,
  filter,
  onFilterChange,
  recentLimit,
  onShowMore,
  onShowFewer,
  onOpenThread,
  onThreadActions,
  onNewProject,
  onNewThread,
}: {
  projectsCount: number;
  projectById: Map<string, Project>;
  worktreeNameById: Map<string, string>;
  isCloudOnly: boolean;
  cloudThreads: ThreadSummary[];
  localThreads: ThreadSummary[];
  origin: ThreadOrigin;
  onOriginChange: (origin: ThreadOrigin) => void;
  filter: InboxFilter;
  onFilterChange: (filter: InboxFilter) => void;
  recentLimit: number;
  onShowMore: () => void;
  onShowFewer: () => void;
  onOpenThread: (threadId: string) => void;
  onThreadActions?: (thread: ThreadSummary) => void;
  /** Absent where workspaces can only be added on the computer running the app. */
  onNewProject?: () => void;
  onNewThread: () => void;
}) {
  const filteredByOrigin = useMemo(
    () =>
      !isCloudOnly
        ? cloudThreads.concat(localThreads)
        : origin === 'cloud'
          ? cloudThreads
          : localThreads,
    [isCloudOnly, origin, cloudThreads, localThreads],
  );

  const counts = useMemo(() => {
    let waiting = 0;
    let running = 0;
    let failed = 0;
    let unread = 0;

    for (const t of filteredByOrigin) {
      const state = threadStateKey(t);
      if (state === 'waiting') waiting += 1;
      else if (state === 'running') running += 1;
      else if (state === 'failed') failed += 1;
      else if (state === 'unread') unread += 1;
    }

    return {waiting, running, failed, unread};
  }, [filteredByOrigin]);

  const filteredThreads = useMemo(() => {
    if (filter === 'all') return filteredByOrigin;

    return filteredByOrigin.filter(t => threadStateKey(t) === filter);
  }, [filteredByOrigin, filter]);

  const {attention, recent} = useMemo(
    () => partitionThreads(filteredThreads),
    [filteredThreads],
  );

  const cloudNeed = useMemo(() => sideNeed(cloudThreads), [cloudThreads]);
  const localNeed = useMemo(() => sideNeed(localThreads), [localThreads]);

  const emptyMessage =
    projectsCount === 0
      ? onNewProject
        ? 'Add a workspace to start a thread.'
        : ADD_ON_COMPUTER
      : filter !== 'all'
        ? 'No threads match this filter.'
        : !isCloudOnly
          ? 'No threads yet. Start a new thread to get going.'
          : origin === 'cloud'
            ? 'No cloud threads yet. Start one to run in the cloud.'
            : 'No local threads synced yet.';

  return (
    <div className="flex flex-col">
      {isCloudOnly && (
        <div className="px-4 pt-3 pb-1.5">
          <ThreadOriginFilter
            origin={origin}
            cloudCount={cloudThreads.length}
            localCount={localThreads.length}
            cloudDot={cloudNeed?.dot ?? null}
            localDot={localNeed?.dot ?? null}
            onChange={onOriginChange}
          />
        </div>
      )}

      {filteredByOrigin.length > 0 && (
        <div className="flex items-center gap-1.5 overflow-x-auto px-4 pt-2 pb-2 [scrollbar-width:none]">
          <FilterChip
            label="All"
            count={filteredByOrigin.length}
            active={filter === 'all'}
            onClick={() => onFilterChange('all')}
          />
          {counts.waiting > 0 && (
            <FilterChip
              label="Needs input"
              count={counts.waiting}
              dot={NEED_DOT.waiting}
              active={filter === 'waiting'}
              onClick={() => onFilterChange('waiting')}
            />
          )}
          {counts.running > 0 && (
            <FilterChip
              label="Running"
              count={counts.running}
              dot={NEED_DOT.running}
              active={filter === 'running'}
              onClick={() => onFilterChange('running')}
            />
          )}
          {counts.failed > 0 && (
            <FilterChip
              label="Failed"
              count={counts.failed}
              dot={NEED_DOT.failed}
              active={filter === 'failed'}
              onClick={() => onFilterChange('failed')}
            />
          )}
          {counts.unread > 0 && (
            <FilterChip
              label="Finished"
              count={counts.unread}
              dot={NEED_DOT.unread}
              active={filter === 'unread'}
              onClick={() => onFilterChange('unread')}
            />
          )}
        </div>
      )}

      {attention.length > 0 && (
        <section className="mb-1">
          <SectionHeader label="Needs attention" count={attention.length} />
          <div className="flex flex-col">
            {attention.map((t, i) => (
              <MobileThreadRow
                key={t.id}
                thread={t}
                project={projectById.get(t.projectId)}
                worktreeName={
                  t.worktreeId ? worktreeNameById.get(t.worktreeId) : undefined
                }
                readOnly={isCloudOnly && t.placement !== 'cloud'}
                divider={i < attention.length - 1}
                onOpen={onOpenThread}
                onActions={onThreadActions}
              />
            ))}
          </div>
        </section>
      )}

      {filteredThreads.length === 0 ? (
        <section>
          <div className="flex flex-col items-start gap-2.5 px-4 py-8">
            <p className="type-small text-muted-ink">{emptyMessage}</p>
            <div className="flex flex-wrap items-center gap-2">
              {filter !== 'all' ? (
                <button
                  type="button"
                  onClick={() => onFilterChange('all')}
                  className="min-h-[36px] rounded-[var(--radius-control)] border border-hairline bg-surface px-3.5 py-1.5 text-[12.5px] font-medium text-ink transition-colors hover:bg-floor-hover"
                >
                  Show all threads
                </button>
              ) : (
                <>
                  {(projectsCount === 0
                    ? onNewProject
                    : !isCloudOnly || origin === 'cloud') && (
                    <button
                      type="button"
                      onClick={() =>
                        projectsCount === 0 ? onNewProject?.() : onNewThread()
                      }
                      className="min-h-[36px] rounded-[var(--radius-control)] bg-ink px-4 py-1.5 text-[12.5px] font-medium text-surface transition-colors hover:bg-ink/85"
                    >
                      {projectsCount === 0
                        ? 'Add workspace'
                        : isCloudOnly
                          ? 'New cloud thread'
                          : 'New thread'}
                    </button>
                  )}
                  {isCloudOnly &&
                    origin === 'cloud' &&
                    localThreads.length > 0 && (
                      <button
                        type="button"
                        onClick={() => onOriginChange('local')}
                        className="min-h-[36px] rounded-[var(--radius-control)] border border-hairline bg-surface px-3.5 py-1.5 text-[12.5px] font-medium text-ink transition-colors hover:bg-floor-hover"
                      >
                        View {localThreads.length}{' '}
                        {localThreads.length === 1
                          ? 'local thread'
                          : 'local threads'}
                      </button>
                    )}
                </>
              )}
            </div>
          </div>
        </section>
      ) : recent.length > 0 ? (
        <section>
          <SectionHeader label="Recent" count={recent.length} />
          <div className="flex flex-col">
            {recent.slice(0, recentLimit).map((t, i) => (
              <MobileThreadRow
                key={t.id}
                thread={t}
                project={projectById.get(t.projectId)}
                worktreeName={
                  t.worktreeId ? worktreeNameById.get(t.worktreeId) : undefined
                }
                readOnly={isCloudOnly && t.placement !== 'cloud'}
                divider={i < Math.min(recentLimit, recent.length) - 1}
                onOpen={onOpenThread}
                onActions={onThreadActions}
              />
            ))}
            {recent.length > recentLimit && (
              <button
                type="button"
                onClick={onShowMore}
                className="mx-4 mt-3 min-h-[40px] rounded-lg bg-floor py-2 text-[12.5px] font-medium text-muted-ink transition-colors hover:bg-floor-hover hover:text-ink"
              >
                Show more ({recent.length - recentLimit} left)
              </button>
            )}
            {recentLimit > RECENT_PAGE && (
              <button
                type="button"
                onClick={onShowFewer}
                className="mx-4 mt-1.5 min-h-[36px] py-1.5 text-[12px] text-muted-ink hover:text-ink"
              >
                Show fewer
              </button>
            )}
          </div>
        </section>
      ) : null}
    </div>
  );
});
