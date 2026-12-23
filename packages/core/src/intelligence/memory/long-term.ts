import {
  MAX_MEMORY_DETAILS,
  type MemoryDetail,
  type MemoryEntry,
  memorySourceKind,
} from '@n8n-werk/protocol';

/**
 * Long-term memory as the model sees it: entries rendered in the Agent Memory Repo's one-line style. The store holds
 * the records; this is only their view in the prompt.
 */

/** About 500 tokens: what working memory may take of every request. Everything else is a search away. */
export const MEMORY_CONTEXT_CHARS = 2000;

/**
 * How many entries of a topic the context lists; the rest are a topic away, so memory stays a short index as it grows.
 */
const TOPIC_PREVIEW = 2;

/** How many entries a section without topics lists; the rest are a search away. */
const FLAT_PREVIEW = 10;

export interface MemorySection {
  /** Heading for the entries, e.g. "Yours" or "github.com/acme/api". */
  title: string;
  entries: readonly MemoryEntry[];
  /** One list without topic headings, as a named project's memory is kept. */
  flat?: boolean;
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

const fileNote = (e: MemoryEntry) =>
  e.artifact ? ` (file: ${e.artifact.name})` : '';

/** The store records the writer. A citation is only the source the writer gave. */
export function memoryAttribution(e: MemoryEntry): string {
  const actor = e.writer?.actor;
  let writer = '';
  if (actor === 'user') writer = 'user';
  if (actor?.startsWith('thread:')) writer = 'agent';
  if (actor?.startsWith('dream:')) writer = 'dream';
  const source = e.writer?.cited ?? memorySourceKind(e.evidence?.from);

  return [
    writer,
    source !== 'other' && `cites ${source}`,
    e.confidence === 'inferred' && 'inferred',
  ]
    .filter(Boolean)
    .join(', ');
}

/** An entry's saved file in full, fenced, for when the entry is read rather than listed. */
function memoryArtifact(e: MemoryEntry): string {
  if (!e.artifact) return '';
  const fence = e.artifact.body.includes('```') ? '~~~~' : '```';
  const lang = e.artifact.name.split('.').pop() ?? '';

  return `${fence}${lang} ${e.artifact.name}\n${e.artifact.body.replace(/\n$/, '')}\n${fence}`;
}

/**
 * One entry as a line: its summary, its exact details, then where it came from. With `full`, a saved file follows in
 * full; else only its name.
 */
export function memoryLine(e: MemoryEntry, full = false): string {
  const meta = [
    `id: ${e.id}`,
    `source: ${e.source}`,
    `added: ${day(e.createdAt)}`,
    memoryAttribution(e),
  ]
    .filter(Boolean)
    .join('; ');

  const details = e.details?.length
    ? ` {${e.details.map(d => `${d.key}: ${d.value.replace(/\s+/g, ' ')}`).join('; ')}}`
    : '';

  const line = `- ${e.text.replace(/\s+/g, ' ')}${details}${fileNote(e)} [${meta}]`;

  return full && e.artifact ? `${line}\n${memoryArtifact(e)}` : line;
}

/** Keep the writer and id together in the short index. */
function memoryIndexLine(e: MemoryEntry): string {
  return `- ${e.text.replace(/\s+/g, ' ')}${fileNote(e)} [${memoryAttribution(e) || 'id:'} ${e.id}]`;
}

const isGoal = (e: MemoryEntry, now: number) =>
  e.kind === 'goal' && (!e.expires || e.expires > now);

/**
 * Memory as every session starts with it, shortest first: current goals, then the core entries (pinned, or picked by
 * dreaming) in full, then an index of the rest grouped by topic: the first `TOPIC_PREVIEW` of each topic, one short
 * line each, and how many more the topic holds, opened with the memory tool. Whatever doesn't fit in `maxChars` is
 * left for the memory tool's search, and the text says so. Entries come in the store's order. A `flat` section has
 * no topics: its entries follow the core ones as one list, up to `FLAT_PREVIEW`.
 */
export function renderMemory(
  sections: readonly MemorySection[],
  maxChars = MEMORY_CONTEXT_CHARS,
  now = Date.now(),
): string {
  let used = 0;
  let left = 0;
  const out: string[] = [];

  const fits = (line: string) => {
    if (used + line.length > maxChars) {
      left++;

      return false;
    }

    used += line.length + 1;

    return true;
  };

  const goals = sections.flatMap(s => s.entries.filter(e => isGoal(e, now)));
  const goalLines = goals.map(memoryIndexLine).filter(fits);
  if (goalLines.length) out.push('## Current goals', ...goalLines);

  for (const s of sections) {
    const rest = s.entries.filter(e => e.kind !== 'goal');
    if (!rest.length) continue;
    const core = rest
      .filter(e => e.pinned || e.core)
      .map(e => memoryLine(e))
      .filter(fits);

    const topics = new Map<string, MemoryEntry[]>();
    const others = rest.filter(e => !e.pinned && !e.core);

    if (s.flat) {
      core.push(
        ...others.slice(0, FLAT_PREVIEW).map(memoryIndexLine).filter(fits),
      );

      left += Math.max(0, others.length - FLAT_PREVIEW);
    } else
      for (const e of others)
        topics.set(e.topic, [...(topics.get(e.topic) ?? []), e]);

    const byTopic: [string, string[]][] = [];

    for (const [topic, entries] of topics) {
      const lines = entries
        .slice(0, TOPIC_PREVIEW)
        .map(memoryIndexLine)
        .filter(fits);

      const more = entries.length - TOPIC_PREVIEW;

      if (more > 0) {
        const note = `- (${more} more: open topic ${topic})`;
        if (fits(note)) lines.push(note);
        else left += more;
      }

      if (lines.length) byTopic.push([topic, lines]);
    }

    if (!core.length && !byTopic.length) continue;
    out.push(`## ${s.title}`, ...core);
    for (const [topic, lines] of byTopic) out.push(`### ${topic}`, ...lines);
  }

  if (left)
    out.push(
      `(${left} more ${left === 1 ? 'entry' : 'entries'}: search them with the memory tool.)`,
    );

  return out.join('\n');
}

/** A fact the Observer thinks is worth keeping beyond its thread. */
export interface DurableCandidate {
  /** `user` for the user's own preferences and habits, anywhere; `project` for facts about this codebase. */
  scope: 'user' | 'project';
  text: string;
  /**
   * The user said it in their own messages. A fact about the user without it is a hint (how they corrected the agent,
   * what they chose): the memory watch keeps it as evidence, and it only becomes memory when other conversations
   * show it too.
   */
  userSaid?: boolean;
  /** Where the agent read it, so it can be checked again: `file:<path>`, `command:<cmd>`, `mcp:…` or `web:…`. */
  from?: string;
  /** The exact values behind the summary (paths, commands, ids, versions). */
  details?: MemoryDetail[];
}

/** A place a source may say it read a fact from; `user` is said with `[said]` instead. */
export function durableFrom(raw: string | undefined): string | undefined {
  const from = raw?.trim().slice(0, 300);
  if (!from) return undefined;
  const kind = memorySourceKind(from);

  return kind === 'file' ||
    kind === 'command' ||
    kind === 'mcp' ||
    kind === 'web'
    ? from
    : undefined;
}

/** Key/value details, deduplicated by key and trimmed to what memory accepts; pairs missing either half are left out. */
export function durableDetails(
  pairs: readonly {key: string; value: string}[],
): MemoryDetail[] {
  const byKey = new Map<string, MemoryDetail>();

  for (const p of pairs) {
    const key = p.key.trim().slice(0, 40);
    const value = p.value.trim().slice(0, 200);
    if (key && value) byKey.set(key, {key, value});
  }

  return [...byKey.values()].slice(0, MAX_MEMORY_DETAILS);
}

const DETAILS_TAIL = /\s*\{([^{}]*)\}\s*$/;
const FROM_TAIL = /\s*\(from:\s*([^()]+)\)\s*$/i;

/**
 * The Observer's `<durable>` lines: `- [user|project] [said] text (from: file:path) {key: value; key: value}`. The
 * scope tag defaults to project; `[said]` marks the user's own words; the source and details are optional, in either
 * order, at the end.
 */
export function parseDurable(section: string | undefined): DurableCandidate[] {
  if (!section) return [];

  return section.split('\n').flatMap(raw => {
    let line = raw.replace(/^\s*[-*]\s*/, '').trim();
    if (!line || /^\(?none\)?\.?$/i.test(line)) return [];
    const tagged = /^\[(user|project)\]\s*/i.exec(line);
    if (tagged) line = line.slice(tagged[0].length);
    const said = /^\[said\]\s*/i.exec(line);
    if (said) line = line.slice(said[0].length);

    let from: string | undefined;
    let details: MemoryDetail[] = [];

    for (let i = 0; i < 2; i++) {
      const d = DETAILS_TAIL.exec(line);

      if (d) {
        details = durableDetails(
          d[1]!.split(';').map(pair => {
            const at = pair.indexOf(':');

            return at < 0
              ? {key: '', value: ''}
              : {key: pair.slice(0, at), value: pair.slice(at + 1)};
          }),
        );

        line = line.slice(0, d.index);
        continue;
      }

      const f = FROM_TAIL.exec(line);

      if (f) {
        from = durableFrom(f[1]);
        line = line.slice(0, f.index);
      }
    }

    const text = line.trim().slice(0, 500);
    if (!text) return [];

    return [
      {
        scope: (tagged?.[1]?.toLowerCase() ?? 'project') as 'user' | 'project',
        text,
        ...(said && {userSaid: true}),
        ...(from && {from}),
        ...(details.length && {details}),
      },
    ];
  });
}
