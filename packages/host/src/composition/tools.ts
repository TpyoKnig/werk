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
  type Tools,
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
import {orchestratorFileTools} from '../issues/orchestrator-files';
import {orchestratorHistoryTools} from '../issues/orchestrator-history';
import {projectBriefTools} from '../issues/project-brief';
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
 * (`sessionTools`), so a tool added there reaches it unless it is named here. Besides these, it has no core file,
 * command or read_history tools (`omitBuiltins` here; `tools` and `loadThreadHistory` in thread-registry.ts), and
 * werk_threads, werk_mcp and werk_worktree are narrowed to the actions below.
 */
export const ORCHESTRATOR_DENIED = {
  /** Files and shell (its sandbox refuses both), memory across projects, and writing learned skills. */
  tools: ['run_script', APP_TOOLS.memory, 'query_memory', 'skill'],
  /** Org memory and other threads' history; and no MCP server may stand in for a namespace of the host's. */
  namespaces: ['mem'],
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
  /** A code guide reads the checkout, which it doesn't have, so the tool could only fail. */
  display: ['show_code_guide'],
  /** Of werk_threads, werk_mcp and werk_worktree, every action but these is refused. */
  threadActions: ['plan', 'start', 'check', 'message'],
  ownScheduleActions: ['schedule', 'schedules', 'unschedule'],
  mcpActions: ['status', 'sign_in', 'events', 'follow', 'follows', 'unfollow'],
  /**
   * What those actions may put before the user. Looking at a server can turn into a card that trusts a repository's
   * MCP config or re-saves a broken server: both are setup, so they are refused whatever action asked.
   */
  mcpProposals: ['mcp.signIn', 'mcp.follow', 'mcp.unfollow'],
  /** It has no checkout to move itself to; the host lets it move worktrees only into or out of its own project. */
  worktreeActions: ['move_to_project'],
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

/** Keep the regular thread tool's approval flow, but don't expose arbitrary starts, messages, edits or schedules. */
function orchestratorThreadTool(ctx: AppContext, threadId: string): Tool {
  const host = threadStarterHost(ctx, threadId);
  const allowed: readonly string[] = ORCHESTRATOR_DENIED.threadActions;
  const own: readonly string[] = ORCHESTRATOR_DENIED.ownScheduleActions;

  return refusing(
    threadAppTool(host),
    'Plan up to five child threads (plan with items), start one (start with title and prompt; include a fresh branch only in Git workspaces), check status (check with a project thread id, or omit for direct children), or message an existing project thread by id. Only direct children can report back automatically. To come back to something later, put a reminder on this conversation: schedule with prompt and schedule, schedules to list them, unschedule with schedule_id; leave thread out.',
    ({action, thread}) => {
      if (!host.orchestration?.())
        return 'This project orchestrator is no longer active.';
      if (allowed.includes(action) && (action !== 'message' || thread)) return;
      // A reminder for itself only: another thread's schedules are that thread's.
      if (
        own.includes(action) &&
        (!thread?.trim() || thread.trim() === threadId)
      )
        return;

      return 'Only plan, start, check and message within the project are available, and schedules on this conversation itself (leave thread out).';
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

/** Bringing an existing worktree into the project or letting one go, but no checkout of its own to create or switch. */
function orchestratorWorktreeTool(ctx: AppContext, threadId: string): Tool {
  const allowed: readonly string[] = ORCHESTRATOR_DENIED.worktreeActions;
  const {orchestration} = threadStarterHost(ctx, threadId);
  const tool = worktreeAppTool(threadWorktreeHost(ctx, threadId), {
    projects: true,
  });

  const {approval} = tool.policy;

  // What it may read follows project membership, so a move widens its own access: the user sees every one on a card,
  // whatever the thread's policy, a saved "always allow" rule or the setting that lets a thread move itself without
  // asking.
  const asking: Tool = {
    ...tool,
    policy: {
      ...tool.policy,
      ...(approval && {
        async approval(input, policyCtx) {
          const gate = await approval(input, policyCtx);

          return (
            gate && {
              ...gate,
              decision: 'ask',
              needsUser: true,
              noRemember: true,
            }
          );
        },
      }),
    },
  };

  return refusing(
    asking,
    "Moves a whole existing worktree into this project or out of it: action move_to_project with worktree (its name, branch or id, as project_brief lists them) and to (a project name or id in this workspace, or 'default' for No project). Only project membership changes: no Git, file or thread moves. The user approves each move on a card. No other action is available here: to start work in a new worktree, start a child thread with werk_threads and a branch.",
    ({action}) => {
      if (!orchestration?.())
        return 'This project orchestrator is no longer active.';

      return allowed.includes(action)
        ? undefined
        : 'Only move_to_project is available to a project orchestrator, with worktree and to. It has no checkout of its own: start a child thread with werk_threads and a branch for work in a new worktree.';
    },
  );
}

/** Applies `ORCHESTRATOR_DENIED` to the tools a normal thread would get. */
function withoutDenied(
  provider: ToolProvider,
  ctx: AppContext,
  threadId: string,
): ToolProvider {
  const names: readonly string[] = ORCHESTRATOR_DENIED.tools;
  const namespaces: readonly string[] = ORCHESTRATOR_DENIED.namespaces;
  const setup: readonly string[] = ORCHESTRATOR_DENIED.werk;
  const display: readonly string[] = ORCHESTRATOR_DENIED.display;

  const without = (tools: Tools, denied: readonly string[]): Tools =>
    Object.fromEntries(
      Object.entries(tools).filter(([name]) => !denied.includes(name)),
    );

  return {
    ...provider,
    omitBuiltins: true,
    tools: without(provider.tools, names),
    deferred: (provider.deferred ?? []).flatMap(ns => {
      if (namespaces.includes(ns.name)) return [];
      if (ns.name === DISPLAY_NAMESPACE)
        return [{...ns, tools: without(ns.tools, display)}];
      if (ns.name !== 'werk') return [ns];
      const tools = without(ns.tools, setup);

      tools[APP_TOOLS.thread] = orchestratorThreadTool(ctx, threadId);
      tools[APP_TOOLS.worktree] = orchestratorWorktreeTool(ctx, threadId);
      const mcp = tools[APP_TOOLS.mcp];
      if (mcp) tools[APP_TOOLS.mcp] = orchestratorMcpTool(mcp);

      return [{...ns, tools}];
    }),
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

/** What only an Orchestrator has: readers that stay inside its project, and the project's status in its context. */
function orchestratorProject(ctx: AppContext, threadId: string): ToolProvider {
  return mergeProviders(
    orchestratorHistoryTools(ctx, threadId),
    orchestratorFileTools(ctx, threadId),
    {
      tools: {},
      sections: [
        {
          slot: 'app',
          title: 'Project status',
          own: true,
          refreshContext: () => projectOrchestratorContext(ctx, threadId),
        },
      ],
    },
  );
}

/**
 * The tools a thread's session gets beyond the core ones: skills, MCP servers, memory, subagents, pages, the browser
 * and the app's own (settings, worktrees, other threads).
 */
export function sessionTools(ctx: AppContext): ExtraTools {
  const {store, settings, env} = ctx;

  return async (projectId, threadId, sessionSandbox, opts) => {
    // A project's Orchestrator gets what any thread gets, less ORCHESTRATOR_DENIED: each `!orchestrator` below leaves
    // out one entry of that list, and nothing but orchestratorProject is offered to it by name.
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

    // run_script is built around fs and sh, which an Orchestrator's sandbox refuses: it calls services through the
    // tool catalog instead.
    const scriptMode = settings.featureFlag('scriptMode') && !orchestrator;

    const [services, memory] = await Promise.all([
      // A bot's conversation gets only the apps it was given.
      ctx.mcp.forSession(
        store.thread(threadId)?.mcpServers,
        opts?.noWait ? 0 : undefined,
        follows?.beforeCall ?? ctx.botEvents?.beforeCall(threadId),
        mcpProject,
      ),
      // Memory and past threads cross projects; an Orchestrator has project-scoped readers (orchestratorProject).
      memoryOn(store, projectId) && !reviewer && !orchestrator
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
            // Asked on every call: the thread or its worktree can move to another named project.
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

    // Subagents run on the model and effort picked for them, else the thread's, and save their progress with the
    // thread so they can be resumed.
    const runtime = ctx.runtime(projectId, threadId);
    const custom = resolveSubagentModel(settings, store.thread(threadId));
    const {
      model,
      modelName,
      effort,
      providerOptions,
      modelHarness,
      contextWindow,
    } = custom ?? runtime;

    // One sandbox per thread: subagents and pages see the folders the session sees, including after it
    // moves to a worktree mid-turn.
    const sandbox = sessionSandbox ?? runtime.sandbox;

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

    const review = reviewer && ctx.agentReviews.tools(threadId);

    if (review) {
      const s = skillOptions;
      const skills = await skillsForSession(
        s.projectDirs,
        s.home,
        s.appDir,
        s.learned,
        s.sandbox,
        s.callbacks,
        undefined,
        s.extraSkills,
        s.extraGlobalRoots,
        s.excludeAppSkills,
      );

      return mergeProviders(subagents, skills, review);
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
    const appProvider =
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
            // narrowed one withoutDenied gives it, so the prompt here says nothing about moving this thread.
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
        // read connected services; like it, they have no checkout to work in.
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
        // A code guide reads the checkout, which an Orchestrator doesn't have.
        guide: orchestrator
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
          withoutDenied(tools, ctx, threadId),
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
