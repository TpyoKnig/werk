import type {
  DiscoveredMemory,
  ProjectMemoryDiscovery,
} from '@n8n-werk/protocol/host-api/memory-discovery';
import type {
  Project,
  ThreadSummary,
  WorkspaceGroup,
} from '@n8n-werk/protocol/host-api/types';
import {SparklesIcon} from 'lucide-react';
import {type ReactNode, useCallback, useEffect, useState} from 'react';

import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {ScopeMemory} from '@/features/memory';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {notify} from '@/lib/notify';
import {relativeTime} from '@/lib/relative-time';

const count = (n: number, one: string, many: string) =>
  n + ' ' + (n === 1 ? one : many);

/**
 * A named project's Memory tab: its memory, and "Discover project knowledge", which reviews the project's existing
 * threads when the user asks and saves only what they confirm.
 */
export function ProjectMemory({
  project,
  group,
  projects,
  threads,
  threadCount,
}: {
  project: Project;
  group: Pick<WorkspaceGroup, 'id' | 'name'>;
  projects: readonly Project[];
  /** Every thread, to name the one a memory came from. */
  threads: readonly ThreadSummary[];
  /** How many threads the project has; with none there is nothing to review. */
  threadCount: number;
}): ReactNode {
  const [open, setOpen] = useState(false);

  const actions = useCallback(
    (where: 'toolbar' | 'empty') => {
      if (!threadCount) return null;
      const button = (
        <Button
          size="sm"
          variant={where === 'empty' ? 'default' : 'outline'}
          className="h-7 gap-1.5 px-3 text-[12px]"
          onClick={() => setOpen(true)}
        >
          <SparklesIcon size={12} />
          Discover project knowledge
        </Button>
      );

      if (where === 'toolbar') return button;

      return (
        <>
          {button}
          <p className="basis-full text-[12px] text-pretty text-muted-soft">
            Reviews the{' '}
            {threadCount === 1
              ? 'existing thread'
              : threadCount + ' existing threads'}{' '}
            in this project. You approve what is kept.
          </p>
        </>
      );
    },
    [threadCount],
  );

  return (
    <>
      <ScopeMemory
        project={project}
        group={group}
        projects={projects}
        threads={threads}
        actions={actions}
      />
      {open && (
        <DiscoverMemory
          projectId={project.id}
          groupId={group.id}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

function summary({candidates, threads}: ProjectMemoryDiscovery): string {
  const reviewed = count(threads, 'thread', 'threads');
  if (!threads) return 'No thread in this project has an answer to review yet.';
  if (!candidates.length)
    return `Nothing new worth remembering in ${reviewed}.`;

  return `Found ${count(candidates.length, 'thing', 'things')} worth remembering in ${reviewed}. Nothing is saved until you confirm.`;
}

type State =
  | {kind: 'running'; done?: number; total?: number}
  | {kind: 'found'; result: ProjectMemoryDiscovery}
  | {kind: 'error'; error: string};

/** The review while it runs, then its candidates to pick from. Closing it at any point saves nothing. */
function DiscoverMemory({
  projectId,
  groupId,
  onClose,
}: {
  projectId: string;
  groupId: string;
  onClose: () => void;
}) {
  const [state, setState] = useState<State>({kind: 'running'});
  const [ids, setIds] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    let settled = false;
    const off = host.onProjectMemoryDiscoveryProgress(p => {
      if (!active || p.projectId !== projectId || p.groupId !== groupId) return;
      setState(now =>
        now.kind === 'running'
          ? {kind: 'running', done: p.done, total: p.total}
          : now,
      );
    });

    void host
      .discoverProjectMemory(projectId, groupId)
      .then(result => {
        settled = true;
        // Stopped by another review of the same project: that one's dialog shows the answer.
        if (!active || result.cancelled) return;
        setIds(result.candidates.filter(c => !c.reversedBy).map(c => c.id));
        setState({kind: 'found', result});
      })
      .catch(err => {
        settled = true;
        if (active) setState({kind: 'error', error: ipcErrorMessage(err)});
      });

    return () => {
      active = false;
      off();
      // Leaving while it runs stops it, so no model call goes on for a closed dialog.
      if (!settled)
        void host.cancelProjectDiscovery(projectId, groupId).catch(() => {});
    };
  }, [projectId, groupId, attempt]);

  const found = state.kind === 'found' ? state.result : undefined;
  const candidates = found?.candidates ?? [];
  const all = candidates.length > 0 && ids.length === candidates.length;
  const some = ids.length > 0 && ids.length < candidates.length;
  const item = ({text, threadId}: DiscoveredMemory) => ({text, threadId});

  async function save() {
    if (saving || !candidates.length) return;
    setSaving(true);
    setSaveError('');
    const kept = candidates.filter(c => ids.includes(c.id));
    const left = candidates.filter(c => !ids.includes(c.id));

    let savedCount = 0;

    try {
      const result = kept.length
        ? await host.saveDiscoveredMemory(projectId, groupId, kept.map(item))
        : undefined;

      savedCount = result?.saved ?? 0;

      // What was left out is noted as dismissed, so the next review doesn't bring it back.
      if (left.length)
        await host.dismissDiscoveredMemory(projectId, groupId, left.map(item));
      if (result?.skipped)
        notify(
          count(result.saved, 'memory', 'memories') +
            ' saved. ' +
            result.skipped +
            ' left out: already in the memory, or the thread is no longer in this project.',
        );
      onClose();
    } catch (err) {
      if (savedCount > 0) {
        notify(
          count(savedCount, 'memory', 'memories') +
            ' saved, but unchecked items could not be dismissed.',
        );

        onClose();

        return;
      }

      setSaveError(ipcErrorMessage(err));
      setSaving(false);
    }
  }

  let saveLabel = 'Dismiss all';
  if (ids.length) saveLabel = 'Save ' + count(ids.length, 'memory', 'memories');
  if (saving) saveLabel = ids.length ? 'Saving…' : 'Dismissing…';

  return (
    <Dialog
      open
      onOpenChange={next => {
        if (!next && !saving) onClose();
      }}
    >
      <DialogContent className="sm:max-w-[640px]" showCloseButton={!saving}>
        <DialogHeader>
          <DialogTitle>Discover project knowledge</DialogTitle>
          <DialogDescription>
            {state.kind === 'running' &&
              'Reads this project’s threads for decisions, constraints and learnings worth keeping. Nothing is saved until you confirm.'}
            {state.kind === 'error' && 'Nothing was saved.'}
            {found && summary(found)}
          </DialogDescription>
        </DialogHeader>

        {state.kind === 'running' && (
          <output className="flex items-center gap-2 type-small text-muted-ink">
            <SparklesIcon size={13} className="animate-pulse" />
            {state.total
              ? `Reviewing threads… ${state.done ?? 0} of ${state.total} done`
              : 'Reading threads…'}
          </output>
        )}

        {state.kind === 'error' && (
          <p className="type-small wrap-anywhere text-danger" role="alert">
            {state.error}
          </p>
        )}

        {candidates.length > 0 && (
          <div className="-mx-2 max-h-[min(480px,60vh)] overflow-auto">
            {candidates.map(c => (
              <label
                key={c.id}
                className="flex cursor-pointer items-start gap-3 rounded-md px-2 py-2 hover:bg-floor-hover"
              >
                <input
                  type="checkbox"
                  className="mt-[3px]"
                  disabled={saving}
                  checked={ids.includes(c.id)}
                  onChange={e =>
                    setIds(
                      e.target.checked
                        ? [...ids, c.id]
                        : ids.filter(id => id !== c.id),
                    )
                  }
                />
                <span className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="type-small text-pretty wrap-anywhere text-ink">
                    {c.text}
                  </span>
                  <span
                    title={c.threadTitle}
                    className="truncate type-caption text-muted-ink"
                  >
                    From “{c.threadTitle}” · {relativeTime(c.at)}
                  </span>
                  {c.reversedBy && (
                    <span
                      title={c.reversedBy.threadTitle}
                      className="truncate type-caption text-warning-ink"
                    >
                      Reversed later in “{c.reversedBy.threadTitle}”
                    </span>
                  )}
                </span>
              </label>
            ))}
          </div>
        )}

        {found && candidates.length > 0 && (
          <p className="type-caption text-muted-ink">
            What you leave unchecked is not suggested again.
            {found.truncated &&
              ' Only the most recent threads, and the latest part of long ones, were reviewed.'}
          </p>
        )}

        {saveError && (
          <p className="type-small wrap-anywhere text-danger" role="alert">
            {saveError}
          </p>
        )}

        <DialogFooter className="items-center">
          {candidates.length > 0 && (
            <label className="mr-auto flex cursor-pointer items-center gap-2 type-caption text-muted-ink">
              <input
                type="checkbox"
                aria-label="Select all"
                disabled={saving}
                checked={all}
                ref={el => {
                  if (el) el.indeterminate = some;
                }}
                onChange={() => setIds(all ? [] : candidates.map(c => c.id))}
              />
              {ids.length} of {candidates.length} selected
            </label>
          )}
          <Button variant="outline" disabled={saving} onClick={onClose}>
            {found && !candidates.length ? 'Close' : 'Cancel'}
          </Button>
          {state.kind === 'error' && (
            <Button
              onClick={() => {
                setState({kind: 'running'});
                setAttempt(n => n + 1);
              }}
            >
              Retry
            </Button>
          )}
          {candidates.length > 0 && (
            <Button
              variant={ids.length ? 'default' : 'secondary'}
              disabled={saving}
              onClick={() => void save()}
            >
              {saveLabel}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
