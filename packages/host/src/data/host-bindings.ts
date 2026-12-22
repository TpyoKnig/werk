import {basename} from 'node:path';

import {resolveStoredDataPath} from '../stores/portable-paths';
import type {Batch, CollectionWrite, DataBackend} from './backend';

/** Where one project's folders are on one host: the paths its account record leaves out. */
export interface HostBinding {
  /** `${hostId}:${projectId}`. */
  id: string;
  hostId: string;
  projectId: string;
  /** Folder sources' paths, by source id. */
  sources: Record<string, string>;
  /** Local worktrees' checkouts, by worktree id, one per repository in the worktree's order. */
  worktrees: Record<string, {repoRoot: string; path: string}[]>;
}

export const BINDINGS = 'hostBindings';

/** A project as far as its paths go; account records have the same shape with the paths left out. */
interface PathedProject {
  id: string;
  sources: {
    id: string;
    kind: string;
    name?: string;
    path?: string;
    repo?: unknown;
  }[];
  worktrees?: {
    id: string;
    placement?: string;
    repos: {repoRoot?: string; path?: string}[];
  }[];
  cloud?: unknown;
  botId?: string;
}

/**
 * Collapses duplicate folder sources (same name or same non-empty path) onto the first entry, carrying over any
 * non-empty local path or repo identity from the dropped duplicates.
 */
export function dedupeProjectSources<T extends PathedProject>(
  project: T,
): {project: T; changed: boolean} {
  if (!Array.isArray(project.sources)) return {project, changed: false};
  let changed = false;
  const sources: PathedProject['sources'] = [];
  const folderIndexByName = new Map<string, number>();
  const folderIndexByPath = new Map<string, number>();

  const recordFolder = (s: PathedProject['sources'][number], index: number) => {
    if (s.kind !== 'folder') return;
    if (s.name) folderIndexByName.set(s.name, index);
    if (s.path) folderIndexByPath.set(s.path, index);
  };

  for (const s of project.sources) {
    if (s.kind !== 'folder') {
      sources.push(s);
      continue;
    }

    const dupIdx =
      (s.name ? folderIndexByName.get(s.name) : undefined) ??
      (s.path ? folderIndexByPath.get(s.path) : undefined);

    if (dupIdx !== undefined) {
      let target = sources[dupIdx]!;
      if (!target.repo && s.repo) target = {...target, repo: s.repo};
      if (!target.path && s.path) target = {...target, path: s.path};
      sources[dupIdx] = target;
      recordFolder(target, dupIdx);
      changed = true;
      continue;
    }

    recordFolder(s, sources.length);
    sources.push(s);
  }

  if (!changed) return {project, changed: false};

  return {project: {...project, sources}, changed: true};
}

/**
 * Copies non-empty local folder and worktree paths from `existing` onto `incoming` when `incoming` came from another
 * host (such as the cloud server, where local paths are empty). Prevents sign-out copy-down from wiping a Mac's
 * host bindings.
 */
export function preserveProjectPaths<T extends PathedProject>(
  incoming: T,
  existing?: T,
): T {
  const deduped = dedupeProjectSources(incoming);
  const base = deduped.project;
  if (!existing) return base;
  if (!Array.isArray(base.sources)) return base;
  const existingSources = new Map((existing.sources ?? []).map(s => [s.id, s]));
  const existingFoldersByName = new Map<string, string>();

  for (const s of existing.sources ?? []) {
    if (
      s.kind === 'folder' &&
      s.name &&
      s.path &&
      !existingFoldersByName.has(s.name)
    )
      existingFoldersByName.set(s.name, s.path);
  }

  const existingWorktrees = new Map(
    (existing.worktrees ?? []).map(w => [w.id, w]),
  );

  let changed = deduped.changed;

  const sources = base.sources.map(s => {
    if (s.kind !== 'folder' || s.path) return s;
    const prevPath =
      existingSources.get(s.id)?.path ||
      (s.name ? existingFoldersByName.get(s.name) : undefined);

    if (!prevPath) return s;
    changed = true;

    return {...s, path: prevPath};
  });

  const worktrees = base.worktrees?.map(w => {
    if (w.placement === 'cloud') return w;
    const prev = existingWorktrees.get(w.id);
    if (!prev) return w;
    let wtChanged = false;

    const repos = w.repos.map((r, i) => {
      const pr = prev.repos[i];
      if (!pr) return r;
      const repoRoot = r.repoRoot || pr.repoRoot;
      const path = r.path || pr.path;
      if (repoRoot === r.repoRoot && path === r.path) return r;
      wtChanged = true;

      return {
        ...r,
        ...(repoRoot !== undefined && {repoRoot}),
        ...(path !== undefined && {path}),
      };
    });

    if (!wtChanged) return w;
    changed = true;

    return {...w, repos};
  });

  if (!changed) return base;

  return {...base, sources, ...(worktrees && {worktrees})};
}

/**
 * Merges additive project metadata (repo identity on sources, new sources/worktrees, cloud config, and non-empty
 * local paths when the target host has no binding yet) from `incoming` into `existing` when projects lack `updatedAt`.
 * Returns null when nothing needs updating.
 */
export function mergeProjectRecord<T extends PathedProject>(
  incoming: T,
  existing: T,
): T | null {
  const incomingSources = new Map(incoming.sources.map(s => [s.id, s]));
  const existingSourceIds = new Set(existing.sources.map(s => s.id));
  let changed = false;

  const mergeFolderMeta = <S extends PathedProject['sources'][number]>(
    target: S,
    from: S,
  ): S => {
    let next = target;

    if (!next.repo && from.repo) {
      next = {...next, repo: from.repo};
      changed = true;
    }

    if (next.kind === 'folder' && !next.path && from.path) {
      next = {...next, path: from.path};
      changed = true;
    }

    return next;
  };

  const sources: PathedProject['sources'] = [];
  const folderIndexByName = new Map<string, number>();
  const folderIndexByPath = new Map<string, number>();

  const findDuplicateFolder = (
    s: PathedProject['sources'][number],
  ): number | undefined => {
    if (s.kind !== 'folder') return undefined;
    if (s.name && folderIndexByName.has(s.name))
      return folderIndexByName.get(s.name);
    if (s.path && folderIndexByPath.has(s.path))
      return folderIndexByPath.get(s.path);

    return undefined;
  };

  const recordFolder = (s: PathedProject['sources'][number], index: number) => {
    if (s.kind !== 'folder') return;
    if (s.name) folderIndexByName.set(s.name, index);
    if (s.path) folderIndexByPath.set(s.path, index);
  };

  for (const raw of existing.sources) {
    const inc = incomingSources.get(raw.id);
    const merged = inc ? mergeFolderMeta(raw, inc) : raw;
    const dupIdx = findDuplicateFolder(merged);

    if (dupIdx !== undefined) {
      sources[dupIdx] = mergeFolderMeta(sources[dupIdx]!, merged);
      recordFolder(sources[dupIdx]!, dupIdx);
      changed = true;
      continue;
    }

    recordFolder(merged, sources.length);
    sources.push(merged);
  }

  for (const s of incoming.sources) {
    if (existingSourceIds.has(s.id)) continue;
    const dupIdx = findDuplicateFolder(s);

    if (dupIdx !== undefined) {
      sources[dupIdx] = mergeFolderMeta(sources[dupIdx]!, s);
      recordFolder(sources[dupIdx]!, dupIdx);
      continue;
    }

    recordFolder(s, sources.length);
    sources.push(s);
    changed = true;
  }

  const existingWorktrees = existing.worktrees ?? [];
  const incomingWorktrees = new Map(
    (incoming.worktrees ?? []).map(w => [w.id, w]),
  );

  const existingWtIds = new Set(existingWorktrees.map(w => w.id));

  const worktrees = existingWorktrees.map(w => {
    if (w.placement === 'cloud') return w;
    const inc = incomingWorktrees.get(w.id);
    if (!inc) return w;

    let wtChanged = false;

    const repos = w.repos.map((r, i) => {
      const incR = inc.repos[i];
      if (!incR) return r;
      const repoRoot = r.repoRoot || incR.repoRoot;
      const path = r.path || incR.path;
      if (repoRoot === r.repoRoot && path === r.path) return r;
      wtChanged = true;

      return {
        ...r,
        ...(repoRoot !== undefined && {repoRoot}),
        ...(path !== undefined && {path}),
      };
    });

    if (!wtChanged) return w;
    changed = true;

    return {...w, repos};
  });

  for (const w of incoming.worktrees ?? []) {
    if (!existingWtIds.has(w.id)) {
      worktrees.push(w);
      changed = true;
    }
  }

  const cloud = existing.cloud ?? incoming.cloud;
  if (!existing.cloud && incoming.cloud) changed = true;

  const botId = existing.botId ?? incoming.botId;
  if (!existing.botId && incoming.botId) changed = true;

  if (!changed) return null;

  return preserveProjectPaths(
    {
      ...existing,
      sources,
      ...(worktrees.length > 0 && {worktrees}),
      ...(cloud !== undefined && {cloud}),
      ...(botId !== undefined && {botId}),
    },
    existing,
  );
}

/** The project without this host's paths, and the binding that holds them. */
export function splitProject(
  project: PathedProject,
  hostId: string,
): {project: PathedProject; binding: HostBinding} {
  const binding: HostBinding = {
    id: `${hostId}:${project.id}`,
    hostId,
    projectId: project.id,
    sources: {},
    worktrees: {},
  };

  const sources = project.sources.map(s => {
    if (s.kind !== 'folder' || s.path === undefined) return s;
    binding.sources[s.id] = s.path;
    const {path: _, ...rest} = s;

    return rest;
  });

  const worktrees = project.worktrees?.map(w => {
    // A cloud worktree's paths are inside its machine, the same for every host.
    if (w.placement === 'cloud') return w;
    binding.worktrees[w.id] = w.repos.map(r => ({
      repoRoot: r.repoRoot ?? '',
      path: r.path ?? '',
    }));

    return {
      ...w,
      repos: w.repos.map(({repoRoot: _r, path: _p, ...rest}) => rest),
    };
  });

  return {
    project: {...project, sources, ...(worktrees && {worktrees})},
    binding,
  };
}

/**
 * The project with this host's paths put back; folders this host has no binding for get an empty path, unless this
 * host has a unique orphaned binding whose folder basename matches the source's name (from another host collapsing
 * duplicate folder sources onto a single id).
 */
function joinProject(
  project: PathedProject,
  binding: HostBinding | undefined,
): {project: PathedProject; rebound: boolean} {
  if (!Array.isArray(project.sources)) return {project, rebound: false};
  let rebound = false;
  const activeFolderIds = new Set(
    project.sources.filter(s => s.kind === 'folder').map(s => s.id),
  );

  // Orphaned bindings: source ids in this host's binding that are no longer on the project record.
  const orphansByName = new Map<string, string[]>();

  if (binding) {
    for (const [id, path] of Object.entries(binding.sources)) {
      if (!path || activeFolderIds.has(id)) continue;
      const name = basename(path);
      if (!name) continue;
      const list = orphansByName.get(name);
      if (list) list.push(path);
      else orphansByName.set(name, [path]);
    }
  }

  const sources = project.sources.map(s => {
    if (s.kind !== 'folder') return s;
    const bound = binding?.sources[s.id];
    if (bound) return {...s, path: bound};

    const candidates = s.name ? orphansByName.get(s.name) : undefined;
    const uniquePaths = candidates ? [...new Set(candidates)] : [];

    if (uniquePaths.length === 1) {
      rebound = true;

      return {...s, path: uniquePaths[0]!};
    }

    return {...s, path: ''};
  });

  const worktrees = project.worktrees?.map(w => {
    if (w.placement === 'cloud') return w;
    const paths = binding?.worktrees[w.id] ?? [];

    return {
      ...w,
      repos: w.repos.map((r, i) => ({
        ...r,
        repoRoot: paths[i]?.repoRoot ?? '',
        path: paths[i]?.path ?? '',
      })),
    };
  });

  return {
    project: {...project, sources, ...(worktrees && {worktrees})},
    rebound,
  };
}

/** Normalizes any legacy `n8n Loop` / `Rokura` or `$data/` managed paths inside a host binding. */
function normalizeBinding(
  binding: HostBinding,
  dataDir: string,
): {binding: HostBinding; changed: boolean} {
  let changed = false;

  const sources: Record<string, string> = {};

  for (const [id, rawPath] of Object.entries(binding.sources)) {
    const next = resolveStoredDataPath(rawPath, dataDir);
    if (next !== rawPath) changed = true;
    sources[id] = next;
  }

  const worktrees: Record<string, {repoRoot: string; path: string}[]> = {};

  for (const [wtId, repos] of Object.entries(binding.worktrees)) {
    worktrees[wtId] = repos.map(r => {
      const repoRoot = resolveStoredDataPath(r.repoRoot, dataDir);
      const path = resolveStoredDataPath(r.path, dataDir);
      if (repoRoot !== r.repoRoot || path !== r.path) changed = true;

      return {repoRoot, path};
    });
  }

  if (!changed) return {binding, changed: false};

  return {binding: {...binding, sources, worktrees}, changed: true};
}

/**
 * Saves projects as account records without paths, and the paths as this host's bindings, the way the database keeps
 * them; loads them joined again. Host kinds (what's open) are kept per host the same way: each host sees only its own.
 * The file backend doesn't need it: workspace.json is this host's own file.
 */
export class BindingBackend implements DataBackend {
  private migratedLegacyBindings = false;

  constructor(
    private readonly inner: DataBackend,
    private readonly hostId: string,
    private readonly projectsKind = 'projects',
    private readonly hostKinds: readonly string[] = ['selection'],
    private readonly dataDir?: string,
  ) {}

  async load(kind: string): Promise<unknown[]> {
    const rows = await this.inner.load(kind);

    if (this.hostKinds.includes(kind)) {
      const prefix = `${this.hostId}:`;

      return (rows as {id: string}[])
        .filter(r => r.id.startsWith(prefix))
        .map(r => ({...r, id: r.id.slice(prefix.length)}));
    }

    if (kind !== this.projectsKind) return rows;

    const ownBindings = (
      (await this.inner.load(BINDINGS)) as HostBinding[]
    ).filter(b => b.hostId === this.hostId);

    const rewrittenBindings = new Map<string, HostBinding>();
    const bindings = new Map<string, HostBinding>();

    for (const raw of ownBindings) {
      if (this.dataDir) {
        const {binding, changed} = normalizeBinding(raw, this.dataDir);
        bindings.set(binding.projectId, binding);
        if (changed && !this.migratedLegacyBindings)
          rewrittenBindings.set(binding.id, binding);
      } else {
        bindings.set(raw.projectId, raw);
      }
    }

    const cleanedProjects: PathedProject[] = [];
    const joinedProjects = (rows as PathedProject[]).map(raw => {
      const joined = joinProject(raw, bindings.get(raw.id));
      const deduped = dedupeProjectSources(joined.project);

      if (deduped.changed || joined.rebound) {
        const split = splitProject(deduped.project, this.hostId);
        if (deduped.changed) cleanedProjects.push(split.project);
        rewrittenBindings.set(split.binding.id, split.binding);
      }

      return deduped.project;
    });

    if (cleanedProjects.length > 0 || rewrittenBindings.size > 0) {
      try {
        await this.inner.write({
          ...(cleanedProjects.length > 0 && {
            [this.projectsKind]: {put: cleanedProjects, delete: []},
          }),
          ...(rewrittenBindings.size > 0 && {
            [BINDINGS]: {put: [...rewrittenBindings.values()], delete: []},
          }),
        });

        this.migratedLegacyBindings = true;
      } catch {
        // Retry persisting on a later load; in-memory projects and bindings are already normalized.
      }
    }

    return joinedProjects;
  }

  async write(given: Batch): Promise<void> {
    const batch: Record<string, CollectionWrite> = {...given};
    for (const kind of this.hostKinds)
      if (batch[kind]) batch[kind] = this.ownRows(batch[kind]);
    const projects = batch[this.projectsKind];
    if (!projects) return this.inner.write(batch);
    const split = (projects.put as PathedProject[]).map(p =>
      splitProject(p, this.hostId),
    );

    const bindings: CollectionWrite = {
      put: split.map(s => s.binding),
      delete: projects.delete.map(id => `${this.hostId}:${id}`),
    };

    await this.inner.write({
      ...batch,
      [this.projectsKind]: {...projects, put: split.map(s => s.project)},
      [BINDINGS]: bindings,
    });
  }

  flush(): Promise<void> {
    return this.inner.flush();
  }

  collectionVersion(kind: string): Promise<number> {
    return this.inner.collectionVersion
      ? this.inner.collectionVersion(kind)
      : Promise.resolve(0);
  }

  nextEpoch(): Promise<string> {
    return this.inner.nextEpoch
      ? this.inner.nextEpoch()
      : Promise.resolve(String(Date.now()));
  }

  /** A host kind's write with its ids made this host's own. */
  private ownRows(write: CollectionWrite): CollectionWrite {
    const own = (id: string) => `${this.hostId}:${id}`;
    const expectedRev = write.expectedRev
      ? Object.fromEntries(
          Object.entries(write.expectedRev).map(([id, rev]) => [own(id), rev]),
        )
      : undefined;

    return {
      put: (write.put as {id: string}[]).map(r => ({...r, id: own(r.id)})),
      delete: write.delete.map(own),
      ...(expectedRev && {expectedRev}),
      ...(write.order && {order: write.order.map(own)}),
    };
  }

  close(): Promise<void> {
    return this.inner.close?.() ?? this.inner.flush();
  }
}
