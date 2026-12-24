import type {MessageIntent} from '@n8n-werk/protocol';
import {
  ArchiveIcon,
  ArrowUpIcon,
  CheckIcon,
  ClockIcon,
  FileDiffIcon,
  GitCommitHorizontalIcon,
  LoaderIcon,
  SparklesIcon,
  XIcon,
} from 'lucide-react';
import {type FormEvent, useEffect, useRef, useState} from 'react';

import {
  ComposerTab,
  TAB_ICON_ACTION_LAST,
  TabIconAction,
} from '@/components/composer-tab';
import {archiveThreads} from '@/lib/archive';
import {cn} from '@/lib/utils';

import {CommitWarning} from './commit-flow';
import {DiffMeter} from './diff-meter';
import type {FileChange} from './file-changes';
import {GitErrorStrip} from './git-error';
import {useCommitFlow} from './use-commit-flow';
import {type LoadedDiff, totalStats} from './use-file-diffs';
import type {GitActions} from './use-git-state';

/** A commit asked for while the agent was working, waiting for its run to finish. */
type Queued = {kind: 'commit'; message: string} | {kind: 'agent'};

/**
 * A strip above the composer summing up the thread's file changes; opens the diff view, commits the changed
 * files, and pushes once there are commits to push.
 */
export function ChangesBar({
  changes,
  diffs,
  git,
  running,
  onOpen,
  onAskAgent,
  agentCommitAsked = false,
  onAgentCommitSeen,
  onCommitted,
  threadId,
}: {
  changes: FileChange[];
  diffs: Map<string, LoadedDiff>;
  git: GitActions;
  /** The agent is working, so its files may still change. */
  running: boolean;
  onOpen: () => void;
  /** Sends the agent a message, as if the user typed it. */
  onAskAgent: (message: {text: string; intent?: MessageIntent}) => void;
  /** The agent was asked to commit from elsewhere (the review page), so the bar shows it committing; cleared via `onAgentCommitSeen`. */
  agentCommitAsked?: boolean;
  onAgentCommitSeen?: () => void;
  /** A commit went through, or the agent was asked to make it. */
  onCommitted?: () => void;
  /** The thread, which Archive puts away once everything is committed; none hides Archive. */
  threadId?: string | null;
}) {
  const [message, setMessage] = useState<string | null>(null);
  // Set once the agent's been asked to commit, until the run doing it ends; the bar then only shows that it's committing.
  const [agentCommitting, setAgentCommitting] = useState(false);
  const [prevAsked, setPrevAsked] = useState(false);

  if (Boolean(agentCommitAsked) !== prevAsked) {
    setPrevAsked(Boolean(agentCommitAsked));
    if (agentCommitAsked) setAgentCommitting(true);
  }

  const sawRun = useRef(false);
  // The review page hides the bar, so its request is picked up when the bar mounts again.
  useEffect(() => {
    if (!agentCommitAsked) return;
    onAgentCommitSeen?.();
    sawRun.current = false;
  }, [agentCommitAsked, onAgentCommitSeen]);

  const flow = useCommitFlow(
    git,
    request => {
      sawRun.current = false;
      setAgentCommitting(true);
      onAskAgent(request);
    },
    () => {
      setMessage(null);
      onCommitted?.();
    },
  );

  const {state, busy} = git;
  // A commit asked for while the agent works waits for its run to finish, since its files may still change.
  const [queued, setQueued] = useState<Queued | null>(null);
  const uncommitted = state?.uncommitted ?? 0;
  useEffect(() => {
    if (running || !queued) return undefined;
    const pending = queued;
    const timer = setTimeout(() => {
      setQueued(null);
      // The agent may have committed everything itself by then; nothing's left to do.
      if (uncommitted === 0) return;
      void (pending.kind === 'agent'
        ? flow.agentCommit()
        : flow.commit(pending.message));
    }, 0);

    return () => clearTimeout(timer);
    // `flow` is rebuilt every render, but clearing `queued` above means the commit still runs once.
  }, [running, queued, uncommitted, flow]);

  useEffect(() => {
    if (!agentCommitting) return;
    // The run may start a moment after the request is sent, so wait to see it before taking its end as done.
    if (running) sawRun.current = true;
    else if (sawRun.current || uncommitted === 0) setAgentCommitting(false);
  }, [agentCommitting, running, uncommitted]);

  const committing =
    (busy === 'commit' || busy === 'agent' || agentCommitting) &&
    uncommitted > 0;

  // Focus on opening Commit or returning from a warning or failure, not on a Git refresh.
  const messageInput = useRef<HTMLInputElement>(null);
  const editing = message !== null && !committing && !flow.warning;
  useEffect(() => {
    if (editing && document.activeElement === document.body)
      messageInput.current?.focus();
  }, [editing]);

  const canPush = state !== null && state.unpushed > 0 && state.canPush;
  // Until git answers, the bar would show every file the thread touched and swap its actions once it does.
  if (git.loading) return null;
  if (changes.length === 0 && !canPush) return null;
  const {additions, deletions} = totalStats(changes, diffs);
  const canCommit = state !== null && state.uncommitted > 0 && !queued;
  const files = `${uncommitted} ${uncommitted === 1 ? 'file' : 'files'}`;

  // While a commit is under way, the bar only says so: its counts and actions would be stale or unusable.
  if (committing) {
    const text = message?.trim();

    return (
      <ComposerTab>
        <div className="flex min-h-8 items-center gap-1.5 py-1 pr-2 pl-4 text-muted-ink">
          <LoaderIcon size={12} className="shrink-0 animate-spin" />
          <span className="min-w-0 flex-1 truncate" title={text}>
            {busy === 'commit' ? (
              <>
                Committing {files}
                {text && <span className="text-ink"> “{text}”</span>}
              </>
            ) : (
              `Agent is committing ${files}…`
            )}
          </span>
        </div>
      </ComposerTab>
    );
  }

  const queue = (q: Queued) => {
    setQueued(q);
    setMessage(null);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const text = message?.trim();
    if (!text) return;
    if (running) queue({kind: 'commit', message: text});
    else await flow.commit(text);
  };

  return (
    <ComposerTab>
      <div className="flex min-h-8 items-center gap-1.5 py-1 pr-2 pl-4">
        {changes.length > 0 ? (
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <button
              type="button"
              onClick={onOpen}
              className="flex min-w-0 cursor-pointer items-center gap-1.5 py-1 text-left"
            >
              <FileDiffIcon size={12} className="shrink-0 text-muted-ink" />
              <span className="truncate font-medium">
                {changes.length} {changes.length === 1 ? 'file' : 'files'}{' '}
                changed
              </span>
            </button>
            <DiffMeter
              additions={additions}
              deletions={deletions}
              detail="Uncommitted changes in this thread"
              onClick={onOpen}
            />
          </div>
        ) : (
          // Everything is committed; all that's left is pushing it.
          <span className="flex min-w-0 flex-1 items-center gap-1.5 text-muted-ink">
            <CheckIcon size={12} className="shrink-0" />
            <span className="truncate">
              <span className="font-medium text-ink">
                {state?.unpushed} {state?.unpushed === 1 ? 'commit' : 'commits'}
              </span>{' '}
              to push
            </span>
          </span>
        )}
        {changes.length > 0 && (
          <TabIconAction label="Review changes" onClick={onOpen}>
            <FileDiffIcon size={13} />
          </TabIconAction>
        )}
        {canCommit && message === null && (
          // The main action: the same shape as the others, picked out by its brighter icon.
          <TabIconAction
            label="Commit"
            className={cn('text-ink', !canPush && TAB_ICON_ACTION_LAST)}
            disabled={busy !== null}
            onClick={() => setMessage('')}
          >
            <GitCommitHorizontalIcon size={13} />
          </TabIconAction>
        )}
        {changes.length === 0 && threadId && (
          // The work is done and committed: pushing is optional, so the thread can be put away from here.
          <TabIconAction
            label="Archive thread"
            disabled={running || busy !== null}
            onClick={() => void archiveThreads([threadId])}
          >
            <ArchiveIcon size={13} />
          </TabIconAction>
        )}
        {canPush && (
          <TabIconAction
            label={`Push ${state.unpushed} ${state.unpushed === 1 ? 'commit' : 'commits'}`}
            className={cn(!canCommit && 'text-ink', TAB_ICON_ACTION_LAST)}
            disabled={busy !== null}
            onClick={() => void git.push()}
          >
            {busy === 'push' ? (
              <LoaderIcon size={13} className="animate-spin" />
            ) : (
              <ArrowUpIcon size={13} />
            )}
            <span className="font-mono text-[11px] tabular-nums">
              {state.unpushed}
            </span>
          </TabIconAction>
        )}
      </div>

      {queued && (
        // Laid out like a queued message's row, so it reads as waiting its turn.
        <div className="flex items-center gap-1.5 border-t border-hairline py-1 pr-2 pl-4">
          <ClockIcon size={12} className="shrink-0 text-muted-ink" />
          <span
            className="min-w-0 flex-1 truncate py-1"
            title={queued.kind === 'commit' ? queued.message : undefined}
          >
            {queued.kind === 'agent' ? (
              'Agent commit'
            ) : (
              <>Commit “{queued.message}”</>
            )}
            <span className="text-muted-ink">
              {' '}
              · {running ? 'after the agent finishes' : 'starting…'}
            </span>
          </span>
          <TabIconAction
            label="Cancel the queued commit"
            className={TAB_ICON_ACTION_LAST}
            onClick={() => setQueued(null)}
          >
            <XIcon size={13} />
          </TabIconAction>
        </div>
      )}

      {flow.warning && canCommit && !running ? (
        <CommitWarning
          flow={flow}
          busy={busy !== null}
          className="border-t border-hairline"
        />
      ) : (
        message !== null &&
        canCommit && (
          <form
            onSubmit={submit}
            // Same padding and actions as the row above, so its icon buttons line up in the same columns.
            className="flex items-center gap-1.5 border-t border-hairline py-1 pr-2 pl-4"
          >
            <input
              ref={messageInput}
              value={message}
              onChange={e => setMessage(e.target.value)}
              onKeyDown={e => e.key === 'Escape' && setMessage(null)}
              placeholder="Commit message"
              aria-label="Commit message"
              className="min-w-0 flex-1 self-center bg-transparent py-0.5 text-ink outline-none placeholder:text-muted-ink"
            />
            <TabIconAction label="Cancel" onClick={() => setMessage(null)}>
              <XIcon size={13} />
            </TabIconAction>
            <TabIconAction
              label={
                running
                  ? `Agent commit ${files} once the agent finishes`
                  : `Agent commit ${files}: the agent writes the message`
              }
              disabled={busy !== null}
              onClick={() =>
                running ? queue({kind: 'agent'}) : void flow.agentCommit()
              }
            >
              <SparklesIcon size={13} />
            </TabIconAction>
            <TabIconAction
              type="submit"
              label={running ? `Commit ${files} when done` : `Commit ${files}`}
              disabled={!message.trim() || busy !== null}
              className={cn('text-ink', TAB_ICON_ACTION_LAST)}
            >
              {running ? <ClockIcon size={13} /> : <CheckIcon size={13} />}
            </TabIconAction>
          </form>
        )
      )}

      {git.error && (
        <GitErrorStrip
          error={git.error}
          running={running}
          onDismiss={git.clearError}
          onAskAgent={text => onAskAgent({text})}
        />
      )}
    </ComposerTab>
  );
}
