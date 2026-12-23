import type {AppProposal, ThreadPlace} from '@n8n-werk/protocol';
import {
  type KeyboardEvent,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';

import {
  AlertIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  SpinnerIcon,
  XIcon,
} from '@/components/icons';
import {
  Kbd,
  type ProposalCardProps,
  ProposalNote,
} from '@/components/proposal-card';
import {Mark} from '@/features/transcript/question-card';
import {focusArrived} from '@/lib/focus';
import {cn} from '@/lib/utils';

import {runsOn} from './runs-on';
import {StartedThreadsCard} from './started-card';
import {ThreadsContext} from './threads-context';

type ThreadProposal = Extract<AppProposal, {domain: 'thread'}>;

/** The row the keyboard is on, or the pointer is over; the same tint the question card uses. */
const CURSOR = 'bg-[color-mix(in_srgb,var(--color-ink)_5%,transparent)]';

/** How long a picked row stays in view before the next step opens, as in the question card. */
const ADVANCE_MS = 300;

const keyOf = (
  p: Pick<ThreadPlace, 'projectId' | 'worktreeId' | 'placement'>,
) => `${p.placement}:${p.projectId}:${p.worktreeId ?? ''}`;

/** The place-step row for the new worktree the agent proposed. */
const NEW = 'new';

type Step = 'start' | 'project' | 'place';

const PROMPTS: Record<Step, string> = {
  start: 'Start a new thread?',
  project: 'Which workspace?',
  place: 'Which branch or worktree?',
};

interface Row {
  key: string;
  label: string;
  meta?: string;
  selected: boolean;
  pick: () => void;
}

/**
 * The agent wants to start another thread. Asked like the question card, one step at a time: start it at all, then
 * which project, then which branch or worktree; a step with only one answer is skipped. When the agent asked for a new
 * worktree, it's the first place, picked already, in its project. What the thread will be told stays folded under its
 * title until the user opens it. Once started, it's a StartedThreadsCard that follows the thread live (the transcript puts threads
 * started one after another in one card).
 */
export function ThreadProposalCard({
  proposal,
  status,
  result,
  onAnswer,
}: ProposalCardProps<ThreadProposal>) {
  const messaging = proposal.action === 'message';
  const scheduling = proposal.action === 'schedule';
  // A schedule on another thread is a settings change to it, asked and shown like one.
  const updating = proposal.action === 'update' || scheduling;
  const verb = scheduling ? 'schedule on' : 'update';
  const doing = scheduling ? 'Scheduling on' : 'Updating';
  const done = scheduling ? 'Scheduled on' : 'Updated';

  if (status === 'rejected')
    return (
      <ProposalNote icon={<XIcon size={12} />}>
        {updating
          ? `Didn't ${verb} ${proposal.title}`
          : messaging
            ? `Didn't message ${proposal.title}`
            : `Didn't start ${proposal.title}`}
      </ProposalNote>
    );

  if (status === 'approved') {
    if (result?.status === 'error')
      return (
        <ProposalNote icon={<AlertIcon size={12} />}>
          {updating
            ? `Couldn't ${verb} ${proposal.title}: ${result.summary}`
            : messaging
              ? `Couldn't message ${proposal.title}: ${result.summary}`
              : `Couldn't start ${proposal.title}: ${result.summary}`}
        </ProposalNote>
      );

    if (updating)
      return (
        <ProposalNote
          icon={
            result?.status === 'running' ? (
              <SpinnerIcon size={12} />
            ) : (
              <CheckIcon size={12} />
            )
          }
        >
          {result?.status === 'running'
            ? `${doing} ${proposal.title}…`
            : `${done} ${proposal.title}`}
        </ProposalNote>
      );

    return (
      <StartedThreadsCard
        started={[{proposal, starting: result?.status === 'running'}]}
      />
    );
  }

  return updating ? (
    <PendingUpdate
      proposal={proposal}
      onAnswer={onAnswer}
      heading={
        scheduling ? `Change schedules on ${proposal.title}?` : undefined
      }
    />
  ) : messaging ? (
    <PendingMessage proposal={proposal} onAnswer={onAnswer} />
  ) : (
    <Pending proposal={proposal} onAnswer={onAnswer} />
  );
}

/**
 * The agent wants to update a thread (rename or archive/unarchive) or change another thread's schedules: one yes/no step
 * showing the changes.
 */
function PendingUpdate({
  proposal,
  onAnswer,
  heading = 'Update this thread?',
}: Pick<ProposalCardProps<ThreadProposal>, 'proposal' | 'onAnswer'> & {
  heading?: string;
}) {
  const [cursor, setCursor] = useState(0);
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const card = useRef<HTMLDivElement>(null);
  useEffect(() => {
    focusArrived(card.current);
  }, []);

  const answer = async (approved: boolean) => {
    if (busy) return;
    setPicked(approved ? 'yes' : 'no');
    setBusy(true);
    await onAnswer(approved).catch(() => {
      setPicked(null);
      setBusy(false);
    });
  };

  const rows: Row[] = [
    {
      key: 'yes',
      label: 'Save changes',
      selected: false,
      pick: () => void answer(true),
    },
    {
      key: 'no',
      label: "Don't change",
      selected: false,
      pick: () => void answer(false),
    },
  ];

  const at = Math.min(cursor, rows.length - 1);

  const onKeyDown = (e: KeyboardEvent) => {
    if (busy || e.target !== card.current) return;
    if (e.key === 'ArrowDown') setCursor(Math.min(rows.length - 1, at + 1));
    else if (e.key === 'ArrowUp') setCursor(Math.max(0, at - 1));
    else if (e.key === 'Enter') rows[at]?.pick();
    else return;
    e.preventDefault();
  };

  return (
    <div
      ref={card}
      role="presentation"
      tabIndex={-1}
      onKeyDown={onKeyDown}
      className="flex flex-col overflow-hidden rounded-(--radius-card) border border-hairline bg-surface shadow-(--shadow-md) outline-none"
    >
      <div className="flex flex-col gap-0.5 px-4 pt-3.5 pb-1">
        <h3 className="type-body text-pretty text-ink">{heading}</h3>
      </div>

      {proposal.changes && proposal.changes.length > 0 && (
        <dl className="mx-3 mt-1.5 overflow-hidden rounded-(--radius-control) border border-hairline-soft bg-surface-soft">
          {proposal.changes.map(c => (
            <div
              key={c.label}
              className="flex flex-col gap-0.5 border-t border-hairline-soft px-3 py-2 first:border-t-0"
            >
              <dt className="type-caption text-muted-soft">{c.label}</dt>
              {c.before !== undefined && (
                <dd className="type-caption whitespace-pre-wrap text-muted-soft line-through">
                  {c.before}
                </dd>
              )}
              <dd className="type-small whitespace-pre-wrap text-ink">
                {c.after}
              </dd>
            </div>
          ))}
        </dl>
      )}

      <fieldset disabled={busy} className="flex min-w-0 flex-col p-1.5">
        {rows.map((r, n) => (
          <button
            key={r.key}
            type="button"
            onMouseMove={() => setCursor(n)}
            onClick={r.pick}
            className={cn(
              'flex min-h-8 min-w-0 items-center gap-2.5 rounded-(--radius-control) px-2.5 py-1.5 text-left type-small outline-none',
              n === at && CURSOR,
            )}
          >
            <Mark selected={r.selected || picked === r.key} round />
            <span className="min-w-0 shrink-0 truncate text-ink">
              {r.label}
            </span>
            {busy && picked === r.key && (
              <span className="ml-auto text-muted-soft">
                <SpinnerIcon size={12} />
              </span>
            )}
          </button>
        ))}
      </fieldset>

      <div className="flex h-10 items-center gap-3 border-t border-hairline-soft bg-surface-soft px-4 type-caption text-muted-soft">
        <span className="flex items-center gap-1">
          <Kbd>↑↓</Kbd> Move
        </span>
        <span className="flex items-center gap-1">
          <Kbd>↵</Kbd> Pick
        </span>
      </div>
    </div>
  );
}

/** The agent wants to send a message to an existing thread: one yes/no step, with the message folded beneath its title. */
function PendingMessage({
  proposal,
  onAnswer,
}: Pick<ProposalCardProps<ThreadProposal>, 'proposal' | 'onAnswer'>) {
  const [cursor, setCursor] = useState(0);
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const card = useRef<HTMLDivElement>(null);
  const target = useContext(ThreadsContext).find(
    t => t.id === proposal.threadId,
  );

  // A thread at work reads it once it's done; one idle starts on it at once.
  const working = target?.status === 'running' || target?.status === 'waiting';
  useEffect(() => {
    focusArrived(card.current);
  }, []);

  const send = async (approved: boolean) => {
    if (busy) return;
    setPicked(approved ? 'yes' : 'no');
    setBusy(true);
    await onAnswer(approved).catch(() => {
      setPicked(null);
      setBusy(false);
    });
  };

  const rows: Row[] = [
    {
      key: 'yes',
      label: 'Send message',
      selected: false,
      pick: () => void send(true),
    },
    {
      key: 'no',
      label: "Don't send",
      selected: false,
      pick: () => void send(false),
    },
  ];

  const at = Math.min(cursor, rows.length - 1);

  const onKeyDown = (e: KeyboardEvent) => {
    if (busy || e.target !== card.current) return;
    if (e.key === 'ArrowDown') setCursor(Math.min(rows.length - 1, at + 1));
    else if (e.key === 'ArrowUp') setCursor(Math.max(0, at - 1));
    else if (e.key === 'Enter') rows[at]?.pick();
    else return;
    e.preventDefault();
  };

  return (
    // role="presentation": it only routes the menu's keys, and isn't a control itself.
    <div
      ref={card}
      role="presentation"
      tabIndex={-1}
      onKeyDown={onKeyDown}
      className="flex flex-col overflow-hidden rounded-(--radius-card) border border-hairline bg-surface shadow-(--shadow-md) outline-none"
    >
      <div className="flex items-baseline gap-2 px-4 pt-3.5 pb-1">
        <h3 className="min-w-0 flex-1 type-body text-pretty text-ink">
          Message this thread?
        </h3>
      </div>

      <Details proposal={proposal} />

      <fieldset disabled={busy} className="flex min-w-0 flex-col p-1.5">
        <legend className="sr-only">Message this thread?</legend>
        {rows.map((row, n) => {
          const selected = picked === row.key;

          return (
            <button
              key={row.key}
              type="button"
              aria-pressed={selected}
              onMouseMove={() => setCursor(n)}
              onClick={row.pick}
              className={cn(
                'flex min-h-8 min-w-0 items-center gap-2.5 rounded-(--radius-control) px-2.5 py-1.5 text-left type-small outline-none',
                n === at && CURSOR,
              )}
            >
              <Mark selected={selected} round />
              <span className="min-w-0 flex-1 truncate text-ink">
                {row.label}
              </span>
              {busy && selected && (
                <span className="text-muted-soft">
                  <SpinnerIcon size={12} />
                </span>
              )}
            </button>
          );
        })}
      </fieldset>

      <div className="flex h-10 items-center gap-3 border-t border-hairline-soft bg-surface-soft px-4 type-caption text-muted-soft">
        <span className="flex items-center gap-1">
          <Kbd>↑↓</Kbd> Move
        </span>
        <span className="flex items-center gap-1">
          <Kbd>↵</Kbd> Pick
        </span>
        <span className="ml-auto">
          {working
            ? 'Busy: it waits for its current work to finish'
            : 'Sent as its next turn'}
        </span>
      </div>
    </div>
  );
}

function Pending({
  proposal,
  onAnswer,
}: Pick<ProposalCardProps<ThreadProposal>, 'proposal' | 'onAnswer'>) {
  const {places, newWorktree} = proposal;
  const projects = [...new Map(places.map(p => [p.projectId, p])).values()];
  /** Where the agent suggested: its new worktree, or one of the places. */
  const suggested = newWorktree ? NEW : keyOf(proposal);
  const [step, setStep] = useState<Step>('start');
  const [projectId, setProjectId] = useState(proposal.projectId);
  const [place, setPlace] = useState(suggested);
  const [cursor, setCursor] = useState(0);
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const card = useRef<HTMLDivElement>(null);
  useEffect(() => {
    focusArrived(card.current);
  }, [step]);

  const inProject = (id: string) => places.filter(p => p.projectId === id);
  /** How many places a project offers, the new worktree among them in the suggested project. */
  const choices = (id: string) =>
    inProject(id).length + (newWorktree && id === proposal.projectId ? 1 : 0);

  const steps: Step[] = [
    'start',
    ...(projects.length > 1 ? (['project'] as const) : []),
    ...(choices(projectId) > 1 ? (['place'] as const) : []),
  ];

  const index = steps.indexOf(step);

  const go = (to: Step) => {
    clearTimeout(timer.current);
    setPicked(null);
    setStep(to);
  };

  const send = async (approved: boolean, key = place) => {
    if (busy) return;
    clearTimeout(timer.current);
    setBusy(true);
    const target = key === NEW ? undefined : places.find(p => keyOf(p) === key);
    // Another place than suggested; an existing one instead of the new worktree drops it.
    const moved = approved && target && key !== suggested;
    const {newWorktree: _, ...existing} = proposal;
    await onAnswer(
      approved,
      moved
        ? {
            ...existing,
            projectId: target.projectId,
            worktreeId: target.worktreeId,
            placement: target.placement,
          }
        : undefined,
    ).catch(() => setBusy(false));
  };

  /** Show the pick for a beat, then go on: to the next step, or send after the last. */
  const advance = (key: string, then: () => void) => {
    setPicked(key);
    clearTimeout(timer.current);
    timer.current = setTimeout(then, ADVANCE_MS);
  };

  const after = (from: Step, project = projectId): Step | null => {
    const order: Step[] = [
      'start',
      ...(projects.length > 1 ? (['project'] as const) : []),
      ...(choices(project) > 1 ? (['place'] as const) : []),
    ];

    return order[order.indexOf(from) + 1] ?? null;
  };

  function rowsFor(s: Step): Row[] {
    if (s === 'start')
      return [
        {
          key: 'yes',
          label: 'Start it',
          selected: false,
          pick: () =>
            advance('yes', () => {
              const next = after('start');
              if (next) go(next);
              else void send(true);
            }),
        },
        {
          key: 'no',
          label: "Don't start",
          selected: false,
          pick: () => void send(false),
        },
      ];

    if (s === 'project')
      return projects.map(p => ({
        key: p.projectId,
        label: p.projectName,
        meta: p.projectId === proposal.projectId ? 'Suggested' : undefined,
        selected: p.projectId === projectId,
        pick: () => {
          const options = inProject(p.projectId);
          // Keep the suggested place in its own project; elsewhere, start from the project's main checkout.
          const key =
            p.projectId === proposal.projectId
              ? suggested
              : keyOf(options.find(o => !o.worktreeId) ?? options[0]!);

          setProjectId(p.projectId);
          setPlace(key);
          advance(p.projectId, () => {
            const next = after('project', p.projectId);
            if (next) go(next);
            else void send(true, key);
          });
        },
      }));

    const fresh: Row[] =
      newWorktree && projectId === proposal.projectId
        ? [
            {
              key: NEW,
              label: `New worktree on ${newWorktree.branch}`,
              meta:
                newWorktree.existing || !newWorktree.base
                  ? 'Existing branch'
                  : `From ${newWorktree.base}`,
              selected: place === NEW,
              pick: () => {
                setPlace(NEW);
                advance(NEW, () => void send(true, NEW));
              },
            },
          ]
        : [];

    return [
      ...fresh,
      ...inProject(projectId).map(p => ({
        key: keyOf(p),
        label: p.name,
        meta: placeMeta(p, places),
        selected: keyOf(p) === place,
        pick: () => {
          setPlace(keyOf(p));
          advance(keyOf(p), () => void send(true, keyOf(p)));
        },
      })),
    ];
  }

  // The project it would be in holds for the place suggested and that workspace's main checkout, as the host keeps it.
  const chosen = places.find(p => keyOf(p) === place);
  const groupName =
    projectId === proposal.projectId &&
    (place === suggested || (chosen && !chosen.worktreeId))
      ? proposal.groupName
      : undefined;

  const rows = rowsFor(step);
  const at = Math.min(cursor, rows.length - 1);
  const chosenRow = Math.max(
    0,
    rows.findIndex(r => r.selected),
  );

  // Each step opens with the cursor on what's chosen so far, so ↵ alone keeps the suggestion.
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- only when the step changes
  useEffect(() => setCursor(chosenRow), [step]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (busy || e.target !== card.current) return;
    if (e.key === 'ArrowDown') setCursor(Math.min(rows.length - 1, at + 1));
    else if (e.key === 'ArrowUp') setCursor(Math.max(0, at - 1));
    else if (e.key === 'Enter') rows[at]?.pick();
    else if (e.key === 'ArrowLeft' && index > 0) go(steps[index - 1]!);
    else return;
    e.preventDefault();
  };

  return (
    // role="presentation": it only routes the menu's keys, and isn't a control itself.
    <div
      ref={card}
      role="presentation"
      tabIndex={-1}
      onKeyDown={onKeyDown}
      className="flex flex-col overflow-hidden rounded-(--radius-card) border border-hairline bg-surface shadow-(--shadow-md) outline-none"
    >
      <div className="flex items-baseline gap-2 px-4 pt-3.5 pb-1">
        {index > 0 && (
          <button
            type="button"
            onClick={() => go(steps[index - 1]!)}
            disabled={busy}
            className="-ml-1 self-center text-muted-soft transition-colors duration-(--duration-fast) hover:text-ink"
            aria-label="Previous step"
          >
            <ChevronLeftIcon size={13} />
          </button>
        )}
        <h3 className="min-w-0 flex-1 type-body text-pretty text-ink">
          {PROMPTS[step]}
        </h3>
        {steps.length > 1 && (
          <span className="shrink-0 type-small text-muted-soft tabular-nums">
            {index + 1} / {steps.length}
          </span>
        )}
      </div>

      <Details proposal={proposal} />
      {groupName && (
        <p className="min-w-0 truncate px-4 type-small text-muted-soft">
          In the project <span className="text-muted-ink">{groupName}</span>
        </p>
      )}

      <fieldset disabled={busy} className="flex min-w-0 flex-col p-1.5">
        <legend className="sr-only">{PROMPTS[step]}</legend>
        {rows.map((row, n) => {
          const selected = picked ? picked === row.key : row.selected;

          return (
            <button
              key={row.key}
              type="button"
              aria-pressed={selected}
              onMouseMove={() => setCursor(n)}
              onClick={row.pick}
              className={cn(
                'flex min-h-8 min-w-0 items-center gap-2.5 rounded-(--radius-control) px-2.5 py-1.5 text-left type-small outline-none',
                n === at && CURSOR,
              )}
            >
              <Mark selected={selected} round />
              <span className="min-w-0 flex-1 truncate text-ink">
                {row.label}
              </span>
              {busy && selected ? (
                <span className="text-muted-soft">
                  <SpinnerIcon size={12} />
                </span>
              ) : (
                row.meta && (
                  <span className="shrink-0 text-muted-soft">{row.meta}</span>
                )
              )}
            </button>
          );
        })}
      </fieldset>

      <div className="flex h-10 items-center gap-3 border-t border-hairline-soft bg-surface-soft px-4 type-caption text-muted-soft">
        <span className="flex items-center gap-1">
          <Kbd>↑↓</Kbd> Move
        </span>
        <span className="flex items-center gap-1">
          <Kbd>↵</Kbd> Pick
        </span>
        <span className="ml-auto">It runs on its own, in the sidebar</span>
      </div>
    </div>
  );
}

/** The new thread's title, with what it will be told and why folded beneath it. */
function Details({proposal}: {proposal: ThreadProposal}) {
  const [open, setOpen] = useState(false);
  const on = runsOn(proposal);

  return (
    <div className="flex flex-col px-2.5">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(o => !o)}
        className="group/details flex min-h-7 min-w-0 items-center gap-1.5 rounded-(--radius-control) px-1.5 text-left type-small text-muted-ink outline-none transition-colors duration-(--duration-fast) hover:text-ink focus-visible:bg-floor-hover"
      >
        <ChevronRightIcon
          size={12}
          className={cn(
            'shrink-0 text-muted-soft transition-[rotate] duration-(--duration-fast) ease-(--ease-out)',
            open && 'rotate-90',
          )}
        />
        <span className="min-w-0 truncate">{proposal.title}</span>
        {on && (
          <span className="ml-auto shrink-0 pl-2 type-caption text-muted-soft">
            {on}
          </span>
        )}
      </button>
      {open && (
        <div className="mx-1.5 mt-1 mb-1 flex max-h-64 flex-col gap-2 overflow-y-auto border-l border-hairline pl-3">
          <p className="type-small whitespace-pre-wrap wrap-break-word text-ink">
            {proposal.prompt}
          </p>
          {proposal.reason && (
            <p className="type-small text-pretty text-muted-soft">
              {proposal.reason}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/** What a place is, at the end of its row: the main checkout or a worktree, and where, when the project has both. */
function placeMeta(p: ThreadPlace, places: readonly ThreadPlace[]): string {
  const kind = p.worktreeId ? 'Worktree' : 'Default branch';
  const both =
    new Set(
      places.filter(x => x.projectId === p.projectId).map(x => x.placement),
    ).size > 1;

  return both
    ? `${kind} · ${p.placement === 'cloud' ? 'Cloud' : 'This computer'}`
    : kind;
}
