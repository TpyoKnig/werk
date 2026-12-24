import {createHash} from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  symlinkSync,
} from 'node:fs';
import {rm} from 'node:fs/promises';
import path from 'node:path';

import {memoryScopeKey} from '@n8n-werk/protocol';
import type {ProjectInput} from '@n8n-werk/protocol/host-api/inputs';

import type {AppContext} from '../app-context';
import {CloudSetupError} from '../cloud/cloud';
import {deleteThreadBlobs} from '../data/blob-sync';
import type {Handlers} from '../dispatcher';
import {
  cloneGitHubRepo,
  createWorkspaceFolder,
  listGitHubRepos,
} from '../git/github-repos';
import {refreshRepoIdentities, repoIdentity} from '../git/repo-identity';
import {forgetLinearGroup} from '../issues/linear-cache';
import {projectOrchestrators, threadInGroup} from '../issues/project-members';
import {requireProjects} from '../issues/projects-flag';
import {
  clearGroupMemoryCleanup,
  flushGroupMemoryCleanup,
  queueGroupMemoryCleanup,
} from '../memory/long-term-memory';
import type {WorkspaceStore} from '../stores/workspace-store';
import {pruneThreadDrafts} from '../threads/archive-purge';
import {threadOwnSettings} from '../threads/thread-defaults';
import {listProjectThreadsView} from '../views/workspace';

type ProjectHandlers = Pick<
  Handlers,
  | 'getWorkspace'
  | 'getWorkspaceChanges'
  | 'listProjectThreads'
  | 'pickFolders'
  | 'listGitHubRepos'
  | 'cloneGitHubRepo'
  | 'createWorkspaceFolder'
  | 'createProject'
  | 'createPersonalProject'
  | 'updateProject'
  | 'deleteProject'
  | 'moveProject'
  | 'moveThreadToGroup'
  | 'moveWorktreesToGroup'
  | 'workspaceGroupImpact'
  | 'deleteWorkspaceGroup'
  | 'openProjectOrchestrator'
  | 'newProjectOrchestrator'
  | 'setProjectOrchestration'
  | 'saveWorkspaceGroup'
>;

/**
 * Where the Personal project lives: `~/n8n Werk/Personal`. An existing `~/n8n Loop/Personal` moves there once and
 * leaves a backward symlink `~/n8n Loop/Personal -> ~/n8n Werk/Personal`; on rename failure it stays in place.
 */
const personalFolder = (homeDir: string) => {
  const werk = path.join(homeDir, 'n8n Werk', 'Personal');
  if (existsSync(werk)) return werk;
  const legacy = path.join(homeDir, 'n8n Loop', 'Personal');

  try {
    const stat = lstatSync(legacy);

    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      mkdirSync(path.dirname(werk), {recursive: true});
      renameSync(legacy, werk);

      try {
        symlinkSync(
          werk,
          legacy,
          process.platform === 'win32' ? 'junction' : 'dir',
        );
      } catch {
        // Best-effort backward symlink.
      }

      return werk;
    }
  } catch {
    if (existsSync(legacy)) return legacy;
  }

  return werk;
};

/**
 * Projects need a folder or a repository: it is where shell commands run. A cloud-only host has no folders of its own
 * to offer, so its projects are repositories.
 */
function requireFolder(input: ProjectInput, cloudOnly = false): ProjectInput {
  if (input.sources.length === 0)
    throw new Error(
      cloudOnly
        ? 'Add at least one repository.'
        : 'Add at least one folder or repository.',
    );
  if (cloudOnly && input.sources.some(s => s.kind === 'folder'))
    throw new Error(
      'This host runs every thread in the cloud, so projects are git repositories, not folders.',
    );

  return input;
}

/**
 * A project is known by its repository, not by where it is on disk: one folder that's a checkout of a repository the
 * account already has a project for, with no folder on this host yet, joins that project. Returns its id.
 */
async function bindExisting(
  store: WorkspaceStore,
  input: ProjectInput,
): Promise<string | undefined> {
  const [only, ...rest] = input.sources;
  if (rest.length > 0 || only?.kind !== 'folder') return;
  const remote = (await repoIdentity(only.path).catch(() => undefined))?.remote;
  const unbound = remote ? store.unboundFolder(remote) : undefined;
  if (!unbound) return;
  store.bindFolder(unbound.projectId, unbound.sourceId, only.path);

  return unbound.projectId;
}

export function projectHandlers(ctx: AppContext): ProjectHandlers {
  const {store} = ctx;
  const deleting = new Set<string>();

  function namedGroup(id: string, groupId: string) {
    requireProjects(ctx);
    if (deleting.has(id)) throw new Error('A project is being deleted.');
    const group = store.project(id)?.groups?.find(g => g.id === groupId);
    if (!group || groupId === 'default')
      throw new Error('Named project not found.');
    if (ctx.bots.ofProject(id))
      throw new Error('A bot has just the one conversation.');

    return group;
  }

  function openOrchestrator(id: string, groupId: string) {
    const group = namedGroup(id, groupId);
    // Keep lookup and creation synchronous: simultaneous opens must select the same thread.
    const all = projectOrchestrators(store, id, groupId);
    // The current conversation; one archived before, when there is no other, is let back.
    let thread = all.find(t => !t.archivedAt) ?? all[0];

    if (!thread) {
      const modelId = ctx.settings.modelFor(null)?.id;
      thread = store.createThread(
        id,
        group.name + ' orchestrator',
        modelId,
        undefined,
        'local',
        {
          ...threadOwnSettings(ctx.settings, modelId),
          orchestratorGroupId: groupId,
        },
      );
    } else if (thread.archivedAt) {
      store.updateThread(thread.id, {archivedAt: undefined});
    }

    ctx.activate(id, thread.id);

    return thread.id;
  }

  async function impact(id: string, groupId: string) {
    requireProjects(ctx);
    if (groupId === 'default')
      throw new Error('The Default project cannot be deleted.');
    const project = store.project(id);
    const group = project?.groups?.find(g => g.id === groupId);
    if (!project || !group) throw new Error('Project not found.');
    const trees = new Set(
      project.worktrees
        ?.filter(w => group.worktreeIds.includes(w.id))
        .map(w => w.id),
    );

    const threads = store.threads.filter(
      t =>
        t.projectId === id &&
        !t.orchestratorGroupId &&
        threadInGroup(t, groupId, trees),
    );

    const orchestrator = store.threads.find(
      t =>
        t.projectId === id &&
        t.orchestratorGroupId === groupId &&
        !t.archivedAt,
    );

    const memoryKey = memoryScopeKey({kind: 'group', projectId: id, groupId});
    const memories =
      (await ctx.memory.scopes()).find(
        s => memoryScopeKey(s.scope) === memoryKey,
      )?.count ?? 0;

    const revision = createHash('sha256')
      .update(
        JSON.stringify([
          id,
          group,
          threads.map(t => t.id).sort(),
          orchestrator?.id ?? null,
          memories,
        ]),
      )
      .digest('hex');

    return {
      name: group.name,
      worktrees: trees.size,
      threads: threads.length,
      hasOrchestrator: Boolean(orchestrator),
      memories,
      links:
        group.issueIds.length +
        group.linearProjectIds.length +
        (group.taskIds?.length ?? 0),
      revision,
    };
  }

  return {
    getWorkspace() {
      void ctx
        .syncFromDisk()
        .catch(err => console.error('Sync from disk failed:', err));

      return ctx.workspace();
    },

    getWorkspaceChanges(cursor) {
      void ctx
        .syncFromDisk()
        .catch(err => console.error('Sync from disk failed:', err));

      return ctx.workspaceFeed.since(cursor);
    },

    listProjectThreads(projectId, opts) {
      return listProjectThreadsView(ctx, projectId, opts);
    },

    async pickFolders() {
      return (await ctx.env.desktop?.pickFolders(ctx.env.homeDir)) ?? [];
    },

    listGitHubRepos() {
      return listGitHubRepos(ctx.env.dataDir);
    },

    cloneGitHubRepo(input) {
      return cloneGitHubRepo(ctx.env.dataDir, input);
    },

    createWorkspaceFolder(input) {
      return createWorkspaceFolder(ctx.env.dataDir, input);
    },

    async createProject(input) {
      const checked = requireFolder(input, ctx.env.cloudOnly);
      // Every project on a cloud-only host is a repository cloned onto a Daytona machine, so it needs both set up.
      const problem = ctx.env.cloudOnly ? ctx.cloud.setupProblem() : null;
      if (problem) throw new CloudSetupError(problem);
      // A private one-turn host has no saved projects to bind or sync across machines.
      const bound = ctx.env.ephemeral
        ? undefined
        : await bindExisting(store, checked);

      if (bound) {
        ctx.activate(bound, null);
        ctx.threads.invalidateAll(bound);

        return;
      }

      const project = store.createProject(checked);
      ctx.telemetry.track('project_created', {
        source: 'user',
        has_git_repo: checked.sources.some(s => s.kind === 'repo'),
        placement: ctx.env.cloudOnly ? 'cloud' : 'local',
      });

      ctx.activate(project.id, null);
      if (ctx.env.ephemeral) return;
      void refreshRepoIdentities(store, project.id).catch(err =>
        console.error('Repo identity refresh failed:', err),
      );
    },

    // Opens the project on the Personal folder, making both when they don't exist yet.
    createPersonalProject() {
      if (ctx.env.cloudOnly)
        throw new Error(
          'This host runs every thread in the cloud; add a project from a git repository instead.',
        );
      const folder = personalFolder(ctx.env.homeDir);
      mkdirSync(folder, {recursive: true});
      const legacyFolder = path.join(ctx.env.homeDir, 'n8n Loop', 'Personal');
      const existing = store.projects.find(p =>
        p.sources.some(
          a =>
            a.kind === 'folder' &&
            (a.path === folder || a.path === legacyFolder),
        ),
      );

      if (
        existing &&
        folder !== legacyFolder &&
        existing.sources.some(
          a => a.kind === 'folder' && a.path === legacyFolder,
        )
      ) {
        store.updateProject(existing.id, {
          name: existing.name,
          sources: existing.sources.map(a =>
            a.kind === 'folder' && a.path === legacyFolder
              ? {...a, path: folder}
              : a,
          ),
        });
      }

      const project =
        existing ??
        store.createProject({
          name: 'Personal',
          sources: [{kind: 'folder', path: folder}],
          icon: {glyph: 'stack', color: 'blush'},
        });

      // A new one goes first, above the projects an import just brought in; one already there stays where it was put.
      if (!existing) {
        store.moveProject(project.id, 0);
        ctx.telemetry.track('project_created', {
          source: 'onboarding',
          has_git_repo: false,
          placement: 'local',
        });
      }

      ctx.activate(project.id, null);
    },

    updateProject(id, input) {
      const memoryWas = Boolean(
        store.projects.find(p => p.id === id)?.memoryOff,
      );

      if (store.updateProject(id, requireFolder(input, ctx.env.cloudOnly))) {
        void ctx.mcp?.closeProject?.(id);
        ctx.threads.invalidateAll(id);

        if (!ctx.env.ephemeral) {
          void refreshRepoIdentities(store, id).catch(err =>
            console.error('Repo identity refresh failed:', err),
          );
        }
      } else if (
        Boolean(store.projects.find(p => p.id === id)?.memoryOff) !== memoryWas
      ) {
        // Memory is part of every thread's tools and context.
        ctx.threads.invalidateAll(id);
      }

      ctx.broadcastWorkspace();
      // The project's options don't change what the open thread did, so its events stay out of the push.
      if (store.activeProjectId === id) ctx.broadcastSession(false);
    },

    moveThreadToGroup(id, groupId, threadId) {
      requireProjects(ctx);
      if (deleting.has(id)) throw new Error('A project is being deleted.');
      store.moveThreadToGroup(id, groupId, threadId);
      ctx.broadcastWorkspace();
    },

    moveWorktreesToGroup(id, groupId, worktreeIds) {
      requireProjects(ctx);
      if (deleting.has(id)) throw new Error('A project is being deleted.');
      store.moveWorktreesToGroup(id, groupId, worktreeIds);
      ctx.broadcastWorkspace();
    },
    openProjectOrchestrator: openOrchestrator,
    newProjectOrchestrator(id, groupId) {
      const group = namedGroup(id, groupId);
      const old = projectOrchestrators(store, id, groupId).find(
        t => !t.archivedAt,
      );

      if (!old) return openOrchestrator(id, groupId);
      if (ctx.threads.status(old.id) !== 'idle' || ctx.isStartingTurn(old.id))
        throw new Error(
          'The Orchestrator is still working or waiting for an answer. Stop it or answer first.',
        );

      // Synchronous like opening: nothing can start in the old conversation, or open it as the current one, between.
      const thread = store.batch(() => {
        store.updateThread(old.id, {archivedAt: Date.now()});
        const modelId = old.modelId ?? ctx.settings.modelFor(null)?.id;
        const fresh = store.createThread(
          id,
          group.name + ' orchestrator',
          modelId,
          undefined,
          'local',
          {
            ...threadOwnSettings(ctx.settings, modelId, old),
            ...(old.mcpServers && {mcpServers: old.mcpServers}),
            orchestratorGroupId: groupId,
          },
        );

        // Its live children go with the Orchestrator: they report to, and are checked from, the new conversation.
        store.updateThreads(
          store.threads
            .filter(t => t.startedBy === old.id && !t.archivedAt)
            .map(t => t.id),
          {startedBy: fresh.id},
        );

        return fresh;
      });

      ctx.queue.clear(old.id);
      ctx.threads.stopJobs(old.id);
      ctx.activate(id, thread.id);

      return thread.id;
    },
    setProjectOrchestration(id, groupId, settings) {
      requireProjects(ctx);
      if (deleting.has(id)) throw new Error('A project is being deleted.');
      store.setProjectOrchestration(id, groupId, settings);
      ctx.broadcastWorkspace();
    },
    workspaceGroupImpact: impact,
    async deleteWorkspaceGroup(id, groupId, revision) {
      requireProjects(ctx);
      if (deleting.has(id))
        throw new Error('Another project is being deleted.');
      deleting.add(id);

      try {
        await store.refresh();
        const current = await impact(id, groupId);
        if (current.revision !== revision)
          throw new Error(
            'Project contents changed. Reopen the dialog to review the new counts.',
          );

        const active = store.activeThreadId;
        const archived = store.deleteWorkspaceGroup(id, groupId);

        for (const threadId of archived) ctx.queue.clear(threadId);
        if (active && archived.includes(active)) ctx.activate(id, null);
        else ctx.broadcastWorkspace();

        await Promise.all(
          archived.map(threadId => ctx.drainOrchestrator(threadId)),
        );

        for (const threadId of archived) ctx.threads.discard(threadId);
        const groupScope = {kind: 'group' as const, projectId: id, groupId};
        await queueGroupMemoryCleanup(ctx.storage, [groupScope]);
        await store.flush();
        // The project's own memory goes with it; the workspace's stays. If deletion fails, startup retries it.
        await ctx.memory.deleteGroupMemory(groupScope);
        await clearGroupMemoryCleanup(ctx.storage, [groupScope]).catch(
          () => {},
        );

        await forgetLinearGroup(ctx, id, groupId).catch(err =>
          console.warn(
            'Could not clear the deleted project’s ticket cache.',
            err,
          ),
        );
      } finally {
        deleting.delete(id);
      }
    },
    saveWorkspaceGroup(id, group, mode) {
      requireProjects(ctx);
      if (deleting.has(id)) throw new Error('A project is being deleted.');
      const groups = store.project(id)?.groups ?? [];
      const existing = groups.find(g => g.id === group.id);
      if (
        mode === 'create' &&
        (existing ||
          group.id === 'default' ||
          store.threads.some(
            t => t.projectId === id && t.orchestratorGroupId === group.id,
          ))
      )
        throw new Error('Project already exists.');
      if (!existing && mode !== 'create' && group.id !== 'default')
        throw new Error('Project no longer exists.');
      if (mode && group.id === 'default')
        throw new Error('The Default project cannot be renamed.');
      const name = group.name.toLowerCase();
      if (
        mode &&
        (name === 'no project' ||
          name === 'default project' ||
          groups.some(g => g.id !== group.id && g.name.toLowerCase() === name))
      )
        throw new Error('This project name is already in use.');
      const saved =
        existing && mode === 'edit'
          ? {...existing, name: group.name, description: group.description}
          : group;

      store.saveWorkspaceGroup(id, saved);

      if (existing && mode === 'edit' && existing.name !== group.name) {
        const orchestrator = projectOrchestrators(store, id, group.id).find(
          t => !t.archivedAt,
        );

        if (
          orchestrator &&
          orchestrator.title === existing.name + ' orchestrator'
        ) {
          store.updateThread(orchestrator.id, {
            title: group.name + ' orchestrator',
          });
        }
      }

      ctx.broadcastWorkspace();
    },

    moveProject(id, index) {
      store.moveProject(id, index);
      ctx.broadcastWorkspace();
    },

    deleteProject(id) {
      const wasActive = store.activeProjectId === id;
      const project = store.project(id);
      const threadsBefore = store.threads.filter(t => t.projectId === id);

      for (const thread of threadsBefore) {
        ctx.agentReviews.removeReviewers(thread.id);
        ctx.queue.clear(thread.id);
      }

      ctx.scripts.stopProject(id);

      const deletedIds = store.deleteProject(id);
      void ctx.mcp?.closeProject?.(id);

      const groupScopes = (project?.groups ?? [])
        .filter(g => g.id !== 'default')
        .map(g => ({kind: 'group' as const, projectId: id, groupId: g.id}));

      if (groupScopes.length > 0) {
        void queueGroupMemoryCleanup(ctx.storage, groupScopes)
          .then(() => flushGroupMemoryCleanup(ctx.storage, ctx.memory, store))
          .catch(err => {
            console.warn(
              `Couldn't delete named-project memory for deleted project ${id}:`,
              err,
            );
          });
      }

      for (const threadId of deletedIds) {
        ctx.threads.discard(threadId);
      }

      // Clean up cloud blobs, cloud boxes, view-state drafts, and local worktree dirs in the background.
      if (ctx.storage.blobs && deletedIds.length > 0) {
        const blobs = ctx.storage.blobs;

        for (const threadId of deletedIds) {
          void deleteThreadBlobs(blobs, threadId).catch(err => {
            console.warn(
              `Couldn't delete cloud blobs for thread ${threadId}:`,
              err,
            );
          });
        }
      }

      if (project?.cloud?.boxId) {
        void ctx.cloud.destroyMachine(id, project.cloud.boxId).catch(err => {
          console.warn(
            `Couldn't destroy cloud machine for project ${id}:`,
            err,
          );
        });
      }

      for (const thread of threadsBefore) {
        if (thread.placement === 'cloud') {
          void ctx.cloud.destroy(thread.id, thread.cloudBoxId).catch(err => {
            console.warn(
              `Couldn't destroy cloud box for thread ${thread.id}:`,
              err,
            );
          });
        }
      }

      if (deletedIds.length > 0) {
        void pruneThreadDrafts(ctx.storage.documents, deletedIds).catch(err => {
          console.warn(`Couldn't prune drafts for deleted project ${id}:`, err);
        });
      }

      if (project?.worktrees?.length) {
        const resolveReal = (p: string) => {
          try {
            return realpathSync(p);
          } catch {
            return path.resolve(p);
          }
        };

        const worktreesRoot = resolveReal(
          path.join(ctx.env.dataDir, 'worktrees'),
        );

        for (const wt of project.worktrees) {
          if ((wt.placement ?? 'local') !== 'local') continue;

          for (const repo of wt.repos) {
            const target = resolveReal(repo.path);

            if (target.startsWith(worktreesRoot + path.sep)) {
              void rm(target, {recursive: true, force: true}).catch(() => {});
            }
          }
        }
      }

      ctx.places?.closeProject(id);
      ctx.terminals.closeProject(id);
      if (wasActive) ctx.activate(store.activeProjectId, null);
      else ctx.broadcastWorkspace();
    },
  };
}
