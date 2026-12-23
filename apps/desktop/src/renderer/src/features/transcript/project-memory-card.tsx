import type {
  MemoryChange,
  MemoryProposalView,
  MemoryScope,
} from '@n8n-werk/protocol';
import {MAX_MEMORY_TEXT} from '@n8n-werk/protocol';
import {useRef, useState} from 'react';

import {BrainIcon, CheckIcon, XIcon} from '@/components/icons';
import {ProposalNote} from '@/components/proposal-card';
import {Button} from '@/components/ui/button';
import {openGroupPage, selectGroup} from '@/features/workspace-groups/state';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {isShortcut} from '@/lib/shortcuts';

import {useMemoryProposal} from './use-memory-proposal';

/** The words for each kind of change: the question, the main button, and what it reads as once done. */
const WORDS = {
  add: {ask: 'Remember in project?', act: 'Remember', done: 'Remembered in'},
  update: {
    ask: 'Update project memory?',
    act: 'Update',
    done: 'Updated in',
  },
  remove: {ask: 'Forget in project?', act: 'Forget', done: 'Forgotten in'},
} as const;

/** The one quiet line of a proposal nobody can answer any more, or null while it still waits for the user. */
function settledLine(
  {proposal, stale}: MemoryProposalView,
  project: string,
  proposed: string,
) {
  const {kind} = proposal.change;

  if (proposal.status === 'approved')
    return (
      <ProposalNote icon={<CheckIcon size={12} />}>
        {WORDS[kind].done} {project}
        {proposed && `: ${proposed}`}
      </ProposalNote>
    );

  if (stale)
    return (
      <ProposalNote icon={<XIcon size={12} />}>
        Not remembered: {stale}
      </ProposalNote>
    );

  if (proposal.status === 'rejected')
    return (
      <ProposalNote icon={<XIcon size={12} />}>
        Dismissed: not {kind === 'add' ? 'remembered' : 'changed'} in {project}
      </ProposalNote>
    );

  if (proposal.status === 'expired')
    return (
      <ProposalNote icon={<XIcon size={12} />}>
        Expired: nobody answered in time, so {project}&apos;s memory was left as
        it was.
      </ProposalNote>
    );

  return null;
}

/**
 * What a turn saved in a named project's memory without asking, as one quiet line however many entries it was. It
 * opens the project's Memory tab, where each can be edited or forgotten.
 */
export function ProjectMemorySaved({
  scope,
  projectName,
  count,
}: {
  scope: Extract<MemoryScope, {kind: 'group'}>;
  projectName?: string;
  count: number;
}) {
  return (
    <ProposalNote icon={<CheckIcon size={12} />}>
      <button
        type="button"
        data-memory-saved={count}
        className="cursor-pointer transition-[color] duration-(--duration-fast) hover:text-ink"
        onClick={() => {
          selectGroup(scope.projectId, scope.groupId);
          openGroupPage(scope.projectId, false, 'Memory');
        }}
      >
        Remembered {count} {count === 1 ? 'thing' : 'things'} in{' '}
        {projectName ?? 'this project'}
      </button>
    </ProposalNote>
  );
}

/**
 * A change to a named project's memory that a thread proposed, at the end of the turn that proposed it. It doesn't
 * hold the turn: the agent went on, and the user answers when they like, here or in the project's Memory tab. What it
 * shows is the proposal as the host has it now, so it reads the same after a reload and in both places.
 */
export function ProjectMemoryCard({proposalId}: {proposalId: string}) {
  const {view, refresh} = useMemoryProposal(proposalId);
  const [draft, setDraft] = useState<string>();
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);

  // Nothing until it's known, so a decided proposal never flashes its buttons.
  if (view === undefined) return null;

  if (view === null)
    return (
      <ProposalNote icon={<XIcon size={12} />}>
        Not remembered: this proposal is gone, with its project or because it
        was too old.
      </ProposalNote>
    );

  const {proposal} = view;
  const {change} = proposal;
  const words = WORDS[change.kind];
  const project = view.projectName ?? 'this project';
  const proposed =
    change.kind === 'remove'
      ? (view.current ?? '')
      : (change.fields.text ?? view.current ?? '');

  const text = draft ?? proposed;

  const settled = settledLine(view, project, proposed);
  if (settled) return settled;

  const act = (run: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    void run()
      .catch(err => setError(ipcErrorMessage(err)))
      .finally(() => {
        setBusy(false);
        // The host may have turned it down for good (the thread left the project): show what it holds now.
        refresh();
      });
  };

  const approve = () => {
    const edited = text.trim();
    const revised: MemoryChange | undefined =
      change.kind !== 'remove' && edited !== proposed.trim()
        ? ({
            ...change,
            fields: {...change.fields, text: edited},
          } as MemoryChange)
        : undefined;

    act(() => host.memoryApprove(proposal.id, revised));
  };

  return (
    <div
      data-memory-proposal={proposal.id}
      className="overflow-hidden rounded-[16px] border border-hairline bg-surface-card"
    >
      <div className="flex items-center gap-2 px-4 pt-2.5 pb-2 type-small font-medium text-ink">
        <BrainIcon size={14} className="shrink-0 text-muted-ink" />
        <span className="shrink-0">{words.ask}</span>
        <span className="min-w-0 truncate type-caption font-normal text-muted-ink">
          · {project}
        </span>
      </div>
      <div
        className={
          'mx-2 flex flex-col gap-1.5 rounded-[12px] border bg-surface px-3 py-2.5 transition-colors ' +
          (editing
            ? 'border-accent/60 ring-1 ring-accent/25'
            : 'border-hairline-soft')
        }
      >
        {change.kind === 'update' &&
          view.current &&
          view.current !== proposed && (
            <p className="type-caption text-muted-ink line-through">
              {view.current}
            </p>
          )}
        {change.kind === 'remove' ? (
          <p className="type-small font-medium text-muted-ink line-through">
            {proposed}
          </p>
        ) : (
          <textarea
            ref={field}
            aria-label="Memory"
            value={text}
            onChange={e => setDraft(e.target.value)}
            onKeyDown={e => {
              if (!editing || busy) return;

              if (e.key === 'Escape') {
                e.preventDefault();
                setDraft(undefined);
                setEditing(false);
              } else if (isShortcut('submit-field', e) && text.trim()) {
                e.preventDefault();
                approve();
              }
            }}
            readOnly={!editing || busy}
            maxLength={MAX_MEMORY_TEXT}
            rows={1}
            className="field-sizing-content min-h-6 w-full resize-none bg-transparent type-small font-medium text-ink outline-none"
          />
        )}
        {proposal.reason && (
          <p className="type-caption text-muted-ink">{proposal.reason}</p>
        )}
      </div>
      {error && (
        <p role="alert" className="px-4 pt-2 type-caption text-danger">
          {error}
        </p>
      )}
      <div className="flex items-center gap-2 px-4 py-2">
        <span className="min-w-0 truncate type-caption text-muted-ink">
          {change.kind === 'remove'
            ? 'Threads in this project will no longer read it.'
            : 'Every thread in this project will read it.'}
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => act(() => host.memoryReject(proposal.id))}
          >
            Dismiss
          </Button>
          {change.kind !== 'remove' &&
            (editing ? (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => {
                  setDraft(undefined);
                  setEditing(false);
                }}
              >
                Cancel
              </Button>
            ) : (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => {
                  setEditing(true);
                  // After the field stops being read-only.
                  requestAnimationFrame(() => {
                    field.current?.focus();
                    field.current?.select();
                  });
                }}
              >
                Edit
              </Button>
            ))}
          <Button
            size="sm"
            disabled={busy || (change.kind !== 'remove' && !text.trim())}
            onClick={approve}
          >
            {words.act}
          </Button>
        </div>
      </div>
    </div>
  );
}
