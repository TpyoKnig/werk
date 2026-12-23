import {existsSync} from 'node:fs';
import {basename} from 'node:path';

import {
  type Catalog,
  effectiveContextWindow,
  type MemoryModel,
  type SubagentModel,
  type ModelConfig,
  type ModelKeys,
  modelInputs,
  resolveMemoryModel as resolveHarnessMemoryModel,
  resolveModel,
  type UsageTags,
} from '@n8n-werk/core';
import {allowedFolders, type PermissionRule} from '@n8n-werk/protocol';
import type {Sandbox, SandboxFactory} from '@n8n-werk/sandbox';

import {CloudSetupError, type CloudThreads} from './cloud/cloud';
import {prRunNetworkOf} from './pr-review/pr-network';
import {sandboxMounts, sourceProblem, worktreeProblem} from './sources';
import type {SettingsStore} from './stores/settings-store';
import type {StoredProject, WorkspaceStore} from './stores/workspace-store';
import type {ThreadMeta} from './stores/workspace/types';
import {autoSmallModelConfig} from './thread-model';
import {chooseModel, type ModelRequest} from './threads/thread-defaults';

/** The agent can't run because of the project, so the fix lives on the project page rather than in settings. */
export class ProjectError extends Error {}
export {CloudSetupError};

export type Runtime = ReturnType<typeof resolveRuntime>;

// No mounts, permission escalation or retargeting, even on hosts that normally disable isolation.
function noCheckoutSandbox(): Sandbox {
  const deny = (): never => {
    throw new Error(
      'This project has no folder on this computer, so its orchestrator has no filesystem or shell access.',
    );
  };

  const reject = async () => deny();

  return {
    mounts: [],
    description:
      'Project coordination only. No folder on this computer, so no files or commands.',
    platform: {os: 'none', release: '', shell: 'none'},
    resolve: deny,
    locate: deny,
    readFile: reject,
    writeFile: reject,
    exec: reject,
    run: reject,
    readDir: reject,
    stat: reject,
    readAbsolute: reject,
  };
}

/**
 * The folders a project Orchestrator reads on this computer: the workspace's main checkout first, then every local
 * worktree of its project, each under its own name. Empty when none of them is here.
 */
export function orchestratorMounts(
  project: StoredProject,
  groupId: string,
): {name: string; path: string}[] {
  const mounts = sandboxMounts(project.sources).filter(m => existsSync(m.path));
  const members = new Set(
    project.groups?.find(g => g.id === groupId)?.worktreeIds,
  );

  for (const tree of project.worktrees ?? []) {
    if (!members.has(tree.id) || tree.placement === 'cloud') continue;
    // A mount's name is one path segment, and a branch may have several.
    const label = (tree.name ?? tree.repos[0]?.branch ?? tree.id).replace(
      /[\\/]/g,
      '-',
    );

    for (const m of sandboxMounts(project.sources, tree)) {
      // A source the worktree has no copy of stays the main checkout's folder, which is mounted already.
      if (mounts.some(x => x.path === m.path) || !existsSync(m.path)) continue;
      const name = `${m.name}@${label}`;

      mounts.push({
        name: mounts.some(x => x.name === name)
          ? `${name}-${tree.id.slice(0, 8)}`
          : name,
        path: m.path,
      });
    }
  }

  return mounts;
}

/**
 * A project Orchestrator's sandbox: it reads and runs commands in its project's folders and writes in none of them,
 * since every change to a checkout goes to a child thread. `readOnlyMounts` makes the OS sandbox enforce that and
 * refuses commands where there is none. Without a folder on this computer (a cloud-only host, a project kept on
 * another computer) it has no files or shell at all.
 */
function orchestratorSandbox(
  settings: SettingsStore,
  sandboxes: SandboxFactory,
  project: StoredProject,
  thread: ThreadMeta,
  extraRules: readonly PermissionRule[],
  readOnly: readonly string[],
): Sandbox {
  const mounts = orchestratorMounts(project, thread.orchestratorGroupId!);
  if (mounts.length === 0) return noCheckoutSandbox();
  let sandbox: Sandbox;

  try {
    sandbox = sandboxes({
      mounts,
      allowNetwork: thread.network || settings.network,
      isolation: settings.sandbox ? 'auto' : 'none',
      readOnly,
      readOnlyMounts: true,
    });
  } catch {
    // A host that makes no sandbox on these folders still coordinates.
    return noCheckoutSandbox();
  }

  // Folders the user always allows are read without asking, as in any thread; none of them becomes writable.
  for (const dir of allowedFolders(
    [...extraRules, ...settings.rules],
    project.id,
  ))
    sandbox.allowFolder?.(dir);

  return sandbox;
}

/** The model and sandbox for a thread (or a blank one) in a project, or why the agent can't run there. */
export function resolveRuntime(
  settings: SettingsStore,
  store: WorkspaceStore,
  catalog: Catalog,
  sandboxes: SandboxFactory,
  projectId: string,
  threadId: string | null,
  cloud?: CloudThreads,
  /** Folders outside the project a local sandbox may write, e.g. where learned skills' scripts keep state. */
  writable: readonly string[] = [],
  /** Additional permission rules for this project (e.g. a bot's own rules) whose allowed folders open in the sandbox. */
  extraRules: readonly PermissionRule[] = [],
  /** A bot's own scratch folder on this host; bots run locally here rather than in a project cloud machine. */
  botDir?: string,
  /** Extra folders mounted read-only in a local Linux sandbox, e.g. learned skills. */
  readOnly: readonly string[] = [],
) {
  const project = store.project(projectId);
  if (!project) throw new ProjectError('Project not found.');
  // A cloud-only host has nowhere else to run, so a draft left at the store's default 'local' is still a cloud thread.
  // Bots' own places are scratch folders without git repos, so they run locally in their bot folder.
  const placement = botDir
    ? 'local'
    : cloud?.only
      ? 'cloud'
      : store.placement(threadId);

  const thread = threadId ? store.thread(threadId) : undefined;
  let sandbox: Sandbox;

  if (thread?.orchestratorGroupId)
    sandbox =
      placement === 'cloud'
        ? noCheckoutSandbox()
        : orchestratorSandbox(
            settings,
            sandboxes,
            project,
            thread,
            extraRules,
            readOnly,
          );
  else if (placement === 'cloud') {
    if (!cloud) throw new Error('This host has no cloud sandboxes.');
    // Turned off, or a missing Daytona key or GitHub token, are settings problems, not the project's: thrown so the
    // page offers Settings.
    const problem = cloud.setupProblem();
    if (problem) throw new CloudSetupError(problem);

    try {
      sandbox = cloud.sandbox(projectId, threadId);
    } catch (err) {
      throw new ProjectError((err as Error).message);
    }
  } else
    sandbox = localSandbox(
      settings,
      store,
      sandboxes,
      project,
      threadId,
      writable,
      extraRules,
      botDir,
      Boolean(cloud?.only),
      readOnly,
    );

  const config = settings.modelFor(thread?.modelId);
  if (!config) throw new Error('No models are enabled. Add one in Settings.');
  const connection = settings.connection(config.id);

  if (!connection) {
    throw new Error(
      `The model "${config.name}" is not available on this device. Reconnect your subscription or pick another model in Settings.`,
    );
  }

  const {config: connected, keys, env} = connection;
  const effort = threadEffort(connected, thread?.effort);
  const fast = threadFast(connected, thread?.fast);
  // Calls on it are the thread's in the usage ledger: the agent's unless a scope says otherwise (subagents, memory).
  const tags = threadId ? {threadId, projectId} : {projectId};
  const resolved = resolveModel(
    {...connected, effort, fast},
    keys,
    env,
    {},
    {
      feature: 'agent',
      ...tags,
    },
  );

  return {
    ...resolved,
    contextWindow: effectiveContextWindow(config, thread?.contextLimit),
    /** The thread's own cap, if it has one, which the composer's picker shows as chosen. */
    threadContextLimit: thread?.contextLimit ?? null,
    modelId: config.id,
    /** The reasoning effort its calls use: the thread's own, when it has one the model offers, else the model's. */
    effort,
    /** Whether fast mode is active for its calls: the thread's own when the model supports it, else the model's. */
    fast,
    /** The model's name on its own, e.g. "Claude Sonnet 4.5", where `label` also names the provider. */
    modelName: config.name,
    inputs: modelInputs(catalog, config),
    placement,
    sandbox,
    memoryModel: resolveMemoryModel(
      settings,
      catalog,
      {config: connected, keys, env},
      tags,
    ),
  };
}

/** A thread's own effort when its model offers it (a bot's conversation keeps one), else the model's setting. */
export function threadEffort(
  config: ModelConfig,
  own: string | undefined,
): string | null {
  return own && config.reasoning?.levels.includes(own) ? own : config.effort;
}

function threadFast(config: ModelConfig, own: boolean | undefined): boolean {
  if (!config.fastMode) return false;

  return own !== undefined ? own : Boolean(config.fast);
}

/** The thread's sandbox on this computer, in its worktree or the project's own folders, or why it can't have one. */
function localSandbox(
  settings: SettingsStore,
  store: WorkspaceStore,
  sandboxes: SandboxFactory,
  project: StoredProject,
  threadId: string | null,
  writable: readonly string[] = [],
  extraRules: readonly PermissionRule[] = [],
  botDir?: string,
  cloudOnly = false,
  readOnly: readonly string[] = [],
): Sandbox {
  let mounts: {name: string; path: string}[];

  if (botDir && cloudOnly) {
    // On a cloud-only host, synced bots only mount their own scratch folder on this container, never desktop paths.
    mounts = [{name: basename(botDir) || 'bot', path: botDir}];
  } else if (
    botDir &&
    project.sources.some(s => s.kind === 'folder' && !s.path)
  ) {
    // A bot synced from another host has unbound folder sources (`path: ''`); mount any valid folders plus its scratch dir.
    const valid = store
      .mounts(project.id, threadId)
      .filter(m => m.path && existsSync(m.path));

    const botName = basename(botDir) || 'bot';

    mounts = valid.some(m => m.path === botDir || m.name === botName)
      ? valid
      : [...valid, {name: botName, path: botDir}];
  } else {
    const problem = project.sources.map(sourceProblem).find(Boolean);
    if (problem)
      throw new ProjectError(
        `${problem}. Edit the project to remove or replace it.`,
      );
    const worktreeId = threadId
      ? store.thread(threadId)?.worktreeId
      : store.draftWorktreeId;

    if (worktreeId) {
      const worktree = project.worktrees?.find(w => w.id === worktreeId);
      if (!worktree)
        throw new ProjectError("This thread's worktree no longer exists.");
      const broken = worktreeProblem(worktree, project.sources);
      if (broken)
        throw new ProjectError(
          `${broken}. Remove the worktree to move its threads to Local.`,
        );
    }

    mounts = store.mounts(project.id, threadId);

    if (mounts.length === 0) {
      const hasUnboundFolder = project.sources.some(
        s => s.kind === 'folder' && !s.path,
      );

      throw new ProjectError(
        hasUnboundFolder
          ? 'This project has no local folder linked on this computer. Switch to Cloud or edit the project to choose a local folder.'
          : project.sources.length
            ? "This project's repositories can only be worked on in cloud threads."
            : 'This project has no folders. Edit it to add one.',
      );
    }
  }

  // A PR review's fork reviewer and diagram runner get no network, whatever their own or the app's.
  const network =
    prRunNetworkOf(store, threadId) ||
    (threadId && store.thread(threadId)?.network) ||
    settings.network;

  const sandbox = sandboxes({
    mounts,
    allowNetwork: network,
    isolation: settings.sandbox ? 'auto' : 'none',
    readOnly,
  });

  // Folders outside the project the user always allows are open from the start, so shell commands can write there too.
  for (const dir of [
    ...allowedFolders([...extraRules, ...settings.rules], project.id),
    ...writable,
  ])
    sandbox.allowFolder?.(dir);

  return sandbox;
}

/**
 * The model observational memory's Observer and Reflector run on; see core's `resolveMemoryModel`, shared with the CLI.
 */
export function resolveMemoryModel(
  settings: Pick<
    SettingsStore,
    'observerModel' | 'smallModel' | 'models' | 'connection'
  > & {
    subscriptionModelIds?: SettingsStore['subscriptionModelIds'];
  },
  catalog: Catalog,
  thread: {config: ModelConfig; keys?: ModelKeys; env?: NodeJS.ProcessEnv},
  tags: UsageTags,
): MemoryModel | undefined {
  const choices = settings.subscriptionModelIds
    ? {
        observerModel: settings.observerModel,
        smallModel: settings.smallModel,
        models: settings.models,
        connection: (id: string) => settings.connection(id),
        smallModelFor: (conn: {config: ModelConfig; keys?: ModelKeys}) =>
          autoSmallModelConfig(
            {
              settings: settings as Pick<
                SettingsStore,
                'models' | 'subscriptionModelIds'
              >,
              catalog,
            },
            {config: conn.config, keys: conn.keys ?? {}},
          ),
      }
    : settings;

  return resolveHarnessMemoryModel(choices, catalog, thread, tags);
}

/** Inherit the thread's actual window. A different subagent model can have a smaller limit of its own. */
function subagentWindow(
  settings: SettingsStore,
  thread: Pick<ThreadMeta, 'modelId' | 'contextLimit'> | undefined,
  child: ModelConfig,
): number {
  const parent = settings.modelFor(thread?.modelId);
  if (!parent) return effectiveContextWindow(child);
  const inherited = effectiveContextWindow(parent, thread?.contextLimit);

  return parent.id === child.id
    ? inherited
    : Math.min(inherited, effectiveContextWindow(child));
}

/**
 * The model the user picked for subagents, for the thread or else the app, ready to call, at the thread's subagent
 * effort when that model offers it. With no model picked but an effort, the thread's own model at that effort; with
 * neither, undefined, to run them as the thread runs.
 */
export function resolveSubagentModel(
  settings: SettingsStore,
  thread?: Pick<
    ThreadMeta,
    | 'id'
    | 'projectId'
    | 'modelId'
    | 'contextLimit'
    | 'subagentModelId'
    | 'subagentEffort'
  >,
) {
  const config =
    settings.subagentModelFor(thread?.subagentModelId) ??
    (thread?.subagentEffort ? settings.modelFor(thread.modelId) : undefined);

  if (!config) return undefined;
  const connection = settings.connection(config.id);

  if (!connection) {
    console.warn(
      `Subagents fall back to the thread's model: "${config.name}" is not available on this device.`,
    );

    return undefined;
  }

  const {config: connected, keys, env} = connection;
  const effort = threadEffort(connected, thread?.subagentEffort);

  try {
    const {model, providerOptions, modelHarness} = resolveModel(
      {...connected, effort},
      keys,
      env,
      {},
      {
        feature: 'subagent',
        ...(thread ? {threadId: thread.id, projectId: thread.projectId} : {}),
      },
    );

    return {
      model,
      modelName: config.name,
      effort,
      providerOptions,
      modelHarness,
      contextWindow: subagentWindow(settings, thread, config),
    };
  } catch (err) {
    // A subagent model without a key shouldn't stop the thread itself from running.
    console.warn(
      `Subagents fall back to the thread's model: ${(err as Error).message}`,
    );

    return undefined;
  }
}

/**
 * The model one subagent runs on when the agent asked for another model, effort or context limit for it. Whatever it
 * didn't ask for comes from the thread's subagents: their model (else the thread's), their effort (else the thread's,
 * where the model offers it) and the thread's context window, up to the model's. Throws, saying why, when the request
 * doesn't fit what's enabled or the model has no key.
 */
export function resolveRequestedSubagentModel(
  settings: SettingsStore,
  thread: Pick<
    ThreadMeta,
    | 'id'
    | 'projectId'
    | 'modelId'
    | 'effort'
    | 'contextLimit'
    | 'subagentModelId'
    | 'subagentEffort'
  >,
  request: ModelRequest,
): SubagentModel {
  const subagentModel = settings.subagentModelFor(thread.subagentModelId);
  const choice = chooseModel(
    settings,
    {
      modelId: subagentModel?.id ?? thread.modelId,
      effort: thread.subagentEffort ?? thread.effort,
      contextLimit: thread.contextLimit,
    },
    request,
  );

  const connection = settings.connection(choice.model.id);

  if (!connection) {
    throw new Error(
      `The model "${choice.model.name}" is not available on this device. Reconnect your subscription or pick another model in Settings.`,
    );
  }

  const {config: connected, keys, env} = connection;
  const {model, providerOptions, modelHarness} = resolveModel(
    {...connected, ...(choice.effort && {effort: choice.effort})},
    keys,
    env,
    {},
    {feature: 'subagent', threadId: thread.id, projectId: thread.projectId},
  );

  return {
    model,
    modelName: choice.model.name,
    effort: threadEffort(connected, choice.effort),
    providerOptions,
    modelHarness,
    contextWindow:
      request.contextLimit === undefined
        ? subagentWindow(settings, thread, choice.model)
        : choice.contextLimit,
  };
}
