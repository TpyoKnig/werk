import {relativeTime} from '@/lib/relative-time';

import {isHiddenThread} from '../../lib/hidden-thread';
import {loopTarget, type Mention, pathMention, shortDir} from './mention';
import type {MentionDirectory} from './mention-directory';

/** One row of the picker: the mention it inserts, and quiet text on the right (a file's folder, a thread's age). */
interface MentionRow {
  mention: Mention;
  meta?: string;
}

export interface MentionSection {
  label: string;
  rows: MentionRow[];
}

/** Where the message is being written, which decides what the picker offers and in what order. */
export interface MentionScope {
  /** A project's thread, or a bot's conversation. */
  chat: 'project' | 'bot';
  /** The project the message's thread works in. */
  projectId: string | null;
  /** The thread being written in, left out of the threads offered. */
  threadId: string | null;
}

/** How many of each kind show before anything's typed, so every kind fits without scrolling. */
const IDLE_PER_SECTION = 2;
const PER_SECTION = 5;

/** Names starting with the query first, then names containing it, then a match in the meta. */
function rank(rows: MentionRow[], query: string): MentionRow[] {
  const q = query.trim().toLowerCase();
  if (!q) return rows.slice(0, IDLE_PER_SECTION);

  const score = (r: MentionRow) => {
    const l = r.mention.label.toLowerCase();
    if (l.startsWith(q)) return 0;
    if (l.includes(q)) return 1;
    if (r.meta?.toLowerCase().includes(q)) return 2;

    return -1;
  };

  return rows
    .map(r => [r, score(r)] as const)
    .filter(([, n]) => n >= 0)
    .sort((a, b) => a[1] - b[1])
    .slice(0, PER_SECTION)
    .map(([r]) => r);
}

/**
 * The project's files matching the query, as the host's search found them (best first), with the folders on their way
 * whose own name matches too.
 */
function fileRows(paths: readonly string[], query: string): MentionRow[] {
  const q = query.trim().toLowerCase();
  const folders = new Map<string, MentionRow>();
  const files: MentionRow[] = [];

  for (const path of paths) {
    const parts = path.split('/');

    for (let i = parts.length - 1; i > 0; i--) {
      const dir = parts.slice(0, i).join('/');
      if (folders.has(dir) || !parts[i - 1]!.toLowerCase().includes(q))
        continue;
      folders.set(dir, {
        mention: pathMention(dir, true),
        meta: shortDir(parts.slice(0, i - 1).join('/')),
      });
    }

    files.push({
      mention: pathMention(path),
      meta: shortDir(parts.slice(0, -1).join('/')),
    });
  }

  // Folders whose name starts with the query before the files deep inside them.
  const exact = [...folders.values()].filter(f =>
    f.mention.label.toLowerCase().startsWith(q),
  );

  return [...exact.slice(0, 2), ...files].slice(0, PER_SECTION + 1);
}

/** The picker's sections for what's typed after the `@`. `files` are the host's matches for it, in a project chat. */
export function mentionSections(
  dir: MentionDirectory,
  scope: MentionScope,
  query: string,
  files: readonly string[],
): MentionSection[] {
  const botPlaces = new Set(dir.bots.map(b => b.projectId));
  const projectName = new Map(dir.projects.map(p => [p.id, p.name]));

  const threads = dir.threads
    .filter(
      t =>
        !t.archivedAt &&
        !isHiddenThread(t) &&
        !t.privateTo &&
        t.id !== scope.threadId &&
        !botPlaces.has(t.projectId) &&
        (scope.chat === 'bot' || t.projectId === scope.projectId),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((t): MentionRow => ({
      mention: {
        kind: 'thread',
        target: loopTarget('thread', t.id),
        label: t.title || 'Untitled',
      },
      meta:
        scope.chat === 'bot'
          ? `${projectName.get(t.projectId) ?? ''} · ${relativeTime(t.updatedAt)}`
          : relativeTime(t.updatedAt),
    }));

  // A bot's own place isn't a project; and in a project's thread, that project is already the agent's.
  const projects = dir.projects
    .filter(p => !botPlaces.has(p.id) && p.id !== scope.projectId)
    .map((p): MentionRow => ({
      mention: {
        kind: 'project',
        target: loopTarget('project', p.id),
        label: p.name,
      },
      meta:
        p.sources[0]?.kind === 'folder'
          ? tildePath(p.sources[0].path)
          : undefined,
    }));

  const bots = dir.bots
    .filter(b => b.projectId !== scope.projectId)
    .map((b): MentionRow => ({
      mention: {kind: 'bot', target: loopTarget('bot', b.id), label: b.name},
      meta: b.job.split('\n')[0],
    }));

  const apps = dir.apps.map((a): MentionRow => ({
    mention: {kind: 'app', target: loopTarget('app', a.name), label: a.name},
  }));

  const sections: MentionSection[] =
    scope.chat === 'project'
      ? [
          {label: 'Files', rows: query.trim() ? fileRows(files, query) : []},
          {label: 'Threads', rows: rank(threads, query)},
          {label: 'Workspaces', rows: rank(projects, query)},
          {label: 'Bots', rows: rank(bots, query)},
          {label: 'Apps', rows: rank(apps, query)},
        ]
      : [
          {label: 'Bots', rows: rank(bots, query)},
          {label: 'Apps', rows: rank(apps, query)},
          {label: 'Workspaces', rows: rank(projects, query)},
          {label: 'Threads', rows: rank(threads, query)},
        ];

  return sections.filter(s => s.rows.length);
}

/** A home folder path as `~/…`, the way it's usually read. */
function tildePath(path: string): string {
  return path.replace(/^\/(?:Users|home)\/[^/]+/, '~');
}
