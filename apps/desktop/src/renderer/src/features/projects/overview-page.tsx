import type {
  BranchPr,
  Project,
  ThreadSummary,
} from '@n8n-werk/protocol/host-api/types';
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  FileInputIcon,
  MessageSquareIcon,
  SearchIcon,
  SettingsIcon,
  XIcon,
} from 'lucide-react';
import {useMemo, useRef, useState} from 'react';

import {PlusIcon, TrashIcon} from '@/components/icons';
import {Pager} from '@/components/pager';
import {Button} from '@/components/ui/button';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {usePage} from '@/components/use-page';
import {PixelDither} from '@/features/home/home';
import {ProjectGlyph} from '@/features/projects/project-icon';
import {isPlainProject} from '@/features/sidebar/project-places';
import {hasMark} from '@/features/sidebar/thread-needs';
import {threadPlace} from '@/features/sidebar/thread-place';
import {ThreadPr} from '@/features/sidebar/thread-pr';
import {ThreadStatusMark} from '@/features/sidebar/thread-row';
import {
  cachedWorktreeStatus,
  useThreadPrs,
} from '@/features/sidebar/use-worktree-status';
import {importedSourceLabel} from '@/features/thread-bundle/compare';
import {archiveThreads} from '@/lib/archive';
import {orchestratorArchiveLabel} from '@/lib/archive-time';
import {host} from '@/lib/host';
import {relativeTime} from '@/lib/relative-time';
import {cn} from '@/lib/utils';

type Filter = 'active' | 'archived' | 'all';

const THREADS_PAGE_SIZE = 25;

type ThreadState =
  | 'waiting'
  | 'failed'
  | 'interrupted'
  | 'running'
  | 'unread'
  | 'idle';

function stateOf(t: ThreadSummary): ThreadState {
  if (t.status === 'waiting') return 'waiting';
  if (t.failed) return 'failed';
  if (t.interrupted) return 'interrupted';
  if (t.status === 'running') return 'running';
  if (t.unread) return 'unread';

  return 'idle';
}

const STATE_RANK: Record<ThreadState, number> = {
  waiting: 0,
  failed: 1,
  interrupted: 2,
  running: 3,
  unread: 4,
  idle: 5,
};

/** Compact state label and colour matching the sidebar's ThreadItem. */
function threadStatus(
  thread: ThreadSummary,
  archived: boolean,
): {label: string; tone: string} {
  if (archived) return {label: 'Archived', tone: 'text-muted-soft'};
  if (thread.status === 'running')
    return {label: 'Running', tone: 'text-muted-soft'};
  if (thread.status === 'waiting')
    return {label: 'Needs input', tone: 'font-medium text-attention-ink'};
  if (thread.failed) return {label: 'Failed', tone: 'font-medium text-danger'};
  if (thread.interrupted)
    return {label: 'Interrupted', tone: 'font-medium text-danger'};
  if (thread.unread) return {label: 'Finished', tone: 'text-muted-soft'};

  return {
    label: 'Idle',
    tone: 'text-muted-soft dark:text-[color-mix(in_oklch,var(--color-muted-soft)_86%,var(--color-floor))]',
  };
}

function ThreadListRow({
  thread,
  pr,
  project,
  localBranch,
  cloudBranch,
}: {
  thread: ThreadSummary;
  pr?: BranchPr | null;
  project: Project;
  localBranch: string | null;
  cloudBranch: string | null;
}) {
  const archived = Boolean(thread.archivedAt);
  // An earlier conversation of a live project's Orchestrator: history, neither restored nor deleted from here.
  const pastOrchestrator =
    thread.archivedAt &&
    project.groups?.some(g => g.id === thread.orchestratorGroupId)
      ? orchestratorArchiveLabel(thread.archivedAt)
      : null;

  const mark = !archived && hasMark(thread);
  const needsYou = mark && thread.status !== 'running';
  const status = pastOrchestrator
    ? {label: pastOrchestrator, tone: 'text-muted-soft'}
    : threadStatus(thread, archived);

  const place = threadPlace(thread, project, localBranch, cloudBranch);
  const importedFrom = importedSourceLabel(thread.imported);

  return (
    <li>
      <div className="group/row relative flex items-center rounded-(--radius-sm) transition-colors duration-(--duration-fast) ease-(--ease-out) hover:bg-floor-hover">
        <button
          type="button"
          onClick={() => void host.openThread(thread.id)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 py-2 pr-2 pl-2.5 text-left outline-none focus-visible:outline-2 focus-visible:outline-focus-ring"
        >
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span
              className={cn(
                'truncate type-small',
                archived
                  ? 'font-normal text-muted-ink'
                  : needsYou
                    ? 'font-semibold text-ink'
                    : 'font-normal text-prose',
              )}
            >
              {thread.title}
            </span>
            <span className="flex min-w-0 items-center gap-1.5 type-caption">
              <span className={cn('shrink-0', status.tone)}>
                {status.label}
              </span>
              {place && (
                <>
                  <span aria-hidden className="shrink-0 text-muted-soft">
                    ·
                  </span>
                  <span className="flex min-w-0 items-center gap-1 text-muted-soft">
                    <span className="flex shrink-0">{place.icon}</span>
                    <span className="truncate font-mono text-[11px] tracking-[0.01em]">
                      {place.label}
                    </span>
                  </span>
                </>
              )}
              {!archived &&
                pr &&
                (pr.state === 'open' || pr.state === 'draft') && (
                  <>
                    <span aria-hidden className="shrink-0 text-muted-soft">
                      ·
                    </span>
                    <ThreadPr pr={pr} />
                  </>
                )}
              {importedFrom && (
                <>
                  <span aria-hidden className="shrink-0 text-muted-soft">
                    ·
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-1 text-muted-soft">
                    <FileInputIcon size={10.5} className="shrink-0" />
                    <span>{importedFrom}</span>
                  </span>
                </>
              )}
            </span>
          </span>
        </button>

        <span className="grid shrink-0 pr-2 *:col-start-1 *:row-start-1">
          <span className="flex items-center justify-end gap-2 transition-opacity duration-(--duration-fast) group-focus-within/row:pointer-events-none group-focus-within/row:opacity-0 group-hover/row:pointer-events-none group-hover/row:opacity-0 [@media(hover:none)]:pointer-events-none [@media(hover:none)]:opacity-0">
            {mark && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span
                      className="flex size-4 items-center justify-center"
                      aria-label={status.label}
                    />
                  }
                >
                  <ThreadStatusMark thread={thread} titled={false} />
                </TooltipTrigger>
                <TooltipContent side="left">
                  <span className={status.tone}>{status.label}</span>
                </TooltipContent>
              </Tooltip>
            )}
            <span className="pointer-events-none text-right type-caption text-muted-soft tabular-nums dark:text-[color-mix(in_oklch,var(--color-muted-soft)_90%,var(--color-floor))]">
              {relativeTime(thread.updatedAt)}
            </span>
          </span>
          {!pastOrchestrator && (
            <span className="pointer-events-none flex items-center justify-end gap-0.5 opacity-0 transition-opacity duration-(--duration-fast) group-focus-within/row:pointer-events-auto group-focus-within/row:opacity-100 group-hover/row:pointer-events-auto group-hover/row:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="size-6"
                title={archived ? 'Unarchive' : 'Archive'}
                aria-label={archived ? 'Unarchive thread' : 'Archive thread'}
                onClick={() => void archiveThreads([thread.id], !archived)}
              >
                {archived ? (
                  <ArchiveRestoreIcon size={12.5} />
                ) : (
                  <ArchiveIcon size={12.5} />
                )}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="size-6"
                title="Delete"
                aria-label="Delete thread"
                onClick={() => {
                  if (
                    confirm(`Delete "${thread.title}"? This can't be undone.`)
                  )
                    void host.deleteThread(thread.id);
                }}
              >
                <TrashIcon size={12.5} />
              </Button>
            </span>
          )}
        </span>
      </div>
    </li>
  );
}

/**
 * A workspace's Overview: its own page, with no thread open behind it. Shows the workspace header and a filterable
 * list of every thread in the workspace, styled after the sidebar's thread rows.
 */
export function OverviewPage({
  project,
  threads: all,
  onEditProject,
}: {
  project: Project;
  /** The workspace's threads, most recently updated first. */
  threads: ThreadSummary[];
  onEditProject?: () => void;
}) {
  const [filter, setFilter] = useState<Filter>('active');
  const [query, setQuery] = useState('');
  const topRef = useRef<HTMLDivElement>(null);

  const localStatus = cachedWorktreeStatus(project.id, 'local');
  const plain = isPlainProject(localStatus, project);
  const localBranch = plain ? null : (localStatus?.branch ?? 'Local');
  const cloudBranch = cachedWorktreeStatus(project.id, 'cloud')?.branch ?? null;

  const counts = useMemo(() => {
    let active = 0;
    let archived = 0;

    for (const t of all) {
      if (t.archivedAt) archived++;
      else active++;
    }

    return {active, archived, all: all.length};
  }, [all]);

  const needle = query.trim().toLowerCase();

  const sorted = useMemo(() => {
    const filtered = all.filter(t => {
      if (filter === 'archived' && !t.archivedAt) return false;
      if (filter === 'active' && t.archivedAt) return false;
      if (needle && !t.title.toLowerCase().includes(needle)) return false;

      return true;
    });

    return filtered.sort((a, b) => {
      if (Boolean(a.archivedAt) !== Boolean(b.archivedAt))
        return a.archivedAt ? 1 : -1;

      return (
        STATE_RANK[stateOf(a)] - STATE_RANK[stateOf(b)] ||
        b.updatedAt - a.updatedAt
      );
    });
  }, [all, filter, needle]);

  const tabs: {id: Filter; label: string; count: number}[] = [
    {id: 'active', label: 'Active', count: counts.active},
    {id: 'archived', label: 'Archived', count: counts.archived},
    {id: 'all', label: 'All', count: counts.all},
  ];

  const {visible, pager, reset} = usePage(sorted, THREADS_PAGE_SIZE);

  const selectFilter = (next: Filter) => {
    setFilter(next);
    reset();
  };

  const updateQuery = (next: string) => {
    setQuery(next);
    reset();
  };

  const handlePage: typeof pager.onPage = next => {
    pager.onPage(next);
    topRef.current?.scrollIntoView({block: 'start'});
  };

  const activeShown = useMemo(
    () => visible.filter(t => !t.archivedAt),
    [visible],
  );

  const prs = useThreadPrs(activeShown);
  const hasThreads = all.length > 0;

  return (
    <div
      ref={topRef}
      className="relative isolate flex min-h-full w-full flex-col"
    >
      <PixelDither />
      <div className="mx-auto flex min-h-full w-full max-w-[800px] flex-1 flex-col px-6 pt-8 pb-10">
        <header
          className={cn(
            'flex items-center gap-2.5',
            hasThreads ? 'pb-8' : 'border-b border-hairline-soft pb-5',
          )}
        >
          <ProjectGlyph icon={project.icon} size={22} />
          <h1 className="min-w-0 flex-1 truncate text-[18px] leading-tight font-semibold tracking-[-0.02em] text-ink">
            {project.name}
          </h1>
          <div className="flex shrink-0 items-center gap-1">
            {onEditProject && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      className="size-7 text-muted-ink hover:text-ink"
                      aria-label="Workspace settings"
                      onClick={onEditProject}
                    />
                  }
                >
                  <SettingsIcon size={14} />
                </TooltipTrigger>
                <TooltipContent>Workspace settings</TooltipContent>
              </Tooltip>
            )}
            {hasThreads && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 border-hairline bg-surface-soft/60 px-2.5 type-caption text-ink hover:bg-floor-hover"
                onClick={() => void host.newThread(project.id)}
              >
                <PlusIcon size={12} /> New thread
              </Button>
            )}
          </div>
        </header>

        {hasThreads && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-hairline-soft">
            <div className="flex shrink-0 items-center gap-4">
              {tabs.map(tab => {
                const on = filter === tab.id;

                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => selectFilter(tab.id)}
                    className={cn(
                      'relative inline-flex cursor-pointer items-center gap-1.5 pb-2.5 type-caption font-medium transition-colors duration-(--duration-fast)',
                      on ? 'text-ink' : 'text-muted-ink hover:text-ink',
                    )}
                  >
                    {tab.label}
                    <span
                      className={cn(
                        'text-[11px] tabular-nums',
                        on ? 'text-muted-ink' : 'text-muted-soft',
                      )}
                    >
                      {tab.count}
                    </span>
                    {on && (
                      <span className="absolute right-0 -bottom-px left-0 h-[1.5px] rounded-full bg-ink" />
                    )}
                  </button>
                );
              })}
            </div>

            <span className="flex-1" />

            <div className="mb-1.5 flex flex-wrap items-center justify-end gap-2">
              <div className="relative w-44 min-w-0">
                <SearchIcon
                  size={12}
                  className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-muted-soft"
                />
                <input
                  value={query}
                  onChange={e => updateQuery(e.target.value)}
                  placeholder="Filter…"
                  aria-label="Filter threads"
                  spellCheck={false}
                  className="h-6.5 w-full rounded-(--radius-sm) border border-transparent bg-transparent pr-6 pl-6.5 type-caption text-ink outline-none placeholder:text-muted-soft hover:bg-floor-hover/60 focus:border-hairline focus:bg-floor-hover"
                />
                {query && (
                  <button
                    type="button"
                    aria-label="Clear filter"
                    onClick={() => updateQuery('')}
                    className="absolute top-1/2 right-1.5 flex size-4 -translate-y-1/2 cursor-pointer items-center justify-center rounded-(--radius-xs) text-muted-soft hover:text-ink"
                  >
                    <XIcon size={11} />
                  </button>
                )}
              </div>
              <Pager {...pager} />
            </div>
          </div>
        )}

        {!hasThreads ? (
          <div className="flex flex-1 flex-col items-center justify-center pb-16 text-center">
            <div className="flex max-w-[340px] flex-col items-center gap-3">
              <div className="flex size-10 items-center justify-center rounded-(--radius-lg) border border-hairline-soft bg-surface-soft text-muted-soft">
                <MessageSquareIcon size={17} strokeWidth={1.6} />
              </div>
              <div className="flex flex-col gap-1">
                <h2 className="text-[14px] font-medium tracking-[-0.01em] text-ink">
                  No threads yet
                </h2>
                <p className="type-caption leading-relaxed text-muted-ink">
                  Threads you start in {project.name} appear here, sorted by
                  what needs your attention.
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                className="mt-1 h-8 px-3.5 type-caption"
                onClick={() => void host.newThread(project.id)}
              >
                <PlusIcon size={12.5} /> New thread
              </Button>
            </div>
          </div>
        ) : sorted.length > 0 ? (
          <>
            <ul className="-mx-2.5 mt-2 flex flex-col gap-px">
              {visible.map(t => (
                <ThreadListRow
                  key={t.id}
                  thread={t}
                  pr={t.worktreeId ? prs[t.worktreeId] : null}
                  project={project}
                  localBranch={localBranch}
                  cloudBranch={cloudBranch}
                />
              ))}
            </ul>
            {pager.count > 1 && (
              <div className="mt-4 border-t border-hairline-soft pt-3">
                <Pager {...pager} onPage={handlePage} />
              </div>
            )}
          </>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center pb-16 text-center">
            <div className="flex max-w-[340px] flex-col items-center gap-3">
              <div className="flex size-10 items-center justify-center rounded-(--radius-lg) border border-hairline-soft bg-surface-soft text-muted-soft">
                {needle ? (
                  <SearchIcon size={17} strokeWidth={1.6} />
                ) : filter === 'archived' ? (
                  <ArchiveIcon size={17} strokeWidth={1.6} />
                ) : (
                  <MessageSquareIcon size={17} strokeWidth={1.6} />
                )}
              </div>
              {needle ? (
                <>
                  <div className="flex flex-col gap-1">
                    <h2 className="text-[14px] font-medium tracking-[-0.01em] text-ink">
                      No matching threads
                    </h2>
                    <p className="type-caption leading-relaxed text-muted-ink">
                      Nothing here matches &ldquo;{query.trim()}&rdquo;.
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => updateQuery('')}
                  >
                    Clear search
                  </Button>
                </>
              ) : (
                <>
                  <div className="flex flex-col gap-1">
                    <h2 className="text-[14px] font-medium tracking-[-0.01em] text-ink">
                      {filter === 'archived'
                        ? 'No archived threads'
                        : 'No active threads'}
                    </h2>
                    <p className="type-caption leading-relaxed text-muted-ink">
                      Switch filters to see other threads in this workspace.
                    </p>
                  </div>
                  {filter !== 'all' && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => selectFilter('all')}
                    >
                      Show all threads
                    </Button>
                  )}
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
