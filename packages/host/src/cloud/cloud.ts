import {readFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join, posix, resolve} from 'node:path';

import type {CloudProgressEvent} from '@n8n-werk/protocol/host-api/types';
import {
  type CloudOrigin,
  type CloudProgress,
  type CloudProvider,
  CloudProviderRegistry,
  type CloudRepo,
  CloudSandbox,
  type CloudWorktree,
  daytonaProvider,
  type MachineFile,
} from '@n8n-werk/sandbox';

import type {DocumentStore} from '../data/storage';
import {ProjectNotFoundError, WorktreeNotFoundError} from '../dispatcher';
import type {HostEnv} from '../env';
import {Git, git} from '../git/git';
import {repoKey} from '../git/thread-repos';
import type {StoredWorktree} from '../sources';
import type {SettingsStore} from '../stores/settings-store';
import type {StoredWorkspace, WorkspaceStore} from '../stores/workspace-store';
import type {LiveRepo} from '../threads/turn-history';
import {type PendingDelete, PendingDeletes} from './pending-deletes';

/** Cloud is behind its feature flag and the flag is off. */
export class CloudOffError extends Error {
  constructor() {
    super('Cloud is turned off. Turn it on in Settings → Feature flags.');
  }
}

/** Cloud sandboxes aren't set up (no Daytona key, or no GitHub token): fixed in Settings → Cloud, not on the project. */
export class CloudSetupError extends Error {}

/** The branch a cloud thread from before project machines worked on, in its own box. */
export const cloudBranch = (threadId: string) => `loop/${threadId.slice(0, 8)}`;

/**
 * Each project's Cloud: one machine per project, holding Cloud's checkout (the repositories, on whatever branch Cloud
 * has checked out) and the cloud worktrees beside it. A thread's sandbox is that machine seen from its place's folders.
 * The machine is kept (stopped when idle), so what setup installed is there for every later thread.
 *
 * Threads made before project machines kept a box of their own (`cloudBoxId`); they keep using it.
 */
export class CloudThreads {
  /** By project id. */
  private readonly machines = new Map<string, CloudSandbox>();
  /** Legacy per-thread boxes, by thread id. */
  private readonly boxes = new Map<string, CloudSandbox>();
  /** The threads that last used each project's machine, which hear its progress ("Starting…", "Cloning…"). */
  private readonly listeners = new Map<string, Set<string>>();
  /** Latest in-flight progress per project so threads that open mid-wake see the current state immediately. */
  private readonly activeProgress = new Map<string, CloudProgress>();
  private readonly registry: CloudProviderRegistry;
  private providerKey: string | undefined;
  private cached: CloudProvider | undefined;
  private readonly pendingDeletes: PendingDeletes;
  /** Boxes this host is deleting right now, which may mean waiting for a set-up of the box to finish. */
  private readonly underWay = new Set<string>();

  constructor(
    private readonly settings: SettingsStore,
    private readonly store: WorkspaceStore,
    private readonly env: HostEnv,
    documents: DocumentStore,
    private readonly onProgress?: (event: CloudProgressEvent) => void,
    registry?: CloudProviderRegistry,
  ) {
    this.pendingDeletes = new PendingDeletes(documents);
    this.registry =
      registry ?? new CloudProviderRegistry().register(daytonaProvider);
  }

  /**
   * Whether Cloud is turned on here: always on a cloud-only host, which has nowhere else to run threads; elsewhere
   * behind the `cloud` feature flag. Off, nothing reaches a cloud provider.
   */
  get enabled(): boolean {
    return Boolean(this.env.cloudOnly) || this.settings.featureFlag('cloud');
  }

  /** Whether every thread on this host runs in the cloud (the cloud server), whatever a draft's placement says. */
  get only(): boolean {
    return Boolean(this.env.cloudOnly);
  }

  /** Whether bots work in the sandbox as workspace threads do, not in a folder on this host. */
  get holdsBots(): boolean {
    return Boolean(this.env.sandboxOnly);
  }

  /** The bot whose place this workspace is, when the sandbox holds it. */
  private boxedBot(workspaceId: string | undefined): string | undefined {
    return this.holdsBots && workspaceId
      ? this.store.workspace(workspaceId)?.botId
      : undefined;
  }

  /** Whether threads can run in the cloud here: Cloud is on and set up (see `setupProblem`). */
  get available(): boolean {
    return this.setupProblem() === null;
  }

  /**
   * Why cloud threads can't run here yet, or null when they can. Every cloud project is a git repository cloned onto
   * a Daytona machine, so both are needed before anything starts: a Daytona API key (or the provider a test gives),
   * and a GitHub token, without which private repositories fail to clone and nothing can be pushed.
   */
  setupProblem(workspaceId?: string): string | null {
    if (!this.enabled) return new CloudOffError().message;
    // A bot's place in the sandbox is an empty folder there: nothing is cloned or pushed, so it needs no token.
    if (this.boxedBot(workspaceId)) return null;
    const machines = Boolean(this.env.cloudProvider || this.settings.daytona);
    const token = Boolean(this.settings.gitToken);
    if (!machines && !token)
      return this.env.cloudOnly
        ? 'Cloud sandboxes are not configured on this server yet, and your account needs a GitHub token.'
        : 'Cloud threads need a cloud sandbox provider and a GitHub token. Add both in Settings → Cloud.';
    if (!machines)
      return this.env.cloudOnly
        ? 'Cloud sandboxes are not configured on this server yet.'
        : 'Cloud threads need a cloud sandbox provider. Add one in Settings → Cloud.';
    if (!token)
      return 'Cloud threads need a GitHub token to clone and push your repositories. Add one in Settings → Cloud.';

    return null;
  }

  /** Throws the setup problem, for every path that's about to clone, run or push on a machine. */
  private requireSetup(workspaceId?: string): void {
    const problem = this.setupProblem(workspaceId);
    if (problem) throw new CloudSetupError(problem);
  }

  /** The provider, with its deletes recorded until done (`retryDeletes`). */
  provider(): CloudProvider {
    return this.tracked(this.baseProvider());
  }

  /** Made again when the settings behind it change; open machines are dropped with the old one. */
  private baseProvider(): CloudProvider {
    if (!this.enabled) throw new CloudOffError();
    if (this.env.cloudProvider) return this.env.cloudProvider;
    const conn = this.settings.daytona;
    if (!conn)
      throw new Error(
        this.env.cloudOnly
          ? 'Cloud sandboxes are not configured on this server yet.'
          : 'Cloud sandboxes need a provider key. Add one in Settings.',
      );
    const key = `daytona\n${conn.apiKey}\n${conn.apiUrl ?? ''}`;

    if (key !== this.providerKey || !this.cached) {
      this.providerKey = key;
      this.cached = this.registry.create('daytona', {
        apiKey: conn.apiKey,
        apiUrl: conn.apiUrl,
      });

      this.machines.clear();
      this.boxes.clear();
    }

    return this.cached;
  }

  private workspaceProvider(workspaceId: string): CloudProvider {
    const provider = this.baseProvider();

    return this.tracked(
      provider.forWorkspace?.(workspaceId) ?? provider,
      workspaceId,
    );
  }

  /** `provider`, recording each box it's asked to delete until the delete has happened. */
  private tracked(
    provider: CloudProvider,
    workspaceId?: string,
  ): CloudProvider {
    return {
      ...provider,
      delete: async boxId => {
        await this.pendingDeletes.add({boxId, workspaceId});
        await provider.delete(boxId);
        await this.pendingDeletes.remove({boxId, workspaceId});
      },
    };
  }

  /**
   * Runs `remove` with the box recorded before anything is waited for: its owner has let go of the id, so a quit would
   * lose it. Retries leave it alone until `remove` settles.
   */
  private async recorded(
    entry: PendingDelete | undefined,
    remove: () => Promise<void>,
  ): Promise<void> {
    if (!entry) return remove();
    void this.pendingDeletes.add(entry);
    this.underWay.add(entry.boxId);

    try {
      await remove();
    } finally {
      this.underWay.delete(entry.boxId);
    }
  }

  /** Tries again the deletes that failed, or that a quit cut off. Each stays recorded until it has happened. */
  async retryDeletes(): Promise<void> {
    if (!this.enabled || !(this.env.cloudProvider || this.settings.daytona))
      return;

    for (const {boxId, workspaceId} of await this.pendingDeletes.list()) {
      if (this.underWay.has(boxId)) continue;

      try {
        // Where a workspace's boxes share a disk, deleting an old one once it has a new one would take the new one's
        // files.
        if (
          workspaceId &&
          this.baseProvider().forWorkspace &&
          (this.machines.has(workspaceId) ||
            this.store.workspace(workspaceId)?.cloud?.boxId)
        )
          continue;

        const provider = workspaceId
          ? this.workspaceProvider(workspaceId)
          : this.provider();

        await provider.delete(boxId);
      } catch (err) {
        console.warn(
          `Couldn't delete cloud box ${boxId}; will try again:`,
          err,
        );
      }
    }
  }

  /**
   * For a thread's own box, from before workspace machines. A sandbox box keeps folders by id, so it gets one by the
   * thread's: without it they'd share one, and deleting one thread would delete them all.
   */
  private threadProvider(threadId: string): CloudProvider {
    return this.env.sandboxOnly
      ? this.workspaceProvider(threadId)
      : this.provider();
  }

  /** The project's machine, made or woken on first use. */
  machine(workspaceId: string): CloudSandbox {
    this.requireSetup(workspaceId);
    const provider = this.workspaceProvider(workspaceId);
    const known = this.machines.get(workspaceId);
    if (known) return known;
    const project = this.requireProject(workspaceId);
    const repos = this.requireRepos(project);
    const machine: CloudSandbox = new CloudSandbox({
      provider,
      repos,
      boxId: project.cloud?.boxId,
      gitToken: () => this.settings.gitToken,
      labels: {
        app: 'rokura',
        project: workspaceId,
        ...(this.env.accountId ? {account: this.env.accountId} : {}),
      },
      size: project.machineSize ?? this.settings.machineSize,
      worktrees: () => this.cloudWorktrees(workspaceId, machine),
      files: (): Promise<MachineFile[]> =>
        this.secretFiles(workspaceId, machine),
      onBox: id => {
        const existing = this.store.workspace(workspaceId)?.cloud;
        const isRunningSetup =
          existing?.state === 'setting-up' && Boolean(existing.setupThreadId);

        this.store.updateCloud(workspaceId, {
          boxId: id,
          ...(isRunningSetup ? {} : {state: 'ready'}),
        });

        this.syncCloudWorktreePaths(workspaceId, machine);
      },
      onProgress: progress => {
        if (progress) this.activeProgress.set(workspaceId, progress);
        else this.activeProgress.delete(workspaceId);

        const targets = new Set(this.listeners.get(workspaceId) ?? []);
        const activeThread = this.store.activeThreadId;

        if (
          activeThread &&
          this.store.activeWorkspaceId === workspaceId &&
          (this.env.cloudOnly || this.store.placement(activeThread) === 'cloud')
        ) {
          targets.add(activeThread);
        }

        for (const t of targets) this.emitProgress(t, progress);
      },
    });

    this.syncCloudWorktreePaths(workspaceId, machine);
    this.machines.set(workspaceId, machine);

    return machine;
  }

  /** Git on the project's machine, and Cloud's own checkouts on it (the roots worktrees are made from). */
  git(workspaceId: string): {g: Git; roots: string[]; worktreesDir: string} {
    const machine = this.machine(workspaceId);

    return {
      g: new Git(machine.git),
      roots: machine.checkouts.map(m => m.path),
      worktreesDir: machine.worktreesDir,
    };
  }

  /**
   * A thread's sandbox: the project's machine, in a cloud worktree's folders when the thread works in one. For a blank
   * thread (null) it's the same, but nothing starts until it's used.
   */
  sandbox(workspaceId: string, threadId: string | null): CloudSandbox {
    const meta = threadId ? this.store.thread(threadId) : undefined;
    if (threadId && meta?.cloudBoxId && !meta.worktreeId)
      return this.legacyBox(workspaceId, threadId, meta.cloudBoxId);
    const machine = this.machine(workspaceId);

    if (threadId) {
      const set = this.listeners.get(workspaceId) ?? new Set();
      set.add(threadId);
      this.listeners.set(workspaceId, set);
      const current = this.activeProgress.get(workspaceId);
      if (current) this.emitProgress(threadId, current);
    }

    const worktree = this.store.worktreeOf(workspaceId, threadId);
    if (!worktree) return machine.view(machine.checkouts);
    if (worktree.placement !== 'cloud')
      throw new Error(
        'This worktree is on this computer. Send it to the cloud to run cloud threads in it.',
      );

    return machine.view(worktreeMounts(worktree, machine));
  }

  /**
   * A checkout on the project's machine, for a terminal: Cloud's own checkout (null) or a cloud worktree. Its folders
   * are where shells start, by the machine's paths.
   */
  place(workspaceId: string, worktreeId: string | null): CloudSandbox {
    const machine = this.machine(workspaceId);
    if (!worktreeId) return machine;
    const worktree = this.store.workspaceRepo.worktree(workspaceId, worktreeId);
    if (!worktree) throw new WorktreeNotFoundError();
    if (worktree.placement !== 'cloud')
      throw new Error('This worktree is on this computer, not in the cloud.');

    return machine.view(worktreeMounts(worktree, machine));
  }

  /** The GitHub token git in a cloud terminal signs in with, read each time it's asked for. */
  get gitToken(): string | undefined {
    return this.settings.gitToken;
  }

  /** The repositories a cloud thread works in, with git run on its machine. Scratch folders without `.git` are skipped. */
  async repos(workspaceId: string, threadId: string): Promise<LiveRepo[]> {
    const meta = this.store.thread(threadId);
    // Nothing to snapshot until the machine (or the thread's own box) exists.
    if (!meta?.cloudBoxId && !this.store.workspace(workspaceId)?.cloud?.boxId)
      return [];
    const box = this.sandbox(workspaceId, threadId);
    const gitMounts = (
      await Promise.all(
        box.mounts.map(async m =>
          (await box.git.exists(posix.join(m.path, '.git'))) ? m : null,
        ),
      )
    ).filter((m): m is (typeof box.mounts)[number] => m !== null);

    return Promise.all(
      gitMounts.map(async m => ({
        ...(await repoKey(m.path, box.git)),
        dir: m.path,
        host: box.git,
      })),
    );
  }

  /** A URL reaching a port on the project's machine. */
  async previewUrl(workspaceId: string, port: number): Promise<string> {
    const provider = this.workspaceProvider(workspaceId);
    if (!provider.previewUrl)
      throw new Error("This cloud provider can't forward ports.");
    const id = await this.machine(workspaceId).ready();

    return provider.previewUrl(id, port);
  }

  /** Stops every open machine; they're woken again on their next command. */
  async stopAll(): Promise<void> {
    await Promise.allSettled(
      [...this.machines.values(), ...this.boxes.values()].map(b => b.stop()),
    );
  }

  /** Deletes a thread's own box, for threads from before project machines; the project's machine stays. */
  async destroy(threadId: string, boxId: string | undefined): Promise<void> {
    const meta = this.store.thread(threadId);
    if (meta?.worktreeId) return;
    const box = this.boxes.get(threadId);
    this.boxes.delete(threadId);
    const id = box?.box ?? boxId;

    // In a sandbox box the folder goes by the thread's id, so a retry needs that too.
    const entry = id
      ? {boxId: id, ...(this.env.sandboxOnly && {workspaceId: threadId})}
      : undefined;

    await this.recorded(entry, async () => {
      if (box) return box.destroy();
      if (boxId) await this.threadProvider(threadId).delete(boxId);
    });
  }

  /** Deletes the project's machine and everything on it. */
  async destroyMachine(workspaceId: string, boxId?: string): Promise<void> {
    const machine = this.machines.get(workspaceId);
    this.machines.delete(workspaceId);
    this.listeners.delete(workspaceId);
    this.activeProgress.delete(workspaceId);
    const id = machine?.box ?? boxId;

    await this.recorded(id ? {boxId: id, workspaceId} : undefined, async () => {
      if (machine) return machine.destroy();
      if (boxId) await this.workspaceProvider(workspaceId).delete(boxId);
    });
  }

  /**
   * Rewrites stored cloud worktree `repoRoot` and `path` to match the current provider's `workdir` (e.g. if a project
   * moved from the Docker local-boxes stand-in `/data/accounts/...` to Daytona `/home/daytona/workspace`).
   */
  private syncCloudWorktreePaths(
    workspaceId: string,
    machine: CloudSandbox,
  ): void {
    const project = this.store.workspace(workspaceId);
    if (!project?.worktrees?.length) return;

    for (const w of project.worktrees) {
      if (w.placement !== 'cloud') continue;
      let changed = false;
      const next = w.repos.map(r => {
        const repoName = posix.basename(r.repoRoot);
        const repoRoot =
          machine.checkouts.find(c => c.name === repoName)?.path ?? r.repoRoot;

        const path = cloudWorktreePath(machine, w.id, repoName);
        if (repoRoot === r.repoRoot && path === r.path) return r;
        changed = true;

        return {...r, repoRoot, path};
      });

      if (changed) this.store.updateWorktreeRepos(workspaceId, w.id, next);
    }
  }

  /**
   * Cloud worktrees saved for this project, normalised onto the current provider's `worktreesDir` so a provider change
   * (e.g. local stand-in → Daytona) or replaced box still restores them at the paths `worktreeMounts` uses.
   */
  private cloudWorktrees(
    workspaceId: string,
    machine: CloudSandbox,
  ): CloudWorktree[] {
    const project = this.store.workspace(workspaceId);
    if (!project) return [];

    return (project.worktrees ?? [])
      .filter(w => w.placement === 'cloud')
      .flatMap(w =>
        w.repos.map(r => {
          const repoName = posix.basename(r.repoRoot);

          return {
            repoName,
            path: cloudWorktreePath(machine, w.id, repoName),
            branch: r.branch,
            baseBranch: r.baseBranch,
          };
        }),
      );
  }

  /**
   * The project's chosen secret files, read from this computer now, and where each goes on the machine: Cloud's
   * checkout and every cloud worktree get the project-relative ones; `~/` ones go to the machine's home.
   */
  private async secretFiles(
    workspaceId: string,
    machine: CloudSandbox,
  ): Promise<MachineFile[]> {
    // Cloud-only hosts never read files from the server's own filesystem or home directory.
    if (this.env.cloudOnly) return [];
    const project = this.store.workspace(workspaceId);
    const chosen = project?.cloud?.secretFiles ?? [];
    if (!project || chosen.length === 0) return [];
    const folder = project.sources.find(s => s.kind === 'folder')?.path;
    const checkout = machine.checkouts[0]?.path;
    const places = [
      ...(checkout ? [checkout] : []),
      ...(project.worktrees ?? [])
        .filter(w => w.placement === 'cloud')
        .flatMap(w =>
          w.repos[0]
            ? [
                cloudWorktreePath(
                  machine,
                  w.id,
                  posix.basename(w.repos[0].repoRoot),
                ),
              ]
            : [],
        ),
    ];

    const home = posix.dirname(this.workspaceProvider(workspaceId).workdir);
    const out: MachineFile[] = [];

    for (const rel of chosen) {
      const fromHome = rel.startsWith('~/');
      const local = fromHome
        ? join(homedir(), rel.slice(2))
        : folder
          ? resolve(folder, rel)
          : null;

      if (!local) continue;
      const data = await readFile(local, 'utf8').catch(() => null);

      if (data === null) {
        console.warn(`Secret file ${rel} isn't on this computer; skipped.`);
        continue;
      }

      if (fromHome) out.push({abs: posix.join(home, rel.slice(2)), data});
      else for (const p of places) out.push({abs: posix.join(p, rel), data});
    }

    return out;
  }

  private legacyBox(
    workspaceId: string,
    threadId: string,
    boxId: string,
  ): CloudSandbox {
    this.requireSetup(workspaceId);
    const known = this.boxes.get(threadId);
    if (known) return known;
    const box = new CloudSandbox({
      provider: this.threadProvider(threadId),
      repos: this.requireRepos(this.requireProject(workspaceId)),
      branch: cloudBranch(threadId),
      boxId,
      gitToken: () => this.settings.gitToken,
      labels: {app: 'rokura', thread: threadId},
      onBox: id => this.store.updateThread(threadId, {cloudBoxId: id}),
      onProgress: progress => this.emitProgress(threadId, progress),
    });

    this.boxes.set(threadId, box);

    return box;
  }

  private emitProgress(threadId: string, progress: CloudProgress | null): void {
    if (!this.onProgress) return;

    if (!progress) {
      this.onProgress({threadId, message: ''});

      return;
    }

    this.onProgress({
      threadId,
      message: progress.message,
      stage: progress.stage,
      ...(progress.detail && {detail: progress.detail}),
      ...(progress.step !== undefined && {step: progress.step}),
      ...(progress.totalSteps !== undefined && {
        totalSteps: progress.totalSteps,
      }),
    });
  }

  private requireProject(workspaceId: string): StoredWorkspace {
    const project = this.store.workspace(workspaceId);
    if (!project) throw new ProjectNotFoundError();

    return project;
  }

  private requireRepos(project: StoredWorkspace): CloudRepo[] {
    const botId = this.boxedBot(project.id);
    // A bot's own folder, named as on this host. `cloudRepos` would ask git about the server's folder of that name.
    const repos = botId
      ? [{name: botId, origin: async () => null}]
      : cloudRepos(project);
    if (repos.length === 0)
      throw new Error(
        'Add at least one folder or repository to run cloud threads.',
      );

    return repos;
  }
}

/** Canonical path of a cloud worktree's repo folder on the current machine. */
function cloudWorktreePath(
  machine: CloudSandbox,
  worktreeId: string,
  repoName: string,
): string {
  return posix.join(machine.worktreesDir, worktreeId, repoName);
}

/** A cloud worktree's folders on the machine, named like the project's folders so paths read the same. */
function worktreeMounts(
  worktree: StoredWorktree,
  machine: CloudSandbox,
): {name: string; path: string}[] {
  return worktree.repos.map(r => {
    const name = posix.basename(r.repoRoot);

    return {
      name,
      path: cloudWorktreePath(machine, worktree.id, name),
    };
  });
}

/**
 * Where each of a project's workspace folders comes from on a cloud machine: a folder's `origin` remote (looked up
 * when the box is set up, at the branch the folder is on when the remote has it), a repository source's URL, or `null`
 * for a non-git folder (like Personal), which becomes an empty persistent folder on the machine.
 */
export function cloudRepos(project: StoredWorkspace): CloudRepo[] {
  return project.sources.flatMap((s): CloudRepo[] => {
    if (s.kind === 'repo')
      return [
        {
          name: s.name,
          origin: async () => ({url: s.url, ...(s.branch && {ref: s.branch})}),
        },
      ];

    return [
      {
        name: s.name,
        origin: () => folderOrigin(s.path, s.repo),
      },
    ];
  });
}

async function folderOrigin(
  dir: string,
  repo?: {remote: string | null; defaultBranch: string | null},
): Promise<CloudOrigin | null> {
  if (dir) {
    const run = (args: string[]) =>
      git(dir, args).then(
        out => out.trim(),
        () => '',
      );

    const url = await run(['remote', 'get-url', 'origin']);

    if (url) {
      const branch = await run(['rev-parse', '--abbrev-ref', 'HEAD']);
      const onRemote =
        branch &&
        branch !== 'HEAD' &&
        (await run(['ls-remote', '--heads', 'origin', branch]));

      return {url, ...(onRemote && {ref: branch})};
    }
  }

  // On a cloud host, synced folder sources have no local path - fall back to their recorded repo identity.
  if (repo?.remote) {
    const url = /^https?:\/\/|^git@/i.test(repo.remote)
      ? repo.remote
      : `https://${repo.remote}.git`;

    return {url, ...(repo.defaultBranch && {ref: repo.defaultBranch})};
  }

  // Plain folders without a git remote (e.g. Personal) become empty persistent scratch folders on the cloud machine.
  return null;
}
