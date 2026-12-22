import {scanSkills, type SkillRoot} from '@n8n-werk/core';
import {
  type MemoryEntry,
  type MemoryScope,
  type MemoryStore,
  memoryScopeKey,
} from '@n8n-werk/protocol';
import type {TelemetryClient} from '@n8n-werk/telemetry';

import type {AppContext} from '../app-context';
import type {Storage} from '../data/storage';
import type {HostEnv} from '../env';
import type {HostEvents} from '../events';
import {MemoryWatch} from '../memory-watch';
import {MemoryCallLog} from '../memory-watch/call-log';
import {eventsTranscript} from '../memory-watch/transcript';
import {Dreamer} from '../memory/dreaming';
import {
  flushGroupMemoryCleanup,
  memoryOn,
  projectMemoryScopes,
} from '../memory/long-term-memory';
import {importLegacyMemory} from '../memory/memory-import';
import {
  goneFromCode,
  memorySourceThread,
  readMemorySource,
} from '../memory/memory-source';
import {buildMemorySnapshot} from '../memory/memory-stats';
import {moveRepoMemoryToProjects} from '../memory/repo-memory-migration';
import {SkillWatch} from '../memory/skill-watch';
import {JsonMemoryStore} from '../stores/memory-store';
import type {SettingsStore} from '../stores/settings-store';
import {SkillStores} from '../stores/skill-store';
import type {WorkspaceStore} from '../stores/workspace-store';

/** What memory's parts ask of the host, all asked later than they're made. */
export interface MemoryDeps {
  env: HostEnv;
  storage: Storage;
  settings: SettingsStore;
  store: WorkspaceStore;
  events: HostEvents;
  /** The model memory runs on for a thread; throws when the project can't run. */
  memoryModel(
    projectId: string,
    threadId: string | null,
  ): ReturnType<AppContext['runtime']>['memoryModel'];
  /** The project's folders, where its skills folders live. */
  skillDirs(projectId: string): readonly string[];
  /** Extra global skill roots from configured skill sources. */
  extraSkillRoots?(): Promise<readonly SkillRoot[]>;
  /** The project's learned skills; none while its memory is off. */
  learnedFor(projectId: string): ReturnType<AppContext['learnedFor']>;
  /** Optional telemetry client for metadata-only memory metrics. */
  telemetry?: TelemetryClient;
}

/** Long-term memory store implemented by either `PgMemoryStore` (Postgres) or `JsonMemoryStore` (files/memory). */
export type HostMemoryStore = MemoryStore & {
  adopt(
    entries: readonly MemoryEntry[],
    reason: string,
  ): Promise<MemoryEntry[]>;
  rescope(from: MemoryScope, to: MemoryScope, reason: string): Promise<number>;
  /**
   * Removes a named project's entries and pending proposals for good, with their history, when the named project is
   * deleted. Only takes a `group` scope. Returns how many entries it removed.
   */
  deleteGroupMemory(scope: MemoryScope): Promise<number>;
  ensureMigrated?(): Promise<void>;
};

/** Long-term memory and what keeps it: the store, on-demand tidy-up, and learned skills. */
export interface MemoryParts {
  memory: HostMemoryStore;
  memoryCalls: MemoryCallLog;
  learnedSkills: SkillStores;
  skillWatch: SkillWatch;
  dreamer: Dreamer;
  memoryWatch: MemoryWatch;
}

/** Makes memory's parts and starts them: legacy memory migration, Postgres FTS backfill, and learned skills. */
export async function composeMemory(deps: MemoryDeps): Promise<MemoryParts> {
  const {env, settings, store} = deps;
  const push = deps.events.push.bind(deps.events);

  const memoryCalls = await MemoryCallLog.open(deps.storage);
  const memory: HostMemoryStore = deps.storage.memories
    ? (deps.storage.memories(() => settings.secretValues()) as HostMemoryStore)
    : new JsonMemoryStore(env, () => settings.secretValues(), deps.storage);

  // Idempotently migrate any existing `documents['memory/memory.json']` rows into `memories` table on first open.
  await memory.ensureMigrated?.();

  // Retry any deleted-project memory cleanup that failed in an earlier run.
  await flushGroupMemoryCleanup(deps.storage, memory, store).catch(err => {
    console.warn('[memory] pending group cleanup skipped:', err);
  });

  // Backfill `thread_messages.search_text` in the background so older threads become searchable via Postgres FTS.
  if (deps.storage.threadLog.backfillSearchText) {
    void deps.storage.threadLog.backfillSearchText().catch(err => {
      console.warn('Thread search_text backfill skipped:', err);
    });
  }

  const learnedSkills = new SkillStores(env.dataDir, () =>
    settings.secretValues(),
  );

  const skillWatch = new SkillWatch({
    storeFor: threadId => {
      const projectId = store.thread(threadId)?.projectId;

      return projectId ? deps.learnedFor(projectId) : undefined;
    },
  });

  memory.watch(() => push('memoryChanged', null));

  const memoryWatch = await MemoryWatch.open({
    dataDir: env.dataDir,
    storage: deps.storage,
    memory,
    mode: () => 'off',
    memoryOn: projectId => memoryOn(store, projectId),
    scopes: projectId => projectMemoryScopes(store, projectId),
    rules: () => settings.rules,
    secrets: () => settings.secretValues(),
    projectOf: threadId => store.thread(threadId)?.projectId,
    agentSavesFreely: () => !settings.memoryAskFirst,
    model: (projectId, threadId) => {
      try {
        return deps.memoryModel(projectId, threadId);
      } catch {
        return undefined;
      }
    },
    onAdmitted: event => {
      // Explicit agent memory tool calls are already tracked in composition/tools.ts.
      if (event.source === 'agent') return;
      deps.telemetry?.track('memory_updated', {
        action: event.action,
        source: event.source === 'observer' ? 'observer' : 'watch',
        scope_kind: event.scopeKind,
        auto_saved: event.autoSaved,
      });
    },
  });

  // Dreamer is invoked only on demand via `dreamer.tidy()` (the Memory → Tidy Up button);
  // background dreaming and passive MemoryWatch mining are retired in favor of `query_memory` + lean L0 memory.
  const dreamer = new Dreamer({
    env,
    storage: deps.storage,
    memory,
    scopes: async () => [
      {kind: 'user'},
      ...store.projects.flatMap(p => {
        if (!memoryOn(store, p.id)) return [];
        const s = projectMemoryScopes(store, p.id);

        return [s.project, ...s.alsoRead];
      }),
      ...(await memory.scopes())
        .map(s => s.scope)
        .filter(s => s.kind === 'system'),
    ],
    readSource: async (scope, from) => readMemorySource(store, scope, from),
    skills: async scope => {
      const project = store.projects.find(
        p =>
          memoryOn(store, p.id) &&
          memoryScopeKey(projectMemoryScopes(store, p.id).project) ===
            memoryScopeKey(scope),
      );

      if (!project) return undefined;
      const others = [
        ...(
          await scanSkills(
            deps.skillDirs(project.id),
            env.homeDir,
            env.appSkillsDir,
            undefined,
            undefined,
            await deps.extraSkillRoots?.(),
            undefined,
            settings.featureFlag('mods') ? undefined : ['mod-author'],
          )
        ).values(),
      ].map(s => ({name: s.name, description: s.description}));

      return {store: learnedSkills.for(scope), others};
    },
    gone: (scope, entries) => goneFromCode(store, scope, entries),
    seen: () => memoryWatch.seen(),
    model: () => {
      for (const p of store.projects) {
        try {
          const m = deps.memoryModel(p.id, null);
          if (m) return m;
        } catch {
          // No model for this project yet; try the next.
        }
      }

      return undefined;
    },
    transcript: async (threadId, scope) => {
      // A named project's memory is checked only against its own threads.
      const from = memorySourceThread(
        store,
        scope,
        `thread:${threadId}`,
        settings.featureFlag('projects'),
      );

      if (!from) return undefined;

      try {
        return eventsTranscript((await store.loadThread(from)).events);
      } catch {
        return undefined;
      }
    },
    onRunComplete: report => {
      if (report.applied > 0 || report.proposed > 0) {
        deps.telemetry?.track('memory_updated', {
          action: 'dream',
          source: 'dream',
        });
      }
    },
  });

  // Memory an older copy kept by repository moves to its project, after anything taken in from a legacy folder.
  void importLegacy(deps, memory, memoryWatch)
    .then(() =>
      moveRepoMemoryToProjects({memory, store, skills: learnedSkills}),
    )
    .then(({moved, remotes}) => {
      if (remotes)
        console.info(
          `[memory] moved ${moved} entries kept by ${remotes} repositories to their projects.`,
        );
    })
    .catch(error =>
      console.warn('[memory] could not move repository memory:', error),
    )
    .finally(() => {
      if (!deps.telemetry || env.ephemeral || env.reviewProfile) return;
      void buildMemorySnapshot(memory)
        .then(snapshot => {
          deps.telemetry?.track('memory_snapshot', snapshot);
        })
        .catch(() => undefined);
    });

  return {
    memory,
    memoryCalls,
    learnedSkills,
    skillWatch,
    dreamer,
    memoryWatch,
  };
}

/** Memory an earlier copy of the app's data left behind, taken in once. */
function importLegacy(
  {env, store, storage}: Pick<MemoryDeps, 'env' | 'store' | 'storage'>,
  memory: HostMemoryStore,
  watch: MemoryWatch,
): Promise<unknown> {
  return Promise.all(
    (env.legacyDataDirs ?? []).map(legacyDir =>
      importLegacyMemory({
        legacyDir,
        dataDir: env.dataDir,
        storage,
        memory,
        watch,
        remotes: store.projects.flatMap(p =>
          p.sources.flatMap(s =>
            s.kind === 'folder' && s.repo?.remote
              ? [{path: s.path, remote: s.repo.remote}]
              : [],
          ),
        ),
      })
        .then(done => {
          if (done)
            console.info(
              `[memory] took in ${done.entries} entries from ${legacyDir} (${done.moved} moved to a renamed repository, ${done.rejections} rejections).`,
            );
        })
        .catch(error =>
          console.warn(`[memory] could not take in ${legacyDir}:`, error),
        ),
    ),
  );
}
