import {z} from 'zod';

/**
 * Long-term memory: stable facts every future thread sees, kept as records in a `MemoryStore` the host owns. Unlike
 * observational memory (`memory.ts`), which belongs to one thread, these outlive threads. The store is the source of
 * truth; Markdown is only how entries are shown to the model and exported.
 */

export const MAX_MEMORY_TEXT = 500;
export const MAX_MEMORY_TOPIC = 60;
/** What the summary should stay under; older entries may be longer, up to `MAX_MEMORY_TEXT`. */
export const MEMORY_SUMMARY_CHARS = 140;
export const MAX_MEMORY_DETAILS = 12;
export const MAX_MEMORY_CUES = 8;

/** One exact detail behind an entry's summary: an id, a version, a date, a name. */
export const MemoryDetail = z.object({
  key: z.string().trim().min(1).max(40),
  value: z.string().trim().min(1).max(200),
});
export type MemoryDetail = z.infer<typeof MemoryDetail>;

export const MAX_ARTIFACT_CHARS = 8000;

/**
 * A file kept with an entry, like a saved SQL query or a script: something reusable that would take work to rebuild.
 * The entry's summary says what it's for; the body is only read when the entry is searched or its topic opened.
 */
export const MemoryArtifact = z.object({
  /** A file name with its extension, e.g. "keep_rate.sql". */
  name: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[\w.-]+$/, 'A file name: letters, digits, ., _ and -.'),
  body: z.string().min(1).max(MAX_ARTIFACT_CHARS),
});
export type MemoryArtifact = z.infer<typeof MemoryArtifact>;

/** An entry's details as plain text, for search and the secret scan. */
export const memoryDetailsText = (
  details: readonly MemoryDetail[] | undefined,
) => (details ?? []).map(d => `${d.key}: ${d.value}`).join('\n');

/** A system's name as a scope: lowercase words joined by -, e.g. "hex", "n8n-cloud", "linear". */
export const SYSTEM_NAME = /^[a-z0-9][a-z0-9-]*$/;

/**
 * Whose memory: the user's own, for every project; a repository's, keyed on its canonical remote so clones,
 * worktrees and machines share it; a project's, for folders without a remote; or an outside system's (a data
 * tool, a service, a product the user works with), shared by every project that touches it.
 *
 * `project` is what the UI calls a workspace. `group` is one named project inside it (a `WorkspaceGroup`), read
 * only by the threads that belong to it; there is none for the reserved group `default` ("No project").
 */
export const MemoryScope = z.discriminatedUnion('kind', [
  z.object({kind: z.literal('user')}),
  z.object({kind: z.literal('repo'), remote: z.string().min(1).max(500)}),
  z.object({kind: z.literal('project'), projectId: z.string().min(1).max(100)}),
  z.object({
    kind: z.literal('group'),
    projectId: z.string().min(1).max(100),
    groupId: z.string().min(1).max(200),
  }),
  z.object({
    kind: z.literal('system'),
    name: z.string().min(1).max(60).regex(SYSTEM_NAME),
  }),
  z.object({
    kind: z.literal('team'),
    teamId: z.string().min(1).max(80).regex(SYSTEM_NAME),
  }),
  z.object({
    kind: z.literal('org'),
    orgId: z.string().min(1).max(80).regex(SYSTEM_NAME),
  }),
]);
export type MemoryScope = z.infer<typeof MemoryScope>;

/** One string per scope, for indexing and comparing. */
export function memoryScopeKey(scope: MemoryScope): string {
  if (scope.kind === 'user') return 'user';
  if (scope.kind === 'repo') return `repo:${scope.remote}`;
  if (scope.kind === 'system') return `system:${scope.name}`;
  if (scope.kind === 'team') return `team:${scope.teamId}`;
  if (scope.kind === 'org') return `org:${scope.orgId}`;
  if (scope.kind === 'group')
    return `group:${scope.projectId}:${scope.groupId}`;

  return `project:${scope.projectId}`;
}

/** A system name from free text ("Hex", "n8n Cloud"), or undefined when nothing usable is left. */
export function systemName(raw: string | undefined): string | undefined {
  const name = raw
    ?.toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);

  return name && SYSTEM_NAME.test(name) ? name : undefined;
}

/** A memory topic from free text ("Git workflow" → "git-workflow"); topics follow the same shape as system names. */
export function topicName(raw: string | undefined): string | undefined {
  return systemName(raw);
}

/**
 * The topic of the one entry in the user's own memory that sums up how they work, written by dreaming from their
 * other entries and shown first in every session.
 */
export const PROFILE_TOPIC = 'profile';

/**
 * The one topic every entry of a named project's memory has. That memory is a flat list, so the store sets this
 * whatever a writer sends; entries saved before it keep the topic they had.
 */
export const PROJECT_MEMORY_TOPIC = 'project';

/** Who said it: the user, the agent concluding it, or text from a tool result (which could be anyone's). */
export const MemoryOrigin = z.enum(['user', 'agent', 'tool']);
export type MemoryOrigin = z.infer<typeof MemoryOrigin>;

/** `observed`: seen or stated directly. `inferred`: concluded from other things. */
export const MemoryConfidence = z.enum(['observed', 'inferred']);
export type MemoryConfidence = z.infer<typeof MemoryConfidence>;

export const MemoryStatus = z.enum(['active', 'stale']);
export type MemoryStatus = z.infer<typeof MemoryStatus>;

/** `fact`: something true until it isn't. `goal`: a current goal or plan, short-lived, shown at the top while it lasts. */
export const MemoryKindField = z.enum(['fact', 'goal']);
export type MemoryKindField = z.infer<typeof MemoryKindField>;

/** How an entry is known, so a later reader (or dreaming) can tell a checked fact from a guess. */
export const MemoryEvidenceKind = z.enum([
  'user-said',
  'command-passed',
  'file-read',
  'transcript',
  'other',
]);
export type MemoryEvidenceKind = z.infer<typeof MemoryEvidenceKind>;

export const MemoryEvidence = z.object({
  kind: MemoryEvidenceKind,
  /** What showed it, in a few words, e.g. "pnpm test passed after adding --run". */
  note: z.string().trim().max(200).optional(),
  /** The turn of the source thread it came from, 1-based, to find it in the transcript. */
  turn: z.number().int().positive().optional(),
  /**
   * Where it was read, so it can be read again: `file:<path>`, `command:<cmd>`, `mcp:<server>[/<tool>]`,
   * `web:<url>` or `user`.
   */
  from: z.string().trim().max(300).optional(),
});
export type MemoryEvidence = z.infer<typeof MemoryEvidence>;

export type MemorySourceKind =
  | 'user'
  | 'file'
  | 'command'
  | 'mcp'
  | 'web'
  | 'other';

/** What kind of place `evidence.from` names. */
export function memorySourceKind(from: string | undefined): MemorySourceKind {
  const k = from?.split(':')[0];

  return k === 'user' ||
    k === 'file' ||
    k === 'command' ||
    k === 'mcp' ||
    k === 'web'
    ? k
    : 'other';
}

/**
 * Text from an MCP server or a web page is anyone's: it gets `origin: 'tool'`, is checked again sooner, and never
 * reaches the user's own memory without them.
 */
export const isOutsideSource = (from: string | undefined) => {
  const k = memorySourceKind(from);

  return k === 'mcp' || k === 'web';
};

/** Moments of the agent's work an entry can be tied to; see `MemoryFields.when`. */
export const MEMORY_MOMENTS = ['ui-edit', 'commit', 'release', 'pr'] as const;
export const MemoryMoment = z.enum(MEMORY_MOMENTS);
export type MemoryMoment = z.infer<typeof MemoryMoment>;

/** How long a goal lasts unless it says otherwise. */
export const GOAL_DAYS = 7;

/** What an entry says, as written or edited. */
export const MemoryFields = z.object({
  /** A plain-language summary a person reads at a glance. */
  text: z.string().trim().min(1).max(MAX_MEMORY_TEXT),
  /** The exact details behind it, as key/value pairs; absent on older entries. */
  details: z.array(MemoryDetail).max(MAX_MEMORY_DETAILS).optional(),
  /** A saved file it comes with, e.g. a query or script. */
  artifact: MemoryArtifact.optional(),
  /** Groups entries, e.g. "testing"; "general" when absent. */
  topic: z
    .string()
    .trim()
    .min(1)
    .max(MAX_MEMORY_TOPIC)
    .regex(/^[a-z0-9][a-z0-9-]*$/, 'Topics are lowercase words joined by -.')
    .optional(),
  confidence: MemoryConfidence,
  pinned: z.boolean().optional(),
  /** When it stops being shown, in ms since the epoch. */
  expires: z.number().int().positive().optional(),
  /** Ids of related entries. */
  links: z.array(z.string().max(100)).max(20).optional(),
  /** `fact` when absent. */
  kind: MemoryKindField.optional(),
  /** How it's known. */
  evidence: MemoryEvidence.optional(),
  /** When dreaming last checked it against its source thread, in ms since the epoch. */
  checkedAt: z.number().int().positive().optional(),
  /** Promoted to the top of the memory every session starts with; dreaming keeps that set small. */
  core: z.boolean().optional(),
  /**
   * When it applies: a few words a request or command would contain when this entry matters ("commit", "ui",
   * "plan"), so it can be brought up in the turns that need it even when its own wording doesn't match.
   */
  cues: z
    .array(z.string().trim().toLowerCase().min(2).max(40))
    .max(MAX_MEMORY_CUES)
    .optional(),
  /**
   * Moments it applies at, whatever the words: brought up when the agent edits UI files, commits, releases or opens a
   * pull request, e.g. "after a UI change, show a preview".
   */
  when: z.array(MemoryMoment).max(MEMORY_MOMENTS.length).optional(),
  /** Visibility / ACL tag for multi-tenant org memory: `'private'`, `'org'`, or `'team:<id>'`. */
  visibility: z.string().trim().min(1).max(100).optional(),
  /** Lightweight provenance: author user/actor id, canonical source URL, original event time, and superseding id. */
  authorId: z.string().trim().min(1).max(120).optional(),
  sourceUrl: z.string().trim().min(1).max(500).optional(),
  occurredAt: z.number().int().positive().optional(),
  supersededBy: z.string().trim().min(1).max(100).optional(),
});
export type MemoryFields = z.infer<typeof MemoryFields>;

export interface MemoryEntry extends MemoryFields {
  id: string;
  scope: MemoryScope;
  topic: string;
  /** Where it came from: `thread:<id>`, `dream:<id>` or `user`. */
  source: string;
  origin: MemoryOrigin;
  /** Who saved the current content or citation and when. The source is what the writer cited. */
  writer?: {actor: MemoryActor; at: number; cited: MemorySourceKind};
  status: MemoryStatus;
  createdAt: number;
  updatedAt: number;
  /** Starts at 1 and goes up with every change; history keeps each one. */
  version: number;
}

/** Keep the writer and citation when only the pin, topic or source check changes. */
export function memoryWriter(
  fields: Partial<MemoryFields>,
  actor: MemoryActor,
  at: number,
  before?: MemoryEntry,
): MemoryEntry['writer'] {
  const content = ['text', 'details', 'artifact'] as const;
  if (
    before &&
    (!fields.evidence || fields.evidence.from === before.evidence?.from) &&
    content.every(
      key =>
        fields[key] === undefined ||
        JSON.stringify(fields[key]) === JSON.stringify(before[key]),
    )
  )
    return before.writer;

  return {actor, at, cited: memorySourceKind(fields.evidence?.from)};
}

/** Who made a change: the user, or what acted for them. */
export type MemoryActor = 'user' | `thread:${string}` | `dream:${string}`;

/**
 * An entry as a thread shows it where it was brought up for the agent (recalled): enough to read it and to say it
 * didn't belong, without asking the store.
 */
export const RecalledEntry = z.object({
  id: z.string().max(100),
  text: z.string().max(MAX_MEMORY_TEXT),
  /** Whose memory it is from: the user's own, the project's, or an outside system's by name. */
  where: z.string().max(80),
  inferred: z.boolean().optional(),
});
export type RecalledEntry = z.infer<typeof RecalledEntry>;

/**
 * Something a thread taught long-term memory: an entry it added or changed, by the agent's memory tool or noticed in
 * the background. What the user sees as "Learned" in the thread, and can undo there.
 */
export interface MemoryLearned {
  entryId: string;
  /** The version of the entry this change made; what an undo takes back. */
  version: number;
  kind: 'added' | 'updated';
  text: string;
  scope: MemoryScope;
  at: number;
  /** Noticed in the background, after the turn it came from, rather than saved by the agent during one. */
  background: boolean;
  inferred: boolean;
  /** Still the entry's latest state, so undoing it takes back exactly this and nothing made since. */
  current: boolean;
  /** The named project's name, when the entry is in the memory of one that still exists. */
  projectName?: string;
}

/** One change to an entry. `after` is null when it was removed; `before` is null when it was added. */
export interface MemoryRevision {
  entryId: string;
  version: number;
  before: MemoryEntry | null;
  after: MemoryEntry | null;
  actor: MemoryActor;
  reason?: string;
  at: number;
}

export const MemoryChange = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('add'),
    fields: MemoryFields.extend({
      confidence: MemoryConfidence.default('observed'),
    }),
  }),
  z.object({
    kind: z.literal('update'),
    entryId: z.string().max(100),
    fields: MemoryFields.partial(),
    status: MemoryStatus.optional(),
  }),
  z.object({kind: z.literal('remove'), entryId: z.string().max(100)}),
]);
export type MemoryChange = z.infer<typeof MemoryChange>;

/**
 * A change waiting for the user's approval. Most changes are made directly and can be undone; only the user's own
 * memory, and what the user asked to see first, waits here.
 */
export const MemoryProposalInput = z.object({
  scope: MemoryScope,
  change: MemoryChange,
  source: z.string().min(1).max(200),
  origin: MemoryOrigin,
  /** Why it's worth remembering, shown on the card. */
  reason: z.string().max(1000).optional(),
});
export type MemoryProposalInput = z.infer<typeof MemoryProposalInput>;

export interface MemoryProposal extends MemoryProposalInput {
  id: string;
  createdAt: number;
  /** `expired`: nobody answered in time, so it was dropped. */
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  decidedAt?: number;
  /**
   * Set when it was rejected for the user rather than by them, e.g. because the thread that proposed it left the
   * project: says why. Such a rejection doesn't count as the user dismissing the text.
   */
  rejectedBecause?: string;
}

/** A proposal as a card in its thread shows it: its state now, and what the card can't work out itself. */
export interface MemoryProposalView {
  proposal: MemoryProposal;
  /** The named project's name, when the proposal is for one that still exists. */
  projectName?: string;
  /** Why it can't be approved any more (the thread left the project, the project is gone); absent when it can. */
  stale?: string;
  /** The entry an update or removal is about, as it reads now. */
  current?: string;
}

/** The link from a memory tool call to the proposal it made, carried on `tool.finished`. */
export const MemoryProposalRef = z.object({id: z.string().max(100)});
export type MemoryProposalRef = z.infer<typeof MemoryProposalRef>;

/** Memory text as compared between proposals: case, spacing and closing punctuation don't count. */
export function normalizeMemoryText(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?;:,\s]+$/, '');
}

/**
 * The proposal among `proposals` that asks for the same thing as `change`: the same text for a new entry, the same
 * entry and text for an update, the same entry for a removal. An exact match after `normalizeMemoryText`; a
 * reworded proposal is not found.
 */
export function sameMemoryProposal(
  proposals: readonly MemoryProposal[],
  change: MemoryChange,
): MemoryProposal | undefined {
  const text = (c: MemoryChange) =>
    c.kind === 'remove' ? '' : normalizeMemoryText(c.fields.text ?? '');

  return proposals.find(p => {
    const c = p.change;
    if (c.kind !== change.kind) return false;
    if (c.kind === 'add') return text(c) === text(change);
    if (!('entryId' in change) || c.entryId !== change.entryId) return false;

    return c.kind === 'remove' || (text(c) !== '' && text(c) === text(change));
  });
}

export const MemoryQuery = z.object({
  scopes: z.array(MemoryScope).min(1).max(10),
  /** Words to look for; every entry of the scopes when absent. */
  text: z.string().max(500).optional(),
  /** Includes stale and expired entries. */
  all: z.boolean().optional(),
  /** Optional caller ACL tags (e.g. `['org', 'team:coreex-staff']`). When given, only entries whose visibility is in this set are returned. */
  visibilities: z.array(z.string().min(1).max(100)).max(50).optional(),
  limit: z.number().int().min(1).max(500).optional(),
});
export type MemoryQuery = z.infer<typeof MemoryQuery>;

/** Thrown when a write would save something that looks like a secret. */
export class MemorySecretError extends Error {
  constructor(readonly kinds: string[]) {
    super(
      `Not saved: it looks like it contains a secret (${kinds.join(', ')}).`,
    );

    this.name = 'MemorySecretError';
  }
}

/**
 * Where long-term memory lives. Every backend (JSON files on desktop, a database on a cloud host) behaves the same;
 * calls are async so a remote one fits. Writes refuse text that looks like a secret.
 */
export interface MemoryStore {
  /** Entries matching the query, pinned first, then the most recently changed. */
  find(query: MemoryQuery): Promise<MemoryEntry[]>;
  get(entryId: string): Promise<MemoryEntry | undefined>;
  propose(input: MemoryProposalInput): Promise<MemoryProposal>;
  /**
   * Pending proposals, oldest first; for some scopes only when given. With `status`, the proposals in that state the
   * store still holds instead (it keeps only the most recent decided ones).
   */
  proposals(
    scopes?: MemoryScope[],
    status?: MemoryProposal['status'],
  ): Promise<MemoryProposal[]>;
  /** One proposal in whatever state it is in; undefined once the store dropped it. */
  proposal(proposalId: string): Promise<MemoryProposal | undefined>;
  /** Applies a pending proposal; returns the entry it added or changed, or null when it removed one. */
  approve(
    proposalId: string,
    actor: MemoryActor,
    revised?: MemoryChange,
  ): Promise<MemoryEntry | null>;
  /** `because`: why, when it is rejected for the user rather than by them (see `rejectedBecause`). */
  reject(proposalId: string, because?: string): Promise<void>;
  /**
   * A change made directly, e.g. by the user in the Memory view. `source` defaults to the actor, `origin` to
   * `user`.
   */
  apply(
    scope: MemoryScope,
    change: MemoryChange,
    actor: MemoryActor,
    reason?: string,
    source?: string,
    origin?: MemoryOrigin,
  ): Promise<MemoryEntry | null>;
  /** Every scope that has active entries, with how many. */
  scopes(): Promise<{scope: MemoryScope; count: number}[]>;
  /** Notes that entries were read (searched or shown in full), so what gets used is checked and kept up front. */
  noteReads(entryIds: readonly string[]): Promise<void>;
  /** How often each entry was read, and when last. */
  reads(): Promise<Record<string, {count: number; lastAt: number}>>;
  /** Calls `listener` after every change to entries or proposals; returns a function that stops it. */
  watch(listener: () => void): () => void;
  /** Every change to an entry, oldest first. */
  history(entryId: string): Promise<MemoryRevision[]>;
  /** Puts an entry back as it was at `version`, as a new change; brings back a removed one. */
  revert(
    entryId: string,
    version: number,
    actor: MemoryActor,
  ): Promise<MemoryEntry | null>;
  /** Recent changes to any entry, newest first, for a "what changed" feed with undo. */
  changes(query?: MemoryChangesQuery): Promise<MemoryRevision[]>;
  /** Undoes one change: removes what it added, or puts back what it changed or removed. */
  undo(
    entryId: string,
    version: number,
    actor: MemoryActor,
  ): Promise<MemoryEntry | null>;
}

export const MemoryChangesQuery = z.object({
  /** Only changes at or after this time, in ms since the epoch. */
  since: z.number().int().nonnegative().optional(),
  /** Only these scopes; every scope when absent. */
  scopes: z.array(MemoryScope).max(50).optional(),
  /** Only changes this actor made, e.g. `thread:<id>` for what a thread taught memory. */
  actor: z.string().max(200).optional(),
  limit: z.number().int().min(1).max(500).optional(),
});
export type MemoryChangesQuery = z.infer<typeof MemoryChangesQuery>;

/** A pending proposal older than this is dropped, so a queue nobody reads never blocks anything. */
export const PROPOSAL_TTL_MS = 7 * 24 * 60 * 60_000;
