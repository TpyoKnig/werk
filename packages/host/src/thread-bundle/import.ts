import {mkdirSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';

import {dropSignedThinking} from '@n8n-werk/core/history';
import type {CoreEvent} from '@n8n-werk/protocol';
import {
  BUNDLE_FORMAT,
  BundleManifest,
  BundleRuntime,
  type ImportedFrom,
  type ThreadImportPreview,
} from '@n8n-werk/protocol/host-api/thread-bundle';

import {ensurePagesIgnored, threadPagesRoot} from '../canvas/preview-files';
import type {SettingsStore} from '../stores/settings-store';
import type {
  ThreadData,
  ThreadMeta,
  WorkspaceStore,
} from '../stores/workspace-store';
import {type JournalEntry, recoverThread} from '../threads/thread-recovery';
import {mapStrings, restorePaths} from './scrub';
import {type BundleFiles, checkEntryName, readZip} from './zip';

/** A bundle read and checked, ready to add to a project. */
export interface ReadBundle {
  manifest: BundleManifest;
  source?: ImportedFrom['source'];
  runtime: BundleRuntime | undefined;
  files: BundleFiles;
}

/** Opens a `.loopthread` file's bytes; throws naming the problem when it isn't one this app can open. */
export function readThreadBundle(
  bytes: Uint8Array,
  source?: 'devhub',
): ReadBundle {
  const files = readZip(bytes);
  const raw = parse(files.get('manifest.json'));
  if (!raw || typeof raw !== 'object')
    throw new Error("This file isn't a thread export: it has no manifest.");
  const version = (raw as {formatVersion?: unknown}).formatVersion;

  if (typeof version === 'number' && version > BUNDLE_FORMAT) {
    const app = (raw as {app?: {version?: string}}).app?.version;
    throw new Error(
      `This thread was exported by a newer version${app ? ` (${app})` : ''}. Update the app to open it.`,
    );
  }

  const manifest = BundleManifest.safeParse(raw);
  if (!manifest.success)
    throw new Error(
      `This thread export is damaged: ${manifest.error.issues[0]?.path.join('.') || 'manifest'} is invalid.`,
    );
  if (!files.has('thread.json'))
    throw new Error('This thread export is damaged: it has no conversation.');
  const runtime = BundleRuntime.safeParse(
    parse(files.get('context/runtime.json')),
  );

  return {
    manifest: manifest.data,
    source: source === 'devhub' ? {kind: 'conveyor'} : manifest.data.source,
    runtime: runtime.success ? runtime.data : undefined,
    files,
  };
}

/** The model an import will run on here: theirs when it's enabled, else the default. */
function importModel(
  settings: SettingsStore,
  runtime: BundleRuntime | undefined,
): {id: string; name: string; theirs: boolean} | null {
  const theirs = runtime && settings.model(runtime.model.id);
  if (theirs) return {id: theirs.id, name: theirs.name, theirs: true};
  const ours = settings.modelFor(null);

  return ours ? {id: ours.id, name: ours.name, theirs: false} : null;
}

export function importPreview(
  settings: SettingsStore,
  bundle: ReadBundle,
  token: string,
): ThreadImportPreview {
  const {manifest, runtime} = bundle;
  const model = importModel(settings, runtime);

  return {
    token,
    source: bundle.source,
    title: manifest.title,
    app: manifest.app,
    exportedAt: manifest.exportedAt,
    ...(manifest.note && {note: manifest.note}),
    turns: manifest.turns,
    repos: manifest.repos,
    theirModel: runtime?.model.name ?? null,
    ourModel: model && {id: model.id, name: model.name},
    runtime: runtime ?? null,
  };
}

export interface ImportDeps {
  store: WorkspaceStore;
  settings: SettingsStore;
  homeDir: string;
}

/**
 * Adds the bundle's thread to `projectId`'s Local checkout as a thread of its own, under a new id so it never replaces
 * one. Placeholders become this project's folders, a turn that was running comes in interrupted, and their turns'
 * usage is kept out of ours (`inheritedTurns`).
 */
export async function importThreadBundle(
  deps: ImportDeps,
  bundle: ReadBundle,
  projectId: string,
): Promise<ThreadMeta> {
  const {store, settings} = deps;
  const {manifest, runtime, files} = bundle;
  if (!store.project(projectId)) throw new Error('Project not found.');
  const folders = store.mounts(projectId, null).map(m => m.path);
  const meta = parse(files.get('meta.json')) as
    | {contextLimit?: number}
    | undefined;

  const model = importModel(settings, runtime);
  if (!model) throw new Error('No models are enabled. Add one in Settings.');
  const hasContext = files.has('context/thread-context.json');

  return store.importThread(projectId, dirs => {
    const restore = (s: string) =>
      restorePaths(s, {
        home: deps.homeDir,
        projects: folders,
        thread: dirs.attachments,
      })
        .replaceAll(`pages/${manifest.threadId}`, `pages/${dirs.id}`)
        // Exports from before pages were built in .n8n-loop/pages.
        .replaceAll(`previews/${manifest.threadId}`, `pages/${dirs.id}`);

    const saved = mapStrings(parse(files.get('thread.json')), restore) as
      | Partial<ThreadData>
      | undefined;

    if (!saved || !Array.isArray(saved.events) || !Array.isArray(saved.history))
      throw new Error(
        'This thread export is damaged: its conversation is unreadable.',
      );

    const journal = readJournal(files.get('journal.jsonl')).map(
      e => mapStrings(e, restore) as JournalEntry,
    );

    const recovered = recoverThread(
      {history: saved.history, events: saved.events},
      journal,
    );

    // Imported threads replay under a new conversation context; strip signed thinking from the source session.
    dropSignedThinking(recovered.history, 0, 'all');

    const events = recovered.events.map((e): CoreEvent => ({
      ...e,
      sessionId: dirs.id,
    }));

    const turns = events.filter(e => e.type === 'turn.started').length;
    const imported: ImportedFrom = {
      threadId: manifest.threadId,
      title: manifest.title,
      app: manifest.app,
      exportedAt: manifest.exportedAt,
      importedAt: Date.now(),
      ...(manifest.note && {note: manifest.note}),
      turns,
      repos: manifest.repos,
      ...(runtime && {runtime}),
      ...(!hasContext && {noContext: true}),
      ...(bundle.source && {source: bundle.source}),
    };

    // Pages go in the project folder, outside the thread's own folders, so they're written last.
    const pages: [string, Uint8Array][] = [];

    for (const [path, bytes] of files) {
      const [top, ...rest] = path.split('/');
      const name = rest.join('/');

      if (!name) {
        if (path === 'manifest.json' || path === 'meta.json')
          write(join(dirs.imported, path), bytes);

        continue;
      }

      checkEntryName(name);
      if (top === 'attachments') write(join(dirs.attachments, name), bytes);
      else if (top === 'turns') write(join(dirs.turns, name), bytes);
      else if (top === 'agents')
        write(join(dirs.agents, name), restoreJson(bytes, restore, dirs.id));
      else if (top === 'context' || top === 'logs' || top === 'origin')
        write(join(dirs.imported, top, name), bytes);
      // `previews` in exports from before show_page.
      else if (top === 'pages' || top === 'previews') pages.push([name, bytes]);
    }

    if (folders[0] && pages.length > 0) {
      ensurePagesIgnored(folders[0]);
      const root = threadPagesRoot(folders[0], dirs.id);
      for (const [name, bytes] of pages) write(join(root, name), bytes);
    }

    return {
      title: manifest.title,
      modelId: model.id,
      // Their cap for the thread only applies on their model.
      ...(model.theirs &&
        meta?.contextLimit && {contextLimit: meta.contextLimit}),
      imported,
      interrupted: journal.length > 0,
      data: {history: recovered.history, events},
    };
  });
}

function write(path: string, bytes: Uint8Array): void {
  mkdirSync(dirname(path), {recursive: true});
  writeFileSync(path, bytes);
}

/** A subagent's record with its paths restored and its events renamed to the new thread. */
function restoreJson(
  bytes: Uint8Array,
  restore: (s: string) => string,
  threadId: string,
): Uint8Array {
  const value = parse(bytes);
  if (value === undefined) return bytes;
  const mapped = mapStrings(value, restore) as {parentId?: string};
  if (mapped && typeof mapped === 'object' && 'parentId' in mapped)
    mapped.parentId = threadId;

  return new TextEncoder().encode(JSON.stringify(mapped));
}

function readJournal(bytes: Uint8Array | undefined): JournalEntry[] {
  if (!bytes) return [];

  return new TextDecoder()
    .decode(bytes)
    .split('\n')
    .flatMap(line => {
      try {
        return line.trim() ? [JSON.parse(line) as JournalEntry] : [];
      } catch {
        return [];
      }
    });
}

function parse(bytes: Uint8Array | undefined): unknown {
  if (!bytes) return undefined;

  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
}
