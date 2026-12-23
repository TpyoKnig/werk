import {
  agentTools,
  appTools,
  askUserTools,
  fail,
  harnessTools,
  memoryTools,
  mergeProviders,
  skillsForSession,
  subagentLimits,
  threadAppTool,
  worktreeAppTool,
  type SubagentModelRequest,
  type Tool,
  type ToolNamespace,
  type ToolProvider,
} from '@n8n-werk/core';
import {mcpAppTool} from '@n8n-werk/mcp';
import {APP_TOOLS} from '@n8n-werk/protocol';

import type {AppContext} from '../app-context';
import {boardToolProvider} from '../board/board-tool';
import {botGuidance} from '../bots/bot-guidance';
import {botHandoffTools} from '../bots/bot-handoff';
import {botSettingsTools} from '../bots/bot-settings-tool';
import {browserTools} from '../browser';
import {codeGuideTools} from '../canvas/code-guide';
import {commentTools} from '../canvas/comment-tools';
import {pageTools} from '../canvas/page';
import {viewTools} from '../canvas/view-tools';
import {sandboxBrowser} from '../cloud/sandbox-browser';
import {isPgStorage} from '../data/pg/pg-storage';
import {projectOrchestratorContext} from '../issues/orchestrator-context';
import {orchestratorMemoryTools} from '../issues/orchestrator-memory';
import {projectBriefTools} from '../issues/project-brief';
import {isProjectMember, orchestratorGroup} from '../issues/project-members';
import {projectsEnabled, requireProjects} from '../issues/projects-flag';
import {
  memoryOn,
  projectMemoryScopes,
  staleGroupProposal,
  threadMemoryScopes,
} from '../memory/long-term-memory';
import {
  MEMORY_SQL_GUIDANCE,
  memoryScriptNamespace,
  memorySqlTool,
  SCRIPT_MEMORY_GUIDANCE,
} from '../memory/memory-sql-tool';
import {searchThreads} from '../memory/thread-search';
import {modAppTool} from '../mods/mod-tool';
import {
  projectSkillsAllowed,
  reviewSubagentsAllowed,
  slotRunnerTools,
} from '../pr-review/pr-roles';
import {resolveRequestedSubagentModel, resolveSubagentModel} from '../runtime';
import {scratchpadTools} from '../scratchpad/scratchpad-tool';
import type {ThreadRegistry} from '../threads/thread-registry';
import {threadStarterHost} from '../threads/thread-starter';
import {threadWorktreeHost} from '../worktrees/thread-move';
import {threadProjectHost} from '../worktrees/thread-project';
import {saveBot, usableApps} from './bots';
import {toModBotInfo} from './mods';

type ExtraTools = ConstructorParameters<typeof ThreadRegistry>[0]['extraTools'];

/**
 * In place of `ask_user` for a thread nobody answers (`loop -p`): the base prompt says to ask when a request is
 * ambiguous, and here there is no one to ask.
 */
const UNATTENDED: ToolProvider = {
  tools: {},
  sections: [
    {
      slot: 'ask',
      title: 'Working unattended',
      body: `This run is headless: nobody reads questions or answers them until it ends, so there is no user to ask.
- When something is ambiguous, choose the reading that best fits the literal text of the task and the data you were given, and carry on. Don't stop to ask, and don't leave the choice open.
- Follow the task's stated rules, names, formats and paths exactly, even where another choice seems more sensible. Keep identifiers in exactly the shape the task or its examples show.
- Before you finish, go back through the task text line by line and check every stated requirement and constraint against what you actually produced: run it, read the output files, and fix whatever doesn't match.
- If you notice a rule or check your answer might break, fix the answer so it no longer breaks it before you finish. Listing it as a caveat, weak point or open question doesn't count as handling it.
- Finish the work in this run. Don't end with a plan, a question, or a note about what you're unsure of in place of resolving it.`,
    },
  ],
};

/**
 * What a project Orchestrator does NOT get of a normal thread's tools. It is built by the same code as any thread
 * (`sessionTools`), so a tool added there reaches it unless it is named here. It reads what a thread reads (files,
 * commands, memory, past threads), and the one hard limit is elsewhere: its sandbox is read-only (`orchestratorSandbox`
 * in runtime.ts) and it has no edit tools (thread-registry.ts), so it writes in no checkout. That it coordinates
 * rather than does the work itself is its role text, not code.
 */
export const ORCHESTRATOR_DENIED = {
  /** Writing learned skills: it changes no code, so it has none of its own to learn. */
  tools: ['skill'],
  /**
   * Setup of the app and the workspace; and the board, which takes any workspace or thread id and so could start,
   * move and remove threads outside the project.
   */
  werk: [
    APP_TOOLS.settings,
    APP_TOOLS.project,
    APP_TOOLS.bot,
    APP_TOOLS.board,
    'werk_mods',
  ],
  /** Of werk_threads, the actions that change a thread: on another thread, only one in its own project. */
  projectThreadActions: [
    'message',
    'update',
    'queue_update',
    'queue_remove',
    'schedule',
    'unschedule',
  ],
  /** Of werk_mcp, every action but these is refused. */
  mcpActions: ['status', 'sign_in', 'events', 'follow', 'follows', 'unfollow'],
  /**
   * What those actions may put before the user. Looking at a server can turn into a card that trusts a repository's
   * MCP config or re-saves a broken server: both are setup, so they are refused whatever action asked.
   */
  mcpProposals: ['mcp.signIn', 'mcp.follow', 'mcp.unfollow'],
  /** Of werk_worktree, the actions that move the calling thread into a checkout: it has none of its own. */
  worktreeActions: ['create', 'switch'],
} as const;

/** The host's own catalog namespaces, which no MCP server of the same name may replace for an Orchestrator. */
const HOST_NAMESPACES = /^(werk|mem)$/i;

/** A tool that refuses a call its `allow` gives a reason against, before approval or anything else. */
function refusing(
  tool: Tool,
  description: string,
  allow: (input: {action: string; thread?: string}) => string | undefined,
): Tool {
  const {parse} = tool.spec;

  return {
    ...tool,
    spec: {
      ...tool.spec,
      description,
      parse(raw) {
        const result = parse(raw);
        if (!result.ok) return result;
        const error = allow(result.input as {action: string; thread?: string});

        return error ? {ok: false, error} : result;
      },
    },
  };
}

/**
 * The regular thread tool with its approval flow. It reads threads across the workspace as any thread does, and
 * changes another thread only when that one is in its own project.
 */
function orchestratorThreadTool(ctx: AppContext, threadId: string): Tool {
  const host = threadStarterHost(ctx, threadId);
  const tool = threadAppTool(host);
  const changes: readonly string[] = ORCHESTRATOR_DENIED.projectThreadActions;

  const inProject = (id: string, archivedToo: boolean) => {
    const live = orchestratorGroup(ctx, threadId);
    const t = ctx.store.thread(id);

    return Boolean(
      live &&
      t &&
      isProjectMember(ctx, archivedToo ? {...t, archivedAt: undefined} : t, {
        projectId: live.project.id,
        groupId: live.group.id,
        worktreeIds: new Set(live.group.worktreeIds),
      }),
    );
  };

  return refusing(
    tool,
    `${tool.spec.description}\nOn another thread, message, update, queue_update, queue_remove, schedule and unschedule work only when that thread is in this project; on this conversation itself (leave thread out) they work as for any thread.`,
    ({action, thread}) => {
      if (!host.orchestration?.())
        return 'This project orchestrator is no longer active.';
      const target = thread?.trim();
      if (!changes.includes(action) || !target || target === threadId) return;

      // An update may be what brings an archived thread of the project back.
      return inProject(target, action === 'update')
        ? undefined
        : `Thread ${target} is not in this project, so a project orchestrator cannot ${action} it. Check the id against the project status, or ask the user to do it.`;
    },
  );
}

/** Checking a server, signing in again and following its events, but no change to the app's MCP setup. */
function orchestratorMcpTool(tool: Tool): Tool {
  const allowed: readonly string[] = ORCHESTRATOR_DENIED.mcpActions;
  const proposals: readonly string[] = ORCHESTRATOR_DENIED.mcpProposals;
  const {approval} = tool.policy;
  // The calls whose card would be a setup change: no card is shown, and the call answers with why.
  const setup = new WeakSet<object>();

  const limited: Tool = {
    ...tool,
    policy: {
      ...tool.policy,
      ...(approval && {
        async approval(input, ctx) {
          const gate = await approval(input, ctx);
          if (
            gate?.action.kind !== 'app' ||
            gate.action.proposal.domain !== 'mcp' ||
            proposals.includes(gate.action.proposal.request.type)
          )
            return gate;
          setup.add(input as object);

          return null;
        },
      }),
    },
    run: async (input, ctx) =>
      setup.has(input as object)
        ? fail(
            'This server needs its setup changed first (a repository MCP config to trust, or a server to fix), and a project orchestrator cannot start that. Tell the user to do it in Settings or in a regular thread.',
          )
        : tool.run(input, ctx),
  };

  return refusing(
    limited,
    `${tool.spec.description}\nProject orchestrator: only ${allowed.join(', ')} are available here. Adding, changing or removing servers is done in a regular thread or in Settings.`,
    ({action}) =>
      allowed.includes(action)
        ? undefined
        : `Only ${allowed.join(', ')} are available to a project orchestrator. Server setup is changed in a regular thread or in Settings.`,
  );
}

/**
 * Looking at the workspace's worktrees, and bringing an existing one into the project or letting one go, approved as
 * any thread's worktree move is. No checkout of its own to create or switch to.
 */
function orchestratorWorktreeTool(ctx: AppContext, threadId: string): Tool {
  const denied: readonly string[] = ORCHESTRATOR_DENIED.worktreeActions;
  const {orchestration} = threadStarterHost(ctx, threadId);
  const tool = worktreeAppTool(threadWorktreeHost(ctx, threadId), {
    projects: true,
    // Read on each call, so a change applies at once.
    autoApprove: () => ctx.settings.autoWorktrees,
  });

  return refusing(
    tool,
    "Shows the workspace's projects and worktrees, and moves a whole existing worktree into this project or out of it.\n- show: every project and worktree in this workspace, with ids, branches and memberships. Runs right away.\n- move_to_project: with worktree (its name, branch or id, as show lists them) and to (a project name or id in this workspace, or 'default' for No project). One side of the move must be this project. Only project membership changes: no Git, file or thread moves. Shown to the user as a card, unless they chose to allow worktree moves without asking.\ncreate and switch are not available: they move the calling thread into a checkout, and a project orchestrator has none. To start work in a new worktree, start a child thread with werk_threads and a branch.",
    ({action}) => {
      if (!orchestration?.())
        return 'This project orchestrator is no longer active.';

      return denied.includes(action)
        ? `${action} moves the calling thread into a checkout, and a project orchestrator has none. Use show and move_to_project here; for work in a new worktree, start a child thread with werk_threads and a branch.`
        : undefined;
    },
  );
}

/** Applies `ORCHESTRATOR_DENIED` to the app's own tools, before anything (the catalog, scripts) is given them. */
function withoutDeniedApp(
  provider: ToolProvider,
  ctx: AppContext,
  threadId: string,
): ToolProvider {
  const setup: readonly string[] = ORCHESTRATOR_DENIED.werk;

  return {
    ...provider,
    deferred: (provider.deferred ?? []).map(ns => {
      if (ns.name !== 'werk') return ns;
      const tools = Object.fromEntries(
        Object.entries(ns.tools).filter(([name]) => !setup.includes(name)),
      );

      tools[APP_TOOLS.thread] = orchestratorThreadTool(ctx, threadId);
      tools[APP_TOOLS.worktree] = orchestratorWorktreeTool(ctx, threadId);
      const mcp = tools[APP_TOOLS.mcp];
      if (mcp) tools[APP_TOOLS.mcp] = orchestratorMcpTool(mcp);

      return {...ns, tools};
    }),
  };
}

/**
 * Applies `ORCHESTRATOR_DENIED` to the tools offered by name. Without a folder on this computer the core file and
 * command tools go too: its sandbox would refuse every one.
 */
function withoutDenied(
  provider: ToolProvider,
  checkout: boolean,
): ToolProvider {
  const names: readonly string[] = ORCHESTRATOR_DENIED.tools;

  return {
    ...provider,
    ...(!checkout && {omitBuiltins: true}),
    tools: Object.fromEntries(
      Object.entries(provider.tools).filter(([name]) => !names.includes(name)),
    ),
  };
}

/** The connected services without any that took the name of one of the host's own namespaces. */
function withoutHostNamespaces(mcp: ToolProvider): ToolProvider {
  const others = (list: readonly ToolNamespace[]) =>
    list.filter(ns => !HOST_NAMESPACES.test(ns.name));

  const {liveDeferred} = mcp;

  return {
    ...mcp,
    ...(mcp.deferred && {deferred: others(mcp.deferred)}),
    ...(liveDeferred && {liveDeferred: () => others(liveDeferred())}),
  };
}

/** What only an Orchestrator has: saving what the user decides to its project's memory, and the project's status in its context. */
function orchestratorProject(ctx: AppContext, threadId: string): ToolProvider {
  return mergeProviders(orchestratorMemoryTools(ctx, threadId), {
    tools: {},
    sections: [
      {
        slot: 'app',
        title: 'Project status',
        own: true,
        refreshContext: () => projectOrchestratorContext(ctx, threadId),
      },
    ],
  });
}

/**
 * The tools a thread's session gets beyond the core ones: skills, MCP servers, memory, subagents, pages, the browser
 * and the app's own (settings, worktrees, other threads).
 */
export function sessionTools(ctx: AppContext): ExtraTools {
  const {store, settings, env} = ctx;

  return async (projectId, threadId, sessionSandbox, opts) => {
    // A project's Orchestrator gets what any thread gets, less ORCHESTRATOR_DENIED: each `!orchestrator` below leaves
    // out one entry of that list or something that writes a checkout, and nothing but orchestratorProject is offered
    // to it by name.
    const orchestrator = Boolean(store.thread(threadId)?.orchestratorGroupId);
    if (orchestrator) requireProjects(ctx);

    // An agent review reads, runs and reports findings; it has nobody to ask and nothing to show, and keeps no memory.
    const reviewer = !!store.thread(threadId)?.reviewOf;

    const project = ctx.mcpProject(projectId, threadId) ?? {
      id: projectId,
      dirs: [],
    };

    // Cloud checkouts are not host folders, so repository MCP config is local-only.
    const mcpProject = ctx.isCloudThread(threadId) ? undefined : project;

    // Every session is rebuilt, so they pick up the changed tools with their next message. Global MCP servers are shared by
    // every project.
    const onChanged = () => ctx.threads.invalidateAll();

    const headless = Boolean(env.ephemeral || env.reviewProfile);
    const readOnlyHeadless =
      Boolean(env.reviewProfile) ||
      (headless &&
        (store.thread(threadId)?.policy ?? settings.policy) === 'read-only');

    // An Orchestrator writes no code, so it has no skills of its own to learn.
    const learned =
      reviewer || headless || orchestrator
        ? undefined
        : ctx.learnedFor(projectId);

    // Use the same home as the Linux sandbox's global skill discovery.
    const home = process.platform === 'linux' ? env.homeDir : undefined;

    const skillOptions = {
      projectDirs: project.dirs,
      home: env.globalSkills === false ? null : home,
      appDir: env.appSkillsDir,
      extraSkills: env.extraSkills,
      // A reviewer may read skills but not write learned ones.
      learned: learned && {store: learned, threadId},
      sandbox: ctx.isCloudThread(threadId) ? sessionSandbox : undefined,
      callbacks: {
        onUsed: (scope: string) =>
          ctx.telemetry.track('skill_used', {
            kind:
              scope === 'app'
                ? 'built-in'
                : scope === 'learned' || scope === 'mcp' || scope === 'runner'
                  ? scope
                  : 'project',
          }),
        onChanged: (action: 'create' | 'update') =>
          ctx.telemetry.track(
            action === 'create' ? 'skill_created' : 'skill_updated',
            {source: 'agent'},
          ),
      },
      remote: reviewer
        ? undefined
        : ctx.mcp.skillsForSession(
            store.thread(threadId)?.mcpServers,
            mcpProject,
          ),
      extraGlobalRoots: () => ctx.skillSources.extraRoots(),
      excludeAppSkills: settings.featureFlag('mods')
        ? undefined
        : ['mod-author'],
    };

    const follows =
      !headless && !reviewer && env.appTools !== false
        ? ctx.follows?.forThread(threadId)
        : undefined;

    // Subagents run on the model and effort picked for them, else the thread's, and save their progress with the
    // thread so they can be resumed.
    const runtime = ctx.runtime(projectId, threadId);
    // One sandbox per thread: subagents and pages see the folders the session sees, including after it
    // moves to a worktree mid-turn.
    const sandbox = sessionSandbox ?? runtime.sandbox;
    // An Orchestrator with no folder on this computer (a cloud-only host) has a sandbox that refuses everything.
    const checkout = !orchestrator || sandbox.mounts.length > 0;

    // run_script is built around fs and sh: without a checkout an Orchestrator calls services through the tool
    // catalog instead.
    const scriptMode = settings.featureFlag('scriptMode') && checkout;

    const [services, memory] = await Promise.all([
      // A bot's conversation gets only the apps it was given.
      ctx.mcp.forSession(
        store.thread(threadId)?.mcpServers,
        opts?.noWait ? 0 : undefined,
        follows?.beforeCall ?? ctx.botEvents?.beforeCall(threadId),
        mcpProject,
      ),
      memoryOn(store, projectId) && !reviewer
        ? memoryTools({
            store: ctx.memory,
            threadId,
            scriptMode,
            askFirst: () => settings.memoryAskFirst,
            searchThreads: query =>
              searchThreads(ctx.storage, store, threadId, query),
            onUsage: event => {
              if (event.kind === 'search') {
                ctx.telemetry.track('memory_searched', {
                  action: event.action,
                  scope_kind: event.scopeKind,
                  result_count: event.resultCount,
                  ...(event.threadHitCount !== undefined && {
                    thread_hit_count: event.threadHitCount,
                  }),
                });
              } else {
                ctx.telemetry.track('memory_updated', {
                  action: event.action,
                  source: 'agent',
                  scope_kind: event.scopeKind,
                });
              }
            },
            ...projectMemoryScopes(store, projectId),
            // Asked on every call: the thread or its worktree can move to another named project. An Orchestrator's
            // is the project it runs.
            group: () =>
              threadMemoryScopes(
                store,
                projectId,
                threadId,
                projectsEnabled(ctx),
              ).group,
            isProposalStale: p =>
              Boolean(staleGroupProposal(store, p, projectsEnabled(ctx))),
          })
        : undefined,
    ]);

    const mcp = orchestrator ? withoutHostNamespaces(services) : services;

    const custom = resolveSubagentModel(settings, store.thread(threadId));
    const {
      model,
      modelName,
      effort,
      providerOptions,
      modelHarness,
      contextWindow,
    } = custom ?? runtime;

    // When the agent asks for one subagent on another model, effort or context limit, the rest stays the thread's.
    const chooseModel = (request: SubagentModelRequest) => {
      const thread = store.thread(threadId);
      if (!thread) throw new Error('This thread is gone.');

      return resolveRequestedSubagentModel(settings, thread, request);
    };

    const onSubagentSpawn = ({customModel}: {customModel: boolean}) =>
      ctx.telemetry.track('subagent_spawned', {
        custom_model: customModel || Boolean(custom),
      });

    // An Orchestrator makes no commits.
    const attribution =
      !reviewer && !orchestrator
        ? ctx.commitAttributionFor(threadId)
        : undefined;

    const attributionNotes = attribution ? [attribution.noteSource()] : [];

    const subagents = agentTools({
      model,
      modelName,
      effort,
      providerOptions,
      modelHarness,
      contextWindow,
      chooseModel,
      sandbox,
      services: reviewer ? [] : (mcp.deferred ?? []),
      // A reviewer's subagents read, like it.
      fullAgents: !reviewer && settings.subagentAccess === 'thread',
      ...subagentLimits(settings),
      store: store.agentStore(threadId),
      parentId: threadId,
      onSpawn: onSubagentSpawn,
      onFinish: ({modelName, effort}) =>
        attribution?.recordSubagent(modelName, effort),
    });

    // A PR review's slot runner reports the diagram's data (or that it failed) in place of findings.
    const slotRunner = reviewer ? slotRunnerTools(ctx, threadId) : undefined;
    // A fork's reviewer and the slot runners get no subagents: one would run commands their own tools don't allow.
    const meta = store.thread(threadId);
    const withSubagents =
      !reviewer ||
      (!!meta &&
        reviewSubagentsAllowed(
          meta,
          meta.reviewOf ? store.thread(meta.reviewOf) : undefined,
        ));

    const review = slotRunner ?? (reviewer && ctx.agentReviews.tools(threadId));

    if (review) {
      const s = skillOptions;
      // A PR's checkout could ship a skill that takes the place of the app's: none of its folders' skills are read.
      const ownSkills =
        !meta ||
        projectSkillsAllowed(
          meta,
          meta.reviewOf ? store.thread(meta.reviewOf) : undefined,
        );

      const skills = await skillsForSession(
        ownSkills ? s.projectDirs : [],
        s.home,
        s.appDir,
        s.learned,
        ownSkills ? s.sandbox : undefined,
        s.callbacks,
        undefined,
        s.extraSkills,
        s.extraGlobalRoots,
        s.excludeAppSkills,
      );

      return mergeProviders(
        ...(withSubagents ? [subagents] : []),
        skills,
        review,
      );
    }

    const isBot = Boolean(ctx.bots.ofThread(threadId));
    const boardOn = settings.featureFlag('board');
    const boardTool = boardOn ? boardToolProvider(ctx, threadId) : undefined;
    const botSettings = botSettingsTools({
      maxDepth: () => settings.botTeamMaxDepth,
      self: () => {
        const bot = ctx.bots.ofThread(threadId);
        if (bot) ctx.botEvents?.describe([bot]);

        return bot;
      },
      bots: () => {
        const bots = ctx.bots.all();
        ctx.botEvents?.describe(bots);

        return bots;
      },
      events: id => ctx.threads.cachedEvents(id),
      save: (id, input) => saveBot(ctx, id, input),
      apps: () => usableApps(ctx),
      appEvents: async () =>
        ctx.botEvents?.list(store.thread(threadId)?.mcpServers),
      knownModel: id => !!settings.model(id),
      rebuild: id => ctx.threads.invalidate(id),
      boardEnabled: boardOn,
      // Bots' own places aren't projects a trigger can watch.
      projects: () =>
        store.projects
          .filter(p => !ctx.bots.ofProject(p.id))
          .map(({id, name}) => ({id, name})),
    });

    const orgMemorySqlOpts =
      !headless && memory && isPgStorage(ctx.storage)
        ? {
            sql: ctx.storage.sql,
            accountId: ctx.storage.accountId,
            onQuery: (stats: {
              elapsedMs: number;
              rows: number;
              ok: boolean;
              error?: string;
            }) => {
              if (!stats.ok) {
                console.warn(
                  `[memory-sql] error (${Math.round(stats.elapsedMs)}ms): ${stats.error}`,
                );
              } else {
                ctx.telemetry.track('memory_searched', {
                  action: 'sql',
                  result_count: stats.rows,
                });

                if (stats.elapsedMs > 500) {
                  console.info(
                    `[memory-sql] slow query (${Math.round(stats.elapsedMs)}ms, ${stats.rows} rows)`,
                  );
                }
              }
            },
          }
        : undefined;

    const memNamespace =
      orgMemorySqlOpts && scriptMode
        ? memoryScriptNamespace(
            orgMemorySqlOpts,
            ctx.threads.threadHistoryReader(),
          )
        : undefined;

    // An Orchestrator coordinates through werk_threads wherever it runs.
    const allAppTools: ToolProvider =
      headless || (!orchestrator && (env.appTools === false || !ctx.mcpService))
        ? {tools: {}}
        : appTools({
            ...(ctx.mcpService && {
              mcp: mcpAppTool({
                service: ctx.mcpService,
                project: mcpProject,
                onChanged,
                follows,
              }),
            }),
            // An Orchestrator has no setup of its own to change, and no checkout to move: its werk_worktree is the
            // narrowed one withoutDeniedApp gives it, so the prompt here says nothing about moving this thread.
            ...(!orchestrator && {
              settings: {host: ctx.settingsHost, threadId},
              worktree: threadWorktreeHost(ctx, threadId),
            }),
            // Offering a project change waits on a card, which nobody answers while a bot works through a routine; and a
            // bot's conversation stays in its own place, as an Orchestrator stays in its project.
            ...(!isBot &&
              !orchestrator && {
                project: threadProjectHost(ctx, threadId),
              }),
            threads: threadStarterHost(ctx, threadId),
            ...(settings.featureFlag('mods') &&
              !orchestrator && {
                mods: modAppTool(ctx.mods, {bot: isBot}),
              }),
            ...(!isBot && {
              // Nor the board, which reaches threads in any workspace.
              ...(!orchestrator && {
                bots: botSettings.tools.werk_bots,
                ...(boardTool && {board: boardTool.tools.werk_board}),
              }),
            }),
            // A bot hands long work to a thread, which reports back to it; it starts without a card, since a routine may
            // run while nobody watches, and the thread asks the user itself before anything risky.
            ...(ctx.bots.ofThread(threadId) && {threadsReportBack: true}),
            projects: projectsEnabled(ctx),
            // Read on each call, so a change applies at once.
            autoApprove: {
              worktree: () =>
                settings.autoWorktrees || Boolean(ctx.bots.ofThread(threadId)),
              threads: () =>
                settings.autoThreads || Boolean(ctx.bots.ofThread(threadId)),
            },
          });

    // Narrowed here, not at the end: run_script calls these tools too, and must get the same ones.
    const appProvider = orchestrator
      ? withoutDeniedApp(allAppTools, ctx, threadId)
      : allAppTools;

    // The same subagents, skills, services and script mode the CLI gets (see core's harnessTools).
    const harness = await harnessTools({
      subagents: {
        model,
        modelName,
        effort,
        providerOptions,
        modelHarness,
        contextWindow,
        chooseModel,
        sandbox,
        // A change rebuilds the session, so it applies from the thread's next message. An Orchestrator's subagents
        // read, files and connected services alike: like it, they change no checkout.
        fullAgents:
          !readOnlyHeadless &&
          !orchestrator &&
          settings.subagentAccess === 'thread',
        limits: settings,
        store: store.agentStore(threadId),
        parentId: threadId,
        onSpawn: onSubagentSpawn,
        onFinish: ({modelName, effort}) =>
          attribution?.recordSubagent(modelName, effort),
      },
      skills: skillOptions,
      // The MCP servers this thread has (including any that connect mid-turn); read-only subagents get their read-only tools, full ones all of them.
      services: {
        provider: mcp,
        namespaces: [
          ...(mcp.deferred ?? []),
          ...(memNamespace ? [memNamespace] : []),
        ],
        live: () => [
          ...(mcp.liveDeferred?.() ?? mcp.deferred ?? []),
          ...(memNamespace ? [memNamespace] : []),
        ],
      },
      ...(appProvider.deferred?.length
        ? {scriptNamespaces: appProvider.deferred}
        : {}),
      scriptMode,
    });

    // An ephemeral CLI run has no desktop surfaces or thread-specific Pages folder.
    if (headless) {
      return mergeProviders(
        harness,
        ...(attribution
          ? [{tools: {}, notes: attributionNotes} as ToolProvider]
          : []),
        UNATTENDED,
      );
    }

    const tools = mergeProviders(
      harness,
      ...(attribution
        ? [{tools: {}, notes: attributionNotes} as ToolProvider]
        : []),
      ...(follows ? [follows.guidance] : []),
      store.thread(threadId)?.unattended ? UNATTENDED : askUserTools(),
      botGuidance(
        () => ctx.bots.ofThread(threadId),
        undefined,
        id => store.projects.find(p => p.id === id)?.name,
        () => {
          const self = ctx.bots.ofThread(threadId);
          if (!self) return [];

          return ctx.queue
            .allBotQueues()
            .filter(q => {
              const t = store.thread(q.threadId);

              return (
                t && !t.archivedAt && (!t.privateTo || t.privateTo === self.id)
              );
            })
            .map(q => ({
              threadId: q.threadId,
              threadTitle: store.thread(q.threadId)?.title ?? q.threadId,
              paused: q.paused,
              ...(q.reason ? {reason: q.reason} : {}),
              messages: q.messages,
            }));
        },
        boardOn,
        () => ctx.bots.all(),
        bot =>
          settings.featureFlag('mods')
            ? ctx.mods.botPromptAdditions(toModBotInfo(bot))
            : {sections: [], hasExternalChannel: false},
      ),
      // Only a bot's conversation gets it, from the start: the bots it can ask are looked up as it runs.
      botHandoffTools({
        self: () => ctx.bots.ofThread(threadId),
        bots: () => ctx.bots.all(),
        events: id => ctx.threads.cachedEvents(id),
        queued: id => ctx.queue.list(id).filter(m => !m.steering),
        send: (id, message) => ctx.bots.deliver(id, message),
        onHandoff: action => ctx.telemetry.track('bot_interacted', {action}),
      }),
      // A bot gets werk_bots (and werk_board when the board flag is on) directly; regular threads get them deferred in the werk namespace via appTools below.
      ...(isBot ? [botSettings, ...(boardTool ? [boardTool] : [])] : []),
      ctx.userEdits.guidance(threadId),
      scratchpadTools({
        store: ctx.scratchpad,
        actor: () => {
          const bot = ctx.bots.ofThread(threadId);
          if (bot) return bot.name;
          const title = store.thread(threadId)?.title?.trim();
          if (title && title !== 'New thread') return title;

          return `thread:${threadId.slice(0, 8)}`;
        },
        onUsed: action =>
          ctx.telemetry.track('scratchpad_used', {action, source: 'agent'}),
      }),
      displayTools({
        // A code guide reads the checkout, which an Orchestrator on a cloud-only host doesn't have.
        guide: !checkout
          ? {tools: {}}
          : codeGuideTools({
              threadId,
              threadDir: store.attachmentsDir(threadId),
              designDir: project.dirs[0],
              projectKey: project.id,
              choices: ctx.themeChoices,
              blobs: ctx.storage.blobs,
              deferred: true,
              onShown: () =>
                ctx.telemetry.track('artifact_shown', {
                  kind: 'code_guide',
                  source: 'agent',
                }),
            }),
        view: viewTools({
          deferred: !ctx.bots.ofThread(threadId),
          onShown: () =>
            ctx.telemetry.track('artifact_shown', {
              kind: 'view',
              source: 'agent',
            }),
        }),
        page: pageTools({
          threadId,
          threadDir: store.attachmentsDir(threadId),
          sandbox,
          designDir: project.dirs[0],
          projectKey: project.id,
          choices: ctx.themeChoices,
          inspect: env.desktop?.inspectPage,
          blobs: ctx.storage.blobs,
          // A built page is written into the checkout, which an Orchestrator only reads: its pages are html.
          pagesFolder: !orchestrator,
          deferred: true,
          onShown: kind =>
            ctx.telemetry.track('artifact_shown', {
              kind,
              source: 'agent',
            }),
        }),
        directView: Boolean(ctx.bots.ofThread(threadId)),
      }),
      commentTools({threadDir: store.attachmentsDir(threadId)}),
      ...(env.desktop?.browser
        ? [
            browserTools({
              browser: env.desktop.browser.forThread(threadId),
              threadDir: store.attachmentsDir(threadId),
              onOpen: () =>
                ctx.telemetry.track('browser_opened', {source: 'agent'}),
            }),
          ]
        : ctx.isCloudThread(threadId)
          ? [
              browserTools({
                browser: sandboxBrowser(sandbox, threadId),
                threadDir: store.attachmentsDir(threadId),
                onOpen: () =>
                  ctx.telemetry.track('browser_opened', {source: 'agent'}),
              }),
            ]
          : []),
      appProvider,
      ...(!isBot &&
      !reviewer &&
      (orchestrator || env.appTools !== false) &&
      projectsEnabled(ctx)
        ? [projectBriefTools(ctx, projectId, threadId)]
        : []),
      ...(memory ? [memory] : []),
      ...(orgMemorySqlOpts
        ? memNamespace
          ? [
              {
                tools: {},
                deferred: [memNamespace],
                sections: [
                  {
                    slot: 'memory' as const,
                    title: 'Querying org memory',
                    body: SCRIPT_MEMORY_GUIDANCE,
                  },
                ],
              },
            ]
          : [
              {
                tools: {
                  query_memory: memorySqlTool(orgMemorySqlOpts),
                },
                sections: [
                  {
                    slot: 'memory' as const,
                    title: 'Querying org memory',
                    body: MEMORY_SQL_GUIDANCE,
                  },
                ],
              },
            ]
        : []),
    );

    return orchestrator
      ? mergeProviders(
          withoutDenied(tools, checkout),
          orchestratorProject(ctx, threadId),
        )
      : tools;
  };
}

/** The tool-catalog namespace holding rich display artifacts (pages, code guides, and non-bot views). */
const DISPLAY_NAMESPACE = 'display';

/**
 * Bundles the display tools into the deferred `display` namespace so their large schemas stay out of every turn.
 * On bot threads (`directView: true`), `show_view` stays direct because bots render scannable answers with it on
 * almost every reply.
 */
export function displayTools({
  guide,
  view,
  page,
  directView,
}: {
  guide: ToolProvider;
  view: ToolProvider;
  page: ToolProvider;
  directView: boolean;
}): ToolProvider {
  const deferredTools = {
    ...guide.tools,
    ...(directView ? {} : view.tools),
    ...page.tools,
  };

  // Only what is offered: a thread without a checkout has no code guides.
  const kinds = [
    ...(directView ? [] : ['native info cards (show_view)']),
    'interactive HTML pages and prototypes (show_page)',
    ...(Object.keys(guide.tools).length
      ? ['guided code walkthroughs (show_code_guide)']
      : []),
  ];

  return {
    tools: directView ? {...view.tools} : {},
    deferred: [
      {
        name: DISPLAY_NAMESPACE,
        summary: `Rich display artifacts shown in the chat: ${kinds.length > 2 ? `${kinds.slice(0, -1).join(', ')}, and ${kinds.at(-1)}` : kinds.join(' and ')}`,
        tools: deferredTools,
      },
    ],
    sections: [
      ...(guide.sections ?? []),
      ...(view.sections ?? []),
      ...(page.sections ?? []),
    ],
  };
}
