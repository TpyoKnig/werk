import {
  type MemoryChange,
  type MemoryEntry,
  type MemoryDetail,
  type MemoryProposal,
  type MemoryRevision,
  type MemoryScope,
  memoryScopeKey,
} from '@n8n-werk/protocol';
import type {SettingsUpdate} from '@n8n-werk/protocol/host-api/inputs';
import type {
  AppSettings,
  Project,
  ThreadSummary,
  WorkspaceGroup,
} from '@n8n-werk/protocol/host-api/types';
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  BlocksIcon,
  BrainIcon,
  CheckCircle2Icon,
  FolderIcon,
  HistoryIcon,
  MessageSquareTextIcon,
  PinIcon,
  PinOffIcon,
  SearchIcon,
  UserRoundIcon,
} from 'lucide-react';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import {
  MoreIcon,
  PencilIcon,
  PlusIcon,
  TrashIcon,
  XIcon,
} from '@/components/icons';
import {Page, PageBody} from '@/components/page';
import {Pager} from '@/components/pager';
import {
  SettingsCard,
  SettingsCount,
  SettingsGroup,
  SettingsGroupHead,
  SettingsGroupTitle,
  SettingsHeader,
  SettingsRow,
} from '@/components/settings-group';
import {SettingsSelect} from '@/components/settings-select';
import {Button} from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {Input} from '@/components/ui/input';
import {Textarea} from '@/components/ui/textarea';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {usePage} from '@/components/use-page';
import {ProjectGlyph} from '@/features/projects';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {notify} from '@/lib/notify';
import {isShortcut} from '@/lib/shortcuts';
import {telemetry} from '@/lib/telemetry';
import {cn} from '@/lib/utils';

import {
  findAll,
  groupPlace,
  type MemoryData,
  type MemoryPlace,
  type MemoryView,
  placeView,
} from './use-memory';

const day = (ms: number) =>
  new Date(ms).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });

/** A quiet date for a row: "Today", "Yesterday", "Oct 28", or with the year when it isn't this one. */
const shortDay = (ms: number) => {
  const d = new Date(ms);
  const now = new Date();
  const days = Math.round(
    (new Date(now.toDateString()).getTime() -
      new Date(d.toDateString()).getTime()) /
      86_400_000,
  );

  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';

  return d.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(d.getFullYear() === now.getFullYear() ? {} : {year: 'numeric'}),
  });
};

/** Memory text with `backticked` spans shown as inline code, so ids and names stand apart from the prose. */
function MemoryText({text}: {text: string}) {
  return text.split(/(`[^`\n]+`)/).map((part, i) =>
    part.length > 2 && part.startsWith('`') && part.endsWith('`') ? (
      <code
        key={i}
        className="rounded-sm bg-surface-card px-1 py-px font-mono text-[0.86em] break-all text-ink"
      >
        {part.slice(1, -1)}
      </code>
    ) : (
      part
    ),
  );
}

/** A small quiet label: kinds and states. */
function Capsule({
  children,
  tone = 'plain',
  title,
}: {
  children: ReactNode;
  tone?: 'plain' | 'accent';
  /** Shown on hover: what the label means. */
  title?: string;
}) {
  return (
    <span
      title={title}
      className={cn(
        'inline-flex h-5 items-center gap-1 rounded-(--radius-pill) border px-1.5 type-caption text-[11px]/[14px] font-medium [&_svg]:size-3',
        tone === 'plain'
          ? 'border-hairline text-muted-ink'
          : 'border-hairline bg-surface-card text-ink',
      )}
    >
      {children}
    </span>
  );
}

/** Runs an action and keeps its error to show beside it; `done`, when given, is toasted once it worked. */
function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (
    f: () => Promise<unknown>,
    done?: string,
  ): Promise<boolean> => {
    setBusy(true);
    setError(null);

    try {
      await f();
      if (done) notify(done);

      return true;
    } catch (err) {
      setError(ipcErrorMessage(err));

      return false;
    } finally {
      setBusy(false);
    }
  };

  return {busy, error, run};
}

function ErrorLine({error}: {error: string | null}) {
  return error ? (
    <span role="alert" className="type-caption text-danger">
      {error}
    </span>
  ) : null;
}

function MemoryEmptyState({
  icon,
  title,
  detail,
  action,
  extra,
}: {
  icon: ReactNode;
  title: string;
  detail: string;
  action?: {label: string; onClick: () => void} | null;
  /** More to offer beside the action, e.g. a second button with its own line of help. */
  extra?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center rounded-[10px] border border-dashed border-hairline px-6 py-10 text-center">
      {icon}
      <p className="text-[13px] font-medium text-ink">{title}</p>
      <p className="mt-1 max-w-[320px] text-[12px] text-muted-ink">{detail}</p>
      {(action || extra) && (
        <div className="mt-3.5 flex flex-wrap items-center justify-center gap-2">
          {action && (
            <Button
              size="sm"
              variant="outline"
              onClick={action.onClick}
              className="h-7 px-3 text-[12px]"
            >
              {action.label}
            </Button>
          )}
          {extra}
        </div>
      )}
    </div>
  );
}

/** The Memory section: one page for what waits for approval, or one place's entries. */
export function MemoryPage({
  data,
  view,
  settings,
  onSave,
  onOpenThread,
  threads,
}: {
  data: MemoryData;
  view: MemoryView;
  settings: AppSettings;
  onSave: (update: SettingsUpdate) => Promise<void>;
  onOpenThread: (threadId: string) => void;
  /** To name the thread a memory came from. */
  threads: readonly ThreadSummary[];
}): ReactNode {
  const place = view.startsWith('scope:')
    ? data.places.find(p => placeView(p.key) === view)
    : undefined;

  const lastTrackedView = useRef<string | null>(null);
  const resolvedViewKind =
    view === 'pending' ? 'pending' : (place?.scope.kind ?? 'user');

  useEffect(() => {
    const key = `${view}:${resolvedViewKind}`;
    if (lastTrackedView.current === key) return;
    lastTrackedView.current = key;
    telemetry.track('memory_page_viewed', {view: resolvedViewKind});
  }, [view, resolvedViewKind]);

  const lookup = useThreadLookup(threads, data.projects, onOpenThread);

  return (
    <ThreadsContext.Provider value={lookup}>
      <Page wide>
        <PageBody key={view}>
          {view === 'pending' ? (
            <PendingView data={data} settings={settings} onSave={onSave} />
          ) : (
            <PlaceView
              place={place ?? data.places[0]!}
              onOpenThread={onOpenThread}
            />
          )}
        </PageBody>
      </Page>
    </ThreadsContext.Provider>
  );
}

/**
 * One named project's memory, for the project's own Memory tab: what waits for the user's review, then the same
 * list the Memory page shows for a place.
 */
export function ScopeMemory({
  project,
  group,
  projects,
  threads,
  actions,
}: {
  /** The workspace the project is in. */
  project: Project;
  group: Pick<WorkspaceGroup, 'id' | 'name'>;
  /** Every workspace, to name the one a thread ran in. */
  projects: readonly Project[];
  /** To name the thread a memory came from. */
  threads: readonly ThreadSummary[];
  /** More the page offers for this memory, in the toolbar left of "Add memory" and in the empty state. */
  actions?: ScopeActions;
}): ReactNode {
  const {id: groupId, name} = group;
  const place = useMemo(
    () => groupPlace(project, {id: groupId, name}),
    [project, groupId, name],
  );

  // Keyed on the scope, so a workspace push (a new `project` object) doesn't fetch the entries again.
  const {key} = place;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the key is the scope
  const scope = useMemo(() => place.scope, [key]);
  const stable = useMemo(() => ({...place, scope}), [place, scope]);
  const places = useMemo(() => [stable], [stable]);
  const [pending, setPending] = useState<MemoryProposal[]>([]);

  useEffect(() => {
    let live = true;
    const load = () =>
      void host
        .memoryProposals([scope])
        .then(
          found =>
            live &&
            setPending(found.filter(p => memoryScopeKey(p.scope) === key)),
        )
        // The list below shows its own error when memory can't be read.
        .catch(() => undefined);

    load();
    const off = host.onMemoryChanged(load);

    return () => {
      live = false;
      off();
    };
  }, [scope, key]);

  const openThread = useCallback((id: string) => void host.openThread(id), []);
  const lookup = useThreadLookup(threads, projects, openThread);

  return (
    <ThreadsContext.Provider value={lookup}>
      <PendingList
        title="Needs your review"
        pending={pending}
        places={places}
      />
      <PlaceView
        place={stable}
        onOpenThread={openThread}
        embedded
        actions={actions}
      />
    </ThreadsContext.Provider>
  );
}

/** What a page adds to a place's memory, drawn for the toolbar or for the empty state. */
export type ScopeActions = (where: 'toolbar' | 'empty') => ReactNode;

/* ------------------------------------------------------ Where it came from */

interface ThreadLookup {
  title: (id: string) => string | undefined;
  /** The project the thread ran in, when it still exists. */
  projectOf: (id: string) => Project | undefined;
  open: (id: string) => void;
}

const ThreadsContext = createContext<ThreadLookup | null>(null);

function useThreadLookup(
  threads: readonly ThreadSummary[],
  projects: readonly Project[],
  onOpenThread: (threadId: string) => void,
): ThreadLookup {
  return useMemo(() => {
    const titles = new Map(threads.map(t => [t.id, t.title]));
    const byId = new Map(projects.map(p => [p.id, p]));
    const projectOf = new Map(threads.map(t => [t.id, byId.get(t.projectId)]));

    return {
      title: id => titles.get(id),
      projectOf: id => projectOf.get(id),
      open: onOpenThread,
    };
  }, [threads, projects, onOpenThread]);
}

/** The thread id in a memory source such as `thread:<id>`. */
const threadIdOf = (source?: string) => /^thread:(.+)$/.exec(source ?? '')?.[1];

/** The thread a source points at, with its title when the thread still exists. */
function useThreadOf(source?: string) {
  const lookup = useContext(ThreadsContext);
  const id = threadIdOf(source);
  if (!id || !lookup) return undefined;

  return {id, title: lookup.title(id), open: lookup.open};
}

interface Origin {
  label: string;
  detail: string;
}

/**
 * Where a memory came from, the same in every list: the thread (a link to it, plain once the thread is gone),
 * then how it was picked up, explained on hover.
 */
function SourceLine({
  thread,
  origin,
  place,
}: {
  thread?: ReturnType<typeof useThreadOf>;
  origin?: Origin;
  /** Which memory it goes into, with the same name and icon as the sidebar. */
  place?: MemoryPlace;
}) {
  return (
    <div className="flex max-w-[68ch] min-w-0 items-center gap-1.5 type-small text-muted-ink">
      {place ? (
        <>
          <span className="flex shrink-0 items-center gap-1 text-body">
            <PlaceIcon place={place} />
            {place.name}
          </span>
          {(thread || origin) && (
            <span aria-hidden className="shrink-0">
              ·
            </span>
          )}
        </>
      ) : (
        <MessageSquareTextIcon size={13} className="shrink-0" />
      )}
      {thread &&
        (thread.title ? (
          <>
            <span className="shrink-0">From</span>
            <button
              type="button"
              className="min-w-0 cursor-pointer truncate text-ink underline decoration-hairline underline-offset-2 transition-[text-decoration-color] duration-(--duration-fast) hover:decoration-ink"
              onClick={() => thread.open(thread.id)}
            >
              {thread.title}
            </button>
          </>
        ) : (
          <span className="shrink-0">From a deleted thread</span>
        ))}
      {thread && origin && (
        <span aria-hidden className="shrink-0">
          ·
        </span>
      )}
      {origin && (
        <Tooltip>
          <TooltipTrigger
            render={<span />}
            className="shrink-0 cursor-help underline decoration-dotted decoration-muted-ink/60 underline-offset-2"
          >
            {origin.label}
          </TooltipTrigger>
          <TooltipContent>{origin.detail}</TooltipContent>
        </Tooltip>
      )}
    </div>
  );
}

/** What a kind of place says about itself: under its title, when it's empty, and as the example for a new entry. */
const PLACE_COPY = {
  user: {
    description: 'What the agent remembers about you, in every workspace.',
    empty: 'Tell the agent how you like to work, or add a memory here.',
    example: 'For example: I prefer small commits with short messages',
  },
  group: {
    description: 'What every thread in this project should know.',
    empty: '',
    example:
      'For example: Approvals stay behind the review flag until the audit is done',
  },
  other: {
    description: 'What the agent remembers about this workspace.',
    empty:
      'The agent suggests facts worth keeping as it works in this workspace.',
    example: 'For example: Run tests with pnpm test, not npm',
  },
};

function placeCopy(scope: MemoryScope) {
  if (scope.kind === 'user') return PLACE_COPY.user;
  if (scope.kind === 'group') return PLACE_COPY.group;

  return PLACE_COPY.other;
}

/** A place's icon, the same in the sidebar and on every row. */
function PlaceIcon({place}: {place: MemoryPlace}) {
  if (place.group) return <FolderIcon size={13} />;
  if (place.project)
    return <ProjectGlyph icon={place.project.icon} size={13} />;
  if (place.scope.kind === 'system') return <BlocksIcon size={13} />;

  return <UserRoundIcon size={13} />;
}

/* ---------------------------------------------------------------- A place */

function PlaceView({
  place,
  onOpenThread,
  embedded = false,
  actions,
}: {
  place: MemoryPlace;
  onOpenThread: (threadId: string) => void;
  /** Shown inside another page that already names the place: no header of its own. */
  embedded?: boolean;
  actions?: ScopeActions;
}) {
  const [query, setQuery] = useState('');
  const [archived, setArchived] = useState(false);
  const [adding, setAdding] = useState(false);
  const [entries, setEntries] = useState<MemoryEntry[] | null>(null);
  // How many active entries the place has, whatever the search shows: a tidy-up needs two.
  const [total, setTotal] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const load = () =>
      void findAll([place.scope], {text: query, all: archived})
        .then(found => {
          if (!live) return;
          if (!archived && !query.trim()) setTotal(found.length);
          setEntries(
            archived ? found.filter(e => isArchived(e, Date.now())) : found,
          );

          setError(null);
        })
        .catch(err => live && setError(ipcErrorMessage(err)));

    load();
    const off = host.onMemoryChanged(load);

    return () => {
      live = false;
      off();
    };
  }, [place.scope, query, archived]);

  // Entries keep the host's order: best match first when searching, else pinned then most recent. Without a search,
  // pinned comes first, then topics by size; with one, topics follow their best match (Map keeps first-seen order).
  const searching = query.trim() !== '';
  // A named project's memory has no topics: one list, in the host's order.
  const flat = place.scope.kind === 'group';
  const topics = useMemo(() => {
    if (flat) return entries?.length ? [['', entries] as const] : [];
    const groups = new Map<string, MemoryEntry[]>();

    for (const e of entries ?? []) {
      const topic = e.pinned ? 'Pinned' : e.topic || 'General';
      groups.set(topic, [...(groups.get(topic) ?? []), e]);
    }

    if (searching) return [...groups];

    return [...groups].sort(
      ([a, x], [b, y]) =>
        Number(b === 'Pinned') - Number(a === 'Pinned') || y.length - x.length,
    );
  }, [entries, searching, flat]);

  const isUser = place.scope.kind === 'user';
  const group = place.group;
  const copy = placeCopy(place.scope);

  const addButton = (
    <Button
      size="sm"
      onClick={() => setAdding(true)}
      disabled={adding}
      className="h-7 gap-1.5 px-3 text-[12px]"
    >
      <PlusIcon size={12} />
      Add memory
    </Button>
  );

  return (
    <>
      {!embedded && (
        <SettingsHeader
          title={isUser ? 'Your memory' : place.name}
          description={copy.description}
        >
          {addButton}
        </SettingsHeader>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[160px] flex-1">
          <SearchIcon
            size={13}
            className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-soft"
          />
          <Input
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="Filter memories…"
            aria-label="Search memory"
            className="h-8 pr-7 pl-8 text-[12.5px]"
            spellCheck={false}
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label="Clear search"
              className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-muted-soft hover:text-ink"
            >
              <XIcon size={12} />
            </button>
          )}
        </div>
        <SettingsSelect
          title="Show"
          label={archived ? 'Archived' : 'Active'}
          value={archived ? 'archived' : 'active'}
          aria-label="Show"
          onValueChange={v => setArchived(v === 'archived')}
          options={[
            {value: 'active', label: 'Active'},
            {value: 'archived', label: 'Archived'},
          ]}
        />
        {embedded && place.group && place.project && total >= 2 && (
          <TidyGroup
            projectId={place.project.id}
            groupId={place.group.id}
            onError={setError}
          />
        )}
        {embedded && actions?.('toolbar')}
        {embedded && addButton}
      </div>

      <ErrorLine error={error} />

      {adding && (
        <AddEntry scope={place.scope} onDone={() => setAdding(false)} />
      )}

      {entries === null ? null : topics.length === 0 ? (
        query.trim() ? (
          <MemoryEmptyState
            icon={<SearchIcon size={20} className="mb-2.5 text-muted-soft" />}
            title={`No memories matching "${query.trim()}"`}
            detail="Try different words, or check archived entries."
            action={{label: 'Clear search', onClick: () => setQuery('')}}
          />
        ) : archived ? (
          <MemoryEmptyState
            icon={<ArchiveIcon size={20} className="mb-2.5 text-muted-soft" />}
            title="Nothing archived"
            detail="Archived or expired memories will appear here."
            action={{label: 'Show active', onClick: () => setArchived(false)}}
          />
        ) : (
          <MemoryEmptyState
            icon={<BrainIcon size={20} className="mb-2.5 text-muted-soft" />}
            title={
              group
                ? 'This project has no memory yet'
                : 'Nothing remembered yet'
            }
            detail={
              group
                ? `Decisions, constraints and learnings that every thread in ${group.name} should know.`
                : copy.empty
            }
            action={
              adding
                ? null
                : {label: 'Add memory', onClick: () => setAdding(true)}
            }
            extra={actions?.('empty')}
          />
        )
      ) : (
        topics.map(([topic, list]) => (
          <SettingsGroup key={topic} className="mt-0 [&+&]:mt-3">
            {!flat && (
              <SettingsGroupHead>
                <SettingsGroupTitle className="first-letter:uppercase">
                  {topic} <SettingsCount>{list.length}</SettingsCount>
                </SettingsGroupTitle>
              </SettingsGroupHead>
            )}
            <SettingsCard>
              {list.map(e => (
                <EntryRow
                  key={e.id}
                  entry={e}
                  place={place}
                  hidePlace={embedded}
                  onOpenThread={onOpenThread}
                />
              ))}
            </SettingsCard>
          </SettingsGroup>
        ))
      )}
    </>
  );
}

/**
 * Tidies one named project's memory, from its Memory tab: merges and outdated entries come back as suggestions in
 * "Needs your review" above the list; rewordings are made directly and can be undone from an entry's history.
 */
function TidyGroup({
  projectId,
  groupId,
  onError,
}: {
  projectId: string;
  groupId: string;
  /** Shown with the list's own errors. */
  onError: (error: string | null) => void;
}) {
  const [busy, setBusy] = useState(false);

  const tidy = async () => {
    setBusy(true);
    onError(null);

    try {
      const r = await host.memoryCleanup(projectId, groupId);
      const tidied = r.tidied
        ? ` Tidied ${r.tidied} (undo from each memory's history).`
        : '';

      notify(
        r.proposed
          ? `Checked ${r.checked} memories; ${r.proposed} suggestions to review.${tidied}`
          : r.tidied
            ? `Checked ${r.checked} memories.${tidied}`
            : `Checked ${r.checked} memories; nothing to change.`,
      );
    } catch (err) {
      onError(ipcErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            className="h-7 px-2.5 text-[12px] text-muted-ink"
            onClick={() => void tidy()}
          />
        }
      >
        {busy ? 'Tidying…' : 'Tidy up'}
      </TooltipTrigger>
      <TooltipContent>
        Merge duplicates and flag what's outdated in this project's memory, for
        your review.
      </TooltipContent>
    </Tooltip>
  );
}

/** Marked stale, or past its expiry: kept, but no longer shown to the agent. */
const isArchived = (e: MemoryEntry, now: number) =>
  e.status === 'stale' || (e.expires ?? Infinity) < now;

/** Thread ids look like UUIDs; other sources (a dream, a manual add) don't open anything. */
const isThread = (source: string) => threadIdOf(source) !== undefined;

function AddEntry({scope, onDone}: {scope: MemoryScope; onDone: () => void}) {
  const [text, setText] = useState('');
  const {busy, error, run} = useAction();

  const add = async () => {
    if (!text.trim()) return;

    const ok = await run(
      () =>
        host.memoryApply(scope, {
          kind: 'add',
          fields: {text: text.trim(), confidence: 'observed'},
        }),
      'Memory added',
    );

    if (ok) onDone();
  };

  return (
    <SettingsCard className="gap-3 py-4">
      <form
        className="flex flex-col gap-3"
        onSubmit={e => {
          e.preventDefault();
          void add();
        }}
      >
        <Textarea
          autoFocus
          value={text}
          onChange={e => setText(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Escape') onDone();
            if (isShortcut('submit-field', e)) void add();
          }}
          placeholder={placeCopy(scope).example}
          rows={2}
          maxLength={500}
        />
        <div className="flex items-center gap-2">
          <span className="flex-1 type-caption text-muted-ink">
            One fact, in a sentence. Never paste keys or passwords.
          </span>
          <ErrorLine error={error} />
          <Button type="button" variant="ghost" size="sm" onClick={onDone}>
            Cancel
          </Button>
          <Button type="submit" size="sm" disabled={busy || !text.trim()}>
            Save
          </Button>
        </div>
      </form>
    </SettingsCard>
  );
}

/** Memory text cut to one line, with "Show more" when it doesn't fit or there are details behind it. */
function ClampedText({
  text,
  details,
  artifact,
  note,
  source,
  origin,
  meta,
  muted,
  struck,
}: {
  /** A line shown under the text at all times, with the toggle at its end. */
  meta?: ReactNode;
  /** Crossed out, for an entry a suggestion would forget. */
  struck?: boolean;
  text: string;
  details?: readonly MemoryDetail[];
  /** A saved file the entry carries, shown in full when open. */
  artifact?: {name: string; body: string};
  /** Plain prose shown when open, such as where a suggestion came from. */
  note?: string;
  /** Where it came from, e.g. `thread:<id>`: shown as a link to that thread when open. */
  source?: string;
  /** How it was picked up, shown beside the thread with its explanation on hover. */
  origin?: Origin;
  muted: boolean;
}) {
  const ref = useRef<HTMLParagraphElement>(null);
  const from = useThreadOf(source);
  const [open, setOpen] = useState(false);
  const [overflows, setOverflows] = useState(false);

  // Measured while clamped; re-measured when the row's width changes.
  useEffect(() => {
    const el = ref.current;
    if (!el || open) return;
    const measure = () => setOverflows(el.scrollWidth > el.clientWidth + 1);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);

    return () => ro.disconnect();
  }, [text, open]);

  return (
    <div className="flex min-w-0 flex-col items-start gap-0.5">
      <div className="flex max-w-full min-w-0 items-baseline gap-2">
        <p
          ref={ref}
          className={cn(
            'max-w-[68ch] min-w-0 type-body leading-relaxed text-ink',
            // Cut mid-word rather than at a word break, so "Show more" sits right after the ellipsis.
            // text-pretty only when open: `text-wrap` would override truncate's nowrap and let it wrap.
            open ? 'text-pretty' : 'truncate',
            muted && 'text-muted-ink',
            struck && 'text-muted-ink line-through',
          )}
        >
          <MemoryText text={text} />
        </p>
        {(overflows ||
          open ||
          !!details?.length ||
          !!artifact ||
          !!note ||
          !!from ||
          !!origin) && (
          <button
            type="button"
            aria-expanded={open}
            className="shrink-0 cursor-pointer type-caption whitespace-nowrap text-muted-soft transition-[color] duration-(--duration-fast) hover:text-ink"
            onClick={() => setOpen(o => !o)}
          >
            {open ? 'Show less' : 'Show more'}
          </button>
        )}
      </div>
      {open && !!details?.length && (
        <dl className="mt-1.5 mb-1 grid max-w-[68ch] grid-cols-[auto_1fr] gap-x-4 gap-y-1 type-small">
          {details.map((d, i) => (
            <div key={i} className="contents">
              <dt className="text-muted-ink">{d.key}</dt>
              <dd className="min-w-0 font-mono text-[0.9em] break-words text-ink">
                {d.value}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {open && artifact && (
        <div className="mt-1.5 mb-1 max-w-[68ch]">
          <p className="type-caption text-muted-ink">{artifact.name}</p>
          <pre className="mt-1 max-h-64 overflow-auto font-mono text-[0.85em] whitespace-pre-wrap text-ink">
            {artifact.body}
          </pre>
        </div>
      )}
      {open && note && (
        <p className="mt-1 mb-1 max-w-[68ch] type-small text-pretty text-muted-ink">
          {note}
        </p>
      )}
      {open && (from || origin) && (
        <div className="mt-1 mb-1">
          <SourceLine thread={from} origin={origin} />
        </div>
      )}
      {meta && <div className="mt-1.5">{meta}</div>}
    </div>
  );
}

function EntryRow({
  entry,
  place,
  hidePlace,
  onOpenThread,
}: {
  entry: MemoryEntry;
  /** The memory this entry belongs to, named at the row's bottom left with its icon. */
  place: MemoryPlace;
  /** Omit the redundant place badge when rendered inside that place's own Memory tab. */
  hidePlace?: boolean;
  onOpenThread: (threadId: string) => void;
}) {
  const lookup = useContext(ThreadsContext);
  // Your own memories came from a thread in some project: name that project, not "You".
  // A named project's entries all belong to that project, whichever thread they came from.
  const threadId = threadIdOf(entry.source);
  const project = place.group
    ? undefined
    : (threadId && lookup?.projectOf(threadId)) || place.project;

  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(entry.text);
  const [history, setHistory] = useState<MemoryRevision[] | null>(null);
  const {busy, error, run} = useAction();
  // When the row first showed; an entry expiring while the page is open shows as archived on the next visit.
  const [now] = useState(Date.now);
  const archived = isArchived(entry, now);

  const update = (change: MemoryChange, done: string) =>
    run(() => host.memoryApply(entry.scope, change), done);

  const save = async () => {
    if (
      await update(
        {
          kind: 'update',
          entryId: entry.id,
          fields: {text: text.trim()},
        },
        'Memory updated',
      )
    )
      setEditing(false);
  };

  return (
    <div className="group/entry relative flex flex-col gap-2 border-b border-hairline-soft py-4 last:border-b-0">
      <div className="flex items-start gap-4">
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          {editing ? (
            <Textarea
              autoFocus
              value={text}
              onChange={e => setText(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Escape') {
                  setText(entry.text);
                  setEditing(false);
                }

                if (isShortcut('submit-field', e)) void save();
              }}
              rows={2}
            />
          ) : (
            <ClampedText
              text={entry.text}
              details={entry.details}
              artifact={entry.artifact}
              source={entry.source}
              muted={archived}
            />
          )}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
            {!hidePlace && (
              <span className="flex min-w-0 items-center gap-1.5 type-small text-muted-ink">
                {project ? (
                  <>
                    <ProjectGlyph icon={project.icon} size={13} />
                    <span className="truncate">{project.name}</span>
                  </>
                ) : (
                  <>
                    <PlaceIcon place={place} />
                    <span className="truncate">{place.name}</span>
                  </>
                )}
              </span>
            )}
            <span className="flex flex-wrap items-center gap-1.5">
              {entry.pinned && (
                <Capsule tone="accent">
                  <PinIcon /> Pinned
                </Capsule>
              )}
              {entry.confidence === 'inferred' && <Capsule>Inferred</Capsule>}
              {entry.status === 'stale' && <Capsule>Stale</Capsule>}
              {entry.status !== 'stale' && archived && (
                <Capsule>Expired</Capsule>
              )}
              <ErrorLine error={error} />
            </span>
          </div>
        </div>

        {!editing && (
          <span
            className="shrink-0 pt-0.5 type-caption whitespace-nowrap text-muted-ink tabular-nums transition-opacity duration-(--duration-fast) group-focus-within/entry:opacity-0 group-hover/entry:opacity-0 group-has-data-popup-open/entry:opacity-0"
            title={`${entry.version > 1 ? 'Edited' : 'Added'} ${day(entry.updatedAt)}`}
          >
            {shortDay(entry.updatedAt)}
            {entry.version > 1 && ' · edited'}
          </span>
        )}

        {editing ? (
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setText(entry.text);
                setEditing(false);
              }}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              disabled={busy || !text.trim()}
              onClick={() => void save()}
            >
              Save
            </Button>
          </div>
        ) : (
          // Quiet until the row is hovered or focused, so a long list reads as text.
          // Sits over the date, which fades out as these fade in.
          <div className="absolute top-3 -right-1.5 flex items-center gap-0.5 opacity-0 transition-opacity duration-(--duration-fast) group-focus-within/entry:opacity-100 group-hover/entry:opacity-100 has-data-popup-open:opacity-100">
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="Edit"
              title="Edit"
              onClick={() => setEditing(true)}
            >
              <PencilIcon size={14} />
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label="More"
                    title="More"
                  />
                }
              >
                <MoreIcon size={14} />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-44">
                <DropdownMenuItem
                  onClick={() =>
                    void update(
                      {
                        kind: 'update',
                        entryId: entry.id,
                        fields: {pinned: !entry.pinned},
                      },
                      entry.pinned ? 'Unpinned' : 'Pinned to top',
                    )
                  }
                >
                  {entry.pinned ? (
                    <PinOffIcon size={14} />
                  ) : (
                    <PinIcon size={14} />
                  )}
                  {entry.pinned ? 'Unpin' : 'Pin to top'}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() =>
                    void update(
                      {
                        kind: 'update',
                        entryId: entry.id,
                        fields: {},
                        status: entry.status === 'stale' ? 'active' : 'stale',
                      },
                      entry.status === 'stale'
                        ? 'Memory restored'
                        : 'Memory archived',
                    )
                  }
                >
                  {entry.status === 'stale' ? (
                    <ArchiveRestoreIcon size={14} />
                  ) : (
                    <ArchiveIcon size={14} />
                  )}
                  {entry.status === 'stale' ? 'Restore' : 'Archive'}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() =>
                    history
                      ? setHistory(null)
                      : void run(async () =>
                          setHistory(await host.memoryHistory(entry.id)),
                        )
                  }
                >
                  <HistoryIcon size={14} />
                  {history ? 'Hide history' : 'Show history'}
                </DropdownMenuItem>
                {isThread(entry.source) && (
                  <DropdownMenuItem
                    onClick={() => onOpenThread(threadIdOf(entry.source)!)}
                  >
                    <MessageSquareTextIcon size={14} />
                    Open the thread it came from
                  </DropdownMenuItem>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  onClick={() =>
                    void update(
                      {kind: 'remove', entryId: entry.id},
                      'Memory forgotten',
                    )
                  }
                >
                  <TrashIcon size={14} />
                  Forget
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
      </div>

      {history && (
        <ol className="flex flex-col gap-2 border-l-2 border-hairline pl-3">
          {history.map(r => (
            <li key={r.version} className="flex items-start gap-2">
              <span className="flex min-w-0 flex-1 flex-col gap-1">
                <span
                  className={cn(
                    'type-small text-body',
                    !r.after && 'text-muted-ink italic',
                  )}
                >
                  {r.after ? r.after.text : 'Forgotten'}
                </span>
                <span className="flex flex-wrap gap-1.5">
                  <Capsule>{new Date(r.at).toLocaleString()}</Capsule>
                  <Capsule>{r.actor === 'user' ? 'You' : r.actor}</Capsule>
                  {r.version === entry.version && <Capsule>Current</Capsule>}
                </span>
              </span>
              {r.version !== entry.version && r.after && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() =>
                    void run(() => host.memoryRevert(entry.id, r.version))
                  }
                >
                  Restore this
                </Button>
              )}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

/* --------------------------------------------------------------- Overview */

function PendingView({
  data,
  settings,
  onSave,
}: {
  data: MemoryData;
  settings: AppSettings;
  onSave: (update: SettingsUpdate) => Promise<void>;
}) {
  const {busy, error, run} = useAction();
  const cleanupProject =
    data.threadProject ?? data.projects.find(p => !p.memoryOff);

  return (
    <>
      <SettingsHeader
        title="Overview"
        description="How memory is saved and tidied, and what the agent wants to remember, change or forget."
      />

      <SettingsCard>
        <SettingsRow
          title="Save new memories"
          description={
            settings.memoryAskFirst
              ? 'The agent asks before it remembers anything. Its suggestions wait here.'
              : 'The agent saves what it learns right away. You can edit, archive or forget anything later.'
          }
        >
          <SettingsSelect
            title="Save new memories"
            label={settings.memoryAskFirst ? 'Ask me first' : 'Automatically'}
            value={settings.memoryAskFirst ? 'ask' : 'auto'}
            aria-label="Save new memories"
            onValueChange={value =>
              void onSave({memoryAskFirst: value === 'ask'})
            }
            options={[
              {value: 'auto', label: 'Automatically'},
              {value: 'ask', label: 'Ask me first'},
            ]}
          />
        </SettingsRow>
        {cleanupProject && (
          <SettingsRow
            title="Tidy up"
            description="Organize memories into topics, merge duplicates, and flag anything outdated for review."
          >
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const r = await host.memoryCleanup(cleanupProject.id);
                  const tidied = r.tidied
                    ? ` Tidied ${r.tidied} (undo from each memory's history).`
                    : '';

                  notify(
                    r.proposed
                      ? `Checked ${r.checked} memories; ${r.proposed} suggestions to review.${tidied}`
                      : r.tidied
                        ? `Checked ${r.checked} memories.${tidied}`
                        : `Checked ${r.checked} memories; nothing to change.`,
                  );
                })
              }
            >
              {busy ? 'Tidying…' : 'Tidy memory'}
            </Button>
          </SettingsRow>
        )}
        <ErrorLine error={error} />
      </SettingsCard>

      {data.pending.length === 0 ? (
        <MemoryEmptyState
          icon={
            <CheckCircle2Icon size={20} className="mb-2.5 text-muted-soft" />
          }
          title="You're all caught up"
          detail="New suggestions show up here as the agent works."
        />
      ) : (
        <PendingList pending={data.pending} places={data.places} />
      )}
    </>
  );
}

/** The suggestions themselves: each to keep, reword or dismiss, or all accepted at once. */
function PendingList({
  pending,
  places,
  title = 'Suggestions',
}: {
  pending: readonly MemoryProposal[];
  /** To name the memory each suggestion goes into. */
  places: readonly MemoryPlace[];
  title?: string;
}) {
  const {busy, error, run} = useAction();
  // The entries that changes and removals are about, to show what they replace.
  const [targets, setTargets] = useState<Map<string, string>>(new Map());

  useEffect(() => {
    const scopes = pending
      .filter(p => p.change.kind !== 'add')
      .map(p => p.scope);

    if (!scopes.length) return;
    let live = true;
    void findAll(scopes, {all: true}).then(
      found => live && setTargets(new Map(found.map(e => [e.id, e.text]))),
    );

    return () => {
      live = false;
    };
  }, [pending]);

  const {visible, pager} = usePage(pending, INBOX_PAGE_SIZE);

  const placeOf = (scope: MemoryScope) => {
    const key = memoryScopeKey(scope);

    return places.find(p => p.key === key);
  };

  if (pending.length === 0) return null;

  return (
    <SettingsGroup>
      <SettingsGroupHead>
        <SettingsGroupTitle>
          {title} <SettingsCount>{pending.length}</SettingsCount>
        </SettingsGroupTitle>
        <span className="flex-1" />
        <ErrorLine error={error} />
        {pending.length > 1 && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() =>
              void run(
                () => Promise.all(pending.map(p => host.memoryApprove(p.id))),
                `Accepted ${pending.length} suggestions`,
              )
            }
          >
            {/* Accepting a removal forgets: "keep" would say the opposite. */}
            Accept all
          </Button>
        )}
      </SettingsGroupHead>
      <SettingsCard>
        {visible.map(p => (
          <PendingRow
            key={p.id}
            proposal={p}
            place={placeOf(p.scope)}
            current={
              p.change.kind === 'add'
                ? undefined
                : targets.get(p.change.entryId)
            }
          />
        ))}
      </SettingsCard>
      <Pager {...pager} />
    </SettingsGroup>
  );
}

const INBOX_PAGE_SIZE = 10;

function PendingRow({
  proposal,
  place,
  current,
}: {
  proposal: MemoryProposal;
  place?: MemoryPlace;
  /** The text of the entry it changes or forgets. */
  current?: string;
}) {
  const {change} = proposal;
  const original = change.kind === 'remove' ? '' : (change.fields.text ?? '');
  // An update that leaves the wording alone (archive, new topic, links…): shown as the entry it changes.
  const unworded = change.kind === 'update' && !change.fields.text;
  const archives = change.kind === 'update' && change.status === 'stale';
  const [text, setText] = useState(original);
  const [editing, setEditing] = useState(false);
  const {busy, error, run} = useAction();

  const keep = () =>
    run(
      () =>
        host.memoryApprove(
          proposal.id,
          change.kind !== 'remove' && text.trim() !== original
            ? ({
                ...change,
                fields: {...change.fields, text: text.trim()},
              } as MemoryChange)
            : undefined,
        ),
      change.kind === 'remove'
        ? 'Memory forgotten'
        : archives
          ? 'Memory archived'
          : unworded
            ? 'Memory updated'
            : 'Kept in memory',
    );

  const from = origin(proposal.reason);
  const thread = useThreadOf(proposal.source);
  const meta = <SourceLine place={place} thread={thread} origin={from} />;

  return (
    <div className="group/entry relative flex items-start gap-4 border-b border-hairline-soft py-4 last:border-b-0">
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        {editing ? (
          <Textarea
            autoFocus
            value={text}
            onChange={e => setText(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Escape') {
                setText(original);
                setEditing(false);
              }

              if (isShortcut('submit-field', e)) setEditing(false);
            }}
            rows={2}
          />
        ) : change.kind === 'remove' ? (
          <ClampedText
            text={current ?? 'An entry'}
            note={from?.detail ? `Why: ${from.detail}` : undefined}
            meta={meta}
            muted
            struck
          />
        ) : null}
        {!editing && unworded && (
          <ClampedText
            text={current ?? 'An entry'}
            note={[
              unwordedSummary(change),
              from?.label === 'Agent asked' ? `Why: ${from.detail}` : '',
            ]
              .filter(Boolean)
              .join(' ')}
            meta={meta}
            muted={archives}
          />
        )}
        {editing || unworded || change.kind === 'remove' ? null : (
          <ClampedText
            text={text}
            note={[
              change.kind === 'update' && current
                ? `Replaces “${current}”`
                : '',
            ]
              .filter(Boolean)
              .join(' ')}
            meta={meta}
            muted={false}
          />
        )}
        {!editing && <ErrorLine error={error} />}
      </div>

      {editing ? (
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setText(original);
              setEditing(false);
            }}
          >
            Cancel
          </Button>
          <Button
            size="sm"
            disabled={busy || !text.trim()}
            onClick={() => void keep()}
          >
            Keep
          </Button>
        </div>
      ) : (
        // The date and the actions share one cell, so the row keeps room for the wider actions and the text
        // truncates before them instead of running under them.
        <div className="grid shrink-0 justify-items-end *:col-start-1 *:row-start-1">
          <span
            className="pt-0.5 type-caption whitespace-nowrap text-muted-ink tabular-nums transition-opacity duration-(--duration-fast) group-focus-within/entry:opacity-0 group-hover/entry:opacity-0"
            title={day(proposal.createdAt)}
          >
            {shortDay(proposal.createdAt)}
          </span>
          {/* Quiet until the row is hovered or focused, over the date, like the memory lists. `relative` keeps it above
              the faded date: at opacity 0 the date paints in the positioned layer and would otherwise take the clicks. */}
          <div className="relative -mt-1 flex items-center gap-0.5 opacity-0 transition-opacity duration-(--duration-fast) group-focus-within/entry:opacity-100 group-hover/entry:opacity-100">
            {change.kind !== 'remove' && !unworded && (
              <Button
                size="icon-sm"
                variant="ghost"
                title="Reword"
                aria-label="Reword"
                onClick={() => setEditing(true)}
                disabled={busy}
              >
                <PencilIcon size={14} />
              </Button>
            )}
            <Button
              size="icon-sm"
              variant="ghost"
              title="Dismiss"
              aria-label="Dismiss"
              onClick={() =>
                void run(
                  () => host.memoryReject(proposal.id),
                  'Suggestion dismissed',
                )
              }
              disabled={busy}
            >
              <XIcon size={14} />
            </Button>
            <Button
              size="xs"
              variant="outline"
              onClick={() => void keep()}
              disabled={
                busy || (change.kind !== 'remove' && !unworded && !text.trim())
              }
            >
              {change.kind === 'remove'
                ? 'Forget'
                : archives
                  ? 'Archive'
                  : unworded
                    ? 'Apply'
                    : 'Keep'}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

/** What an update that keeps the entry's wording does to it, in a sentence. */
function unwordedSummary(
  change: Extract<MemoryChange, {kind: 'update'}>,
): string {
  if (change.status === 'stale')
    return 'Archives it: kept, but no longer shown to the agent.';
  if (change.status === 'active') return 'Restores it from the archive.';
  if (change.fields.topic) return `Files it under ${change.fields.topic}.`;
  if (change.fields.links) return 'Links it to related entries.';

  return 'Updates its details.';
}

/** Where a suggestion came from, as the memory watch tags it in the reason, e.g. "… (memory watch: observer)". */
const ORIGINS: Record<string, Origin> = {
  observer: {
    label: 'Thread notes',
    detail:
      'The agent keeps short notes on long threads so it can remember earlier turns. It noticed this while writing them.',
  },
  'idle-review': {
    label: 'Review',
    detail:
      'Found when the agent looked back over a thread after it went quiet.',
  },
  redirection: {
    label: 'Correction',
    detail: 'Learned from you redirecting, stopping or declining the agent.',
  },
  'fail-pass': {
    label: 'Fix',
    detail: 'A command failed and a variant of it worked.',
  },
  cleanup: {
    label: 'Cleanup',
    detail: 'Found when memory was checked against today\u2019s rules.',
  },
};

/** The origin badge for a suggestion: a known memory-watch source, else the agent's own reason. */
function origin(text?: string): Origin | undefined {
  const raw = text ?? '';
  const tag = /\(memory watch:\s*([^)]+)\)\s*$/i.exec(raw)?.[1]?.trim();
  const said = raw.replace(/\s*\(memory watch:[^)]*\)\s*$/i, '').trim();
  const known = tag ? ORIGINS[tag] : undefined;
  if (known)
    return said && (tag === 'fail-pass' || tag === 'cleanup')
      ? {...known, detail: said}
      : known;

  return said ? {label: 'Agent asked', detail: said} : undefined;
}
