import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  GitForkIcon,
  Trash2Icon,
} from 'lucide-react';
import {useEffect, useState} from 'react';

import {
  TAB_ACTION,
  TAB_ACTION_DANGER,
  TAB_ACTION_OUTLINE,
  TAB_ACTION_PRIMARY,
} from '@/components/composer-tab';
import {
  formatArchiveAge,
  formatArchiveDeletion,
  orchestratorArchiveLabel,
} from '@/lib/archive-time';
import {cn} from '@/lib/utils';

const MINUTE_MS = 60_000;

/**
 * Top bar shown directly under the tab strip when viewing an archived thread. Keeps the transcript full-height and
 * read-only while offering Restore, Fork, and two-step permanent Delete. An earlier Orchestrator conversation
 * (`orchestrator`) is history only: it says so, with no actions.
 */
export function ArchivedThreadBar({
  archivedAt,
  retentionDays,
  onRestore,
  onFork,
  onDelete,
  orchestrator = false,
}: {
  archivedAt: number;
  retentionDays: number;
  onRestore?: () => void;
  onFork?: () => void;
  onDelete?: () => void;
  orchestrator?: boolean;
}) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), MINUTE_MS);

    return () => clearInterval(id);
  }, []);

  const age = formatArchiveAge(archivedAt, now);
  const deletion = formatArchiveDeletion(archivedAt, retentionDays, now);

  return (
    <div
      aria-label="Archived thread"
      className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-hairline bg-surface px-4 py-2 type-caption"
    >
      <div className="flex min-w-0 items-center gap-2">
        <ArchiveIcon size={13} className="shrink-0 text-muted-ink" />
        <span className="truncate text-ink">
          {orchestrator
            ? orchestratorArchiveLabel(archivedAt)
            : 'Archived ' + age}
          {deletion && !orchestrator && (
            <span className="text-muted-ink"> · {deletion}</span>
          )}
        </span>
      </div>

      {orchestrator ? null : confirmDelete ? (
        <div className="flex shrink-0 items-center gap-1.5">
          <span className="text-muted-ink">Delete permanently?</span>
          <button
            type="button"
            onClick={() => setConfirmDelete(false)}
            className={TAB_ACTION}
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => {
              setConfirmDelete(false);
              onDelete?.();
            }}
            className={cn(TAB_ACTION, TAB_ACTION_DANGER)}
          >
            <Trash2Icon size={11} />
            Delete
          </button>
        </div>
      ) : (
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => setConfirmDelete(true)}
            className={cn(TAB_ACTION, 'hover:bg-danger/15 hover:text-danger')}
          >
            Delete
          </button>
          {onFork && (
            <button
              type="button"
              onClick={onFork}
              className={cn(TAB_ACTION, TAB_ACTION_OUTLINE)}
            >
              <GitForkIcon size={11} />
              Fork
            </button>
          )}
          <button
            type="button"
            onClick={onRestore}
            className={cn(TAB_ACTION, TAB_ACTION_PRIMARY)}
          >
            <ArchiveRestoreIcon size={11} />
            Restore
          </button>
        </div>
      )}
    </div>
  );
}
