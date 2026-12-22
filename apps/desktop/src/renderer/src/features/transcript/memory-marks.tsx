import type {
  MemoryLearned,
  MemoryScope,
  RecalledEntry,
} from '@n8n-werk/protocol';
import {useState} from 'react';

import {BrainIcon, SparkIcon} from '@/components/icons';
import {Button} from '@/components/ui/button';
import {Popover, PopoverContent, PopoverTrigger} from '@/components/ui/popover';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {cn} from '@/lib/utils';

/**
 * Long-term memory at work, shown where it happened: what a turn was given from memory ("Used"), and what the thread
 * taught it ("Learned"). Both sit beside the turn's cost as a quiet count that opens one list, each row with the one
 * thing the user may want to do about it: say it didn't belong, or take it back.
 */

const MARKS =
  'flex cursor-pointer items-center gap-2 rounded-(--radius-sm) px-1 type-small tabular-nums text-muted-soft dark:opacity-70 transition-[color,opacity] duration-(--duration-fast) ease-(--ease-out) hover:text-ink hover:opacity-100 data-popup-open:text-ink data-popup-open:opacity-100';

const count = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? one : many}`;

/** Whose memory an entry is in, as the Memory page names the places. */
const placeOf = (scope: MemoryScope, projectName?: string) =>
  scope.kind === 'user'
    ? 'Yours'
    : scope.kind === 'system'
      ? scope.name
      : scope.kind === 'group'
        ? (projectName ?? 'This project')
        : 'This workspace';

const WHERE: Record<string, string> = {
  yours: 'Yours',
  project: 'This workspace',
  'named-project': 'This project',
};

function Row({
  text,
  where,
  inferred,
  note,
  children,
}: {
  text: string;
  where: string;
  inferred?: boolean;
  /** Said instead of the action once it's done. */
  note?: string;
  children?: React.ReactNode;
}) {
  return (
    <li className="flex items-start gap-3 border-t border-hairline-soft py-2 first:border-t-0 first:pt-0 last:pb-0">
      <div className="min-w-0 flex-1">
        <div className="type-small text-ink">{text}</div>
        <div className="type-caption text-muted-soft">
          {where}
          {inferred && ' · inferred from how you work'}
        </div>
      </div>
      {note ? (
        <span className="shrink-0 py-1 type-caption text-muted-soft">
          {note}
        </span>
      ) : (
        children
      )}
    </li>
  );
}

/**
 * A turn's memory marks: how many entries it was given from long-term memory, and how many it taught it, opening
 * the list of both. Renders nothing when there are neither.
 */
export function MemoryMarks({
  threadId,
  recalled,
  learned,
  className,
}: {
  threadId: string | null;
  recalled?: RecalledEntry[];
  learned?: MemoryLearned[];
  className?: string;
}) {
  // What the user said didn't belong, for as long as the thread stays open; memory keeps the count. Kept here, since
  // the list unmounts whenever the popover closes.
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());

  const used = threadId && recalled?.length ? recalled : [];
  const taught = learned ?? [];
  if (used.length === 0 && taught.length === 0) return null;

  const label = [
    used.length > 0 && `Used ${count(used.length, 'memory', 'memories')}`,
    taught.length > 0 && `Learned ${count(taught.length, 'thing', 'things')}`,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <span className={cn('flex', className)}>
      <Popover>
        <Tooltip>
          <TooltipTrigger
            render={
              <PopoverTrigger
                render={<button type="button" />}
                aria-label={label}
                className={MARKS}
                // Inside a <summary>, the click shouldn't also fold or unfold it; the popover still opens.
                onClick={e => e.preventDefault()}
              />
            }
          >
            {used.length > 0 && (
              <span className="flex items-center gap-1">
                <BrainIcon size={12} className="shrink-0" />
                {used.length}
              </span>
            )}
            {taught.length > 0 && (
              <span className="flex items-center gap-1">
                <SparkIcon size={12} className="shrink-0" />
                {taught.length}
              </span>
            )}
          </TooltipTrigger>
          <TooltipContent>{label}</TooltipContent>
        </Tooltip>
        <PopoverContent
          aria-label="Memory details"
          align="end"
          className="w-96"
        >
          <div className="flex flex-col gap-4">
            {used.length > 0 && threadId && (
              <UsedList
                threadId={threadId}
                entries={used}
                dismissed={dismissed}
                setDismissed={setDismissed}
              />
            )}
            {taught.length > 0 && <LearnedList learned={taught} />}
          </div>
        </PopoverContent>
      </Popover>
    </span>
  );
}

/** What the agent was given from long-term memory during a turn, because its work touched it. */
function UsedList({
  threadId,
  entries,
  dismissed,
  setDismissed,
}: {
  threadId: string;
  entries: RecalledEntry[];
  dismissed: ReadonlySet<string>;
  setDismissed: React.Dispatch<React.SetStateAction<ReadonlySet<string>>>;
}) {
  const dismiss = (id: string) => {
    setDismissed(prev => new Set(prev).add(id));
    void host.memoryNotRelevant(threadId, id).catch(() =>
      setDismissed(prev => {
        const next = new Set(prev);
        next.delete(id);

        return next;
      }),
    );
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="type-small font-medium text-ink">
        Brought up from memory
      </div>
      <p className="type-caption text-muted-ink">
        Given to the agent in this turn because your message or its work touched
        on them. Each comes up once in a thread.
      </p>
      <ul className="flex flex-col">
        {entries.map(e => (
          <Row
            key={e.id}
            text={e.text}
            where={WHERE[e.where] ?? e.where}
            inferred={e.inferred}
            note={dismissed.has(e.id) ? 'Will come up less often' : undefined}
          >
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="shrink-0"
              onClick={() => dismiss(e.id)}
            >
              Not relevant
            </Button>
          </Row>
        ))}
      </ul>
    </div>
  );
}

/** What a turn taught long-term memory: saved by the agent during it, or noticed in the background after it. */
function LearnedList({learned}: {learned: MemoryLearned[]}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const undo = (l: MemoryLearned) => {
    setBusy(l.entryId);
    setError(null);
    // The list comes back without it once memory says it changed.
    void host
      .memoryUndo(l.entryId, l.version)
      .catch(err => setError(ipcErrorMessage(err)))
      .finally(() => setBusy(null));
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="type-small font-medium text-ink">
        Learned from this turn
      </div>
      <p className="type-caption text-muted-ink">
        Kept in memory for later threads. Undo takes one back, and it isn&apos;t
        suggested again.
      </p>
      <ul className="flex flex-col">
        {learned.map(l => (
          <Row
            key={l.entryId}
            text={l.text}
            where={`${placeOf(l.scope, l.projectName)}${l.kind === 'updated' ? ' · updated' : ''}`}
            inferred={l.inferred}
            note={l.current ? undefined : 'Changed since'}
          >
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="shrink-0"
              disabled={busy !== null}
              onClick={() => undo(l)}
            >
              {busy === l.entryId ? 'Undoing…' : 'Undo'}
            </Button>
          </Row>
        ))}
      </ul>
      {error && <div className="type-caption text-danger">{error}</div>}
    </div>
  );
}
