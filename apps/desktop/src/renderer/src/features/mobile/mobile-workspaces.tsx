import type {Project, ThreadSummary} from '@n8n-werk/protocol/host-api/types';
import {FolderIcon, PlusIcon} from 'lucide-react';
import {memo, useMemo} from 'react';

import {sideNeed} from '@/features/sidebar/thread-needs';

import {SectionHeader, ThreadOriginFilter} from './mobile-primitives';
import {MobileProjectRow} from './mobile-rows';
import {ADD_ON_COMPUTER, type ThreadOrigin} from './mobile-types';

export const MobileWorkspacesView = memo(function MobileWorkspacesView({
  projects,
  threadsByProject,
  isCloudOnly,
  cloudThreads,
  localThreads,
  origin,
  onOriginChange,
  onOpenProject,
  onNewThreadInProject,
  onNewProject,
}: {
  projects: Project[];
  threadsByProject: Map<string, ThreadSummary[]>;
  isCloudOnly: boolean;
  cloudThreads: ThreadSummary[];
  localThreads: ThreadSummary[];
  origin: ThreadOrigin;
  onOriginChange: (origin: ThreadOrigin) => void;
  onOpenProject: (projectId: string) => void;
  onNewThreadInProject: (projectId: string) => void;
  /** Absent where workspaces can only be added on the computer running the app. */
  onNewProject?: () => void;
}) {
  const cloudNeed = useMemo(() => sideNeed(cloudThreads), [cloudThreads]);
  const localNeed = useMemo(() => sideNeed(localThreads), [localThreads]);

  const rows = useMemo(
    () =>
      projects.map(project => {
        const all = threadsByProject.get(project.id) ?? [];
        const pThreads = all.filter(
          t =>
            !t.archivedAt &&
            (!isCloudOnly ||
              (origin === 'cloud'
                ? t.placement === 'cloud'
                : t.placement !== 'cloud')),
        );

        const need = sideNeed(pThreads);

        return {
          project,
          threadCount: pThreads.length,
          statusDot: need?.dot ?? null,
        };
      }),
    [projects, threadsByProject, isCloudOnly, origin],
  );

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

      {projects.length === 0 ? (
        <div className="flex flex-col items-center gap-3 px-6 py-16 text-center">
          <span className="flex size-12 items-center justify-center rounded-2xl bg-floor text-muted-ink">
            <FolderIcon size={22} strokeWidth={1.6} />
          </span>
          <div className="space-y-1">
            <p className="text-[14px] font-semibold text-ink">
              No workspaces yet
            </p>
            <p className="text-[12.5px] text-muted-ink">
              {onNewProject
                ? 'Connect a repository or folder to start working with agents.'
                : ADD_ON_COMPUTER}
            </p>
          </div>
          {onNewProject && (
            <button
              type="button"
              onClick={onNewProject}
              className="mt-1 min-h-[38px] rounded-[var(--radius-control)] bg-ink px-4 py-1.5 text-[13px] font-medium text-surface transition-colors hover:bg-ink/85"
            >
              Add workspace
            </button>
          )}
        </div>
      ) : (
        <section className="pt-1">
          <SectionHeader label="Workspaces" count={projects.length} />
          <div className="flex flex-col">
            {rows.map((row, i) => (
              <MobileProjectRow
                key={row.project.id}
                project={row.project}
                threadCount={row.threadCount}
                statusDot={row.statusDot}
                divider={i < rows.length - 1}
                onOpen={onOpenProject}
                onNewThread={onNewThreadInProject}
              />
            ))}
          </div>
          {onNewProject && (
            <div className="px-4 pt-3 pb-2">
              <button
                type="button"
                onClick={onNewProject}
                className="flex min-h-[42px] w-full items-center justify-center gap-1.5 rounded-[10px] bg-floor px-4 py-2 text-[13px] font-medium text-muted-ink transition-colors hover:bg-floor-hover hover:text-ink"
              >
                <PlusIcon size={15} />
                <span>Add workspace</span>
              </button>
            </div>
          )}
        </section>
      )}
    </div>
  );
});
