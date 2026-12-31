/**
 * Types for n8n Werk mods. n8n Werk writes this file and keeps it up to date, so changes to it are lost.
 *
 *   import type {HostModDefinition} from '../.types/werk.d.ts';
 *
 *   export default {
 *     onStart(ctx) {},
 *   } satisfies HostModDefinition;
 */

/** What a mod's host entrypoint exports as default. */
export interface HostModDefinition {
  onStart?(ctx: HostModContext): void | Promise<void>;
  onStop?(): void | Promise<void>;
}

/**
 * Runtime context passed to a host mod's `onStart(ctx)`.
 * Gives channel and automation mods clean, scoped access to Loop without touching core/host internals.
 */
export interface HostModContext {
  readonly modId: string;
  readonly manifest: ModManifest;
  readonly folderPath: string;
  readonly storage: ModStorageBucket & {
    /** Returns an isolated key-value storage bucket scoped to one workspace. */
    forWorkspace(workspaceId: string): ModStorageBucket;
  };
  readonly secrets: {
    get(key: string): string | undefined;
    has(key: string): boolean;
  };
  /** Typed settings declared in `mod.json` and configured by the user in Settings → Mods. */
  readonly settings: {
    get<T extends ModSettingValue = ModSettingValue>(
      key: string,
      workspaceId?: string,
    ): T | undefined;
    all(workspaceId?: string): Record<string, ModSettingValue | undefined>;
    /** Returns a read view of settings resolved for one workspace (falling back to global values). */
    forWorkspace(workspaceId: string): ModWorkspaceSettingsView;
    onChange(
      fn: (
        changed: Record<string, ModSettingValue | undefined>,
        workspaceId?: string,
      ) => void | Promise<void>,
    ): () => void;
  };
  /** First-class tools exposed to agents in threads and bots via the tool catalog (`mod:<modId>`). Needs `agent.tools`. */
  readonly tools: {
    register(def: ModToolDef): () => void;
  };
  /** Bot trigger events exposed by this mod for bots to subscribe to. Needs `bots.triggers`. */
  readonly triggers: {
    register(def: ModTriggerEventSpec): () => void;
    emit(eventId: string, input: ModTriggerEmitInput): void;
  };
  readonly rpc: {
    handle(
      method: string,
      fn: (payload: unknown) => unknown | Promise<unknown>,
    ): () => void;
  };
  onThreadEvent(
    fn: (threadId: string, event: CoreEvent) => void | Promise<void>,
  ): () => void;
  onTurnFinished(fn: (threadId: string) => void | Promise<void>): () => void;
  onBotEvent(fn: (event: BotModEvent) => void | Promise<void>): () => void;
  extendBotPrompt(
    fn: (bot: ModBotInfo) => string | BotPromptAddition | void,
  ): () => void;
  /** Adds dynamic context to threads (and optionally bots). Needs `threads.prompt`. */
  extendThreadPrompt(
    fn: (context: ModThreadPromptContext) => string | void,
  ): () => void;
  readonly bots: {
    all(): ModBotInfo[];
    get(id: string): ModBotInfo | undefined;
    ofThread(threadId: string): ModBotInfo | undefined;
    deliver(threadId: string, message: ModDeliverMessage): string | null;
  };
  readonly threads: {
    events(threadId: string): readonly CoreEvent[];
    running(threadId: string): boolean;
    owner(threadId: string): ModThreadOwner | undefined;
    respondApproval(
      threadId: string,
      msg: Extract<ClientMsg, {type: 'approval.respond'}>,
    ): Promise<void>;
    saveAttachment(
      threadId: string,
      input: ModSaveAttachmentInput,
    ): Promise<Attachment>;
    workspaceDirs(threadId: string): ModWorkspaceDir[];
    /** Creates a native Werk thread owned by this mod (persisted and retrievable via `listMine`). Needs `threads.create`. */
    create(input?: ModCreateThreadInput): Promise<ModCreatedThreadInfo>;
    /** Lists native Werk threads created by this mod, optionally filtered by `groupKey`. */
    listMine(groupKey?: string): ModCreatedThreadInfo[];
    /**
     * Opens a new thread's page with `prompt` in its box; nothing runs until the user sends it. Only while the mod
     * is handling a command, menu item or RPC call. Needs `threads.draft`.
     */
    draft(input: ModDraftThreadInput): Promise<void>;
  };
  /** Pushes a live event to any mounted UI slot for this mod. */
  emit(event: string, data?: unknown): void;
  /** Registers native UI slots (right/bottom panel tabs, rail pages, commands, thread badges, thread/workspace/worktree/Source Control menus, status pills, composer banners). */
  readonly ui: {
    registerPanel(def: ModPanelDef): () => void;
    registerRailPage(def: ModRailPageDef): () => void;
    registerArtifact(def: ModArtifactDef): () => void;
    registerCommand(def: ModCommandDef): () => void;
    registerThreadMenu(def: ModMenuDef): () => void;
    registerWorkspaceMenu(def: ModMenuDef): () => void;
    /** Local sidebar worktree header. workspacePath and branch come from its first repository, not a thread. */
    registerWorktreeMenu(def: ModMenuDef): () => void;
    registerSourceControlMenu(def: ModMenuDef): () => void;
    setThreadBadge(threadId: string, badge: ModThreadBadgeInput | null): void;
    setStatusPill(id: string, pill: ModStatusPillInput | null): void;
    setComposerBanner(id: string, banner: ModComposerBannerInput | null): void;
    /** Shows a native toast notification (with optional RPC action button). Needs `ui.slots`. */
    notify(input: ModNotifyInput): void;
    /** Navigates the window to an existing thread. Only works while handling a command, menu item or RPC call. Needs `ui.slots`. */
    openThread(threadId: string): Promise<void>;
    /** Opens a file tab in the active thread (optionally jumping to a 1-based line). Only works while handling a command, menu item or RPC call. Needs `ui.slots`. */
    openFile(path: string, options?: ModOpenFileOptions): Promise<void>;
    /** Updates the declarative left sidebar for a registered rail page (pass null to clear). Needs `ui.slots`. */
    setRailSidebar(pageId: string, nav: ModRailNav | null): void;
    /** Updates the compact windowbar header actions for a registered rail page. Needs `ui.slots`. */
    setRailHeaderActions(pageId: string, actions: ModRailHeaderAction[]): void;
    /** Binds or clears a native Werk thread to a rail page (keeping the mod's left sidebar active while chatting). Needs `ui.slots`. */
    setRailThread(pageId: string, threadId: string | null): void;
    /** Opens one of this mod's registered right/bottom panels. Only works while handling a command, menu item or RPC call. Needs `ui.slots`. */
    openPanel(panelId: string): Promise<void>;
    /** Closes the right/bottom panel. Only works while handling a command, menu item or RPC call. Needs `ui.slots`. */
    closePanel(): Promise<void>;
    /** Opens one of this mod's registered left rail pages. Only works while handling a command, menu item or RPC call. Needs `ui.slots`. */
    openRailPage(pageId: string): Promise<void>;
    /** Opens one of this mod's registered thread artefact tabs (splittable side-by-side with chat). Needs `ui.slots`. */
    openArtifact(
      artifactId: string,
      options?: ModOpenArtifactOptions,
    ): Promise<void>;
    /** Opens an external http(s) URL in the user's default browser (cross-platform), whatever their web link setting: a link the user clicks follows it. Only works while handling a command, menu item or RPC call. Needs `ui.slots`. */
    openExternal(url: string): Promise<void>;
    /** Shows a native confirm dialog and resolves to true/false. Only works while handling a command, menu item or RPC call. Needs `ui.slots`. */
    confirm(input: ModConfirmInput): Promise<boolean>;
    /** Shows a native option picker dialog and resolves to the chosen value or null if cancelled. Only works while handling a command, menu item or RPC call. Needs `ui.slots`. */
    pick(input: ModPickInput): Promise<string | null>;
    /** Shows a native text input dialog and resolves to the entered string or null if cancelled. Only works while handling a command, menu item or RPC call. Needs `ui.slots`. */
    prompt(input: ModPromptInput): Promise<string | null>;
  };
  /** Read-only workspace metadata, enablement state, and thread listing. */
  readonly workspace: {
    /** Lists available workspaces. Needs `workspace.read`. */
    workspaces(): ModWorkspaceInfo[];
    /** Lists available workspaces. Needs `workspace.read`. */
    list(): ModWorkspaceInfo[];
    /** @deprecated Use workspaces() or list() */
    projects(): ModWorkspaceInfo[];
    threads(workspaceId?: string): ModThreadInfo[];
    /** Workspace IDs this mod is enabled for, or `null` when enabled for all workspaces. */
    enabledIds(): string[] | null;
    /** Whether this mod is enabled for the given workspace. */
    isEnabled(workspaceId: string): boolean;
    /** Fires whenever the user changes which workspaces this mod is enabled for. */
    onEnabledChange(
      fn: (workspaceIds: string[] | null) => void | Promise<void>,
    ): () => void;
  };
  /** Direct access to connected MCP servers declared in `mod.json` (`mcp` / `mcpSlots`). Read needs `mcp.read`; writes need `mcp.write` and user confirmation. */
  readonly mcp: {
    servers(): ModMcpServerStatus[];
    /** Resolves connected server name(s) bound to a portable `mcpSlots` entry in `mod.json`. */
    slot(slotId: string): string[];
    status(server: string): ModMcpServerStatus;
    call(
      server: string,
      tool: string,
      args?: Record<string, unknown>,
      options?: ModMcpCallOptions,
    ): Promise<ModMcpCallResult>;
    listResources(
      server: string,
      options?: ModMcpCallOptions,
    ): Promise<ModMcpResourceListResult>;
    readResource(
      server: string,
      uri: string,
      options?: ModMcpCallOptions,
    ): Promise<ModMcpResourceResult>;
    onChange(fn: () => void | Promise<void>): () => void;
  };
  /** Read, create, update, and link Werk tasks across connected sources. Read needs `tasks.read`; writes need `tasks.write`. */
  readonly tasks: {
    list(filter?: ModTaskFilter): (TodoItem & {
      /** @deprecated Use workspaceId */ projectId?: string | null;
    })[];
    get(id: string):
      | (TodoItem & {
          /** @deprecated Use workspaceId */ projectId?: string | null;
        })
      | undefined;
    forThread(threadId: string): (TodoItem & {
      /** @deprecated Use workspaceId */ projectId?: string | null;
    })[];
    create(
      input: TodoCreateInput & {
        /** @deprecated Use workspaceId */
        projectId?: string;
      },
    ): Promise<
      TodoItem & {/** @deprecated Use workspaceId */ projectId?: string | null}
    >;
    update(
      id: string,
      patch: Omit<TodoUpdateInput, 'id'> & {
        /** @deprecated Use workspaceId */
        projectId?: string | null;
      },
    ): Promise<
      TodoItem & {/** @deprecated Use workspaceId */ projectId?: string | null}
    >;
    linkThread(
      taskId: string,
      threadId: string,
    ): Promise<
      TodoItem & {/** @deprecated Use workspaceId */ projectId?: string | null}
    >;
    unlinkThread(
      taskId: string,
    ): Promise<
      TodoItem & {/** @deprecated Use workspaceId */ projectId?: string | null}
    >;
    onChange(fn: () => void | Promise<void>): () => void;
  };
  readonly log: {
    info(...args: unknown[]): void;
    warn(...args: unknown[]): void;
    error(...args: unknown[]): void;
  };
}

export interface ModManifest {
  id: string;
  name: string;
  description: string;
  icon?: string;
  group?: string;
  host?: string;
  settings?: Array<ModSettingSpec>;
  secrets?: Array<ModSecretSpec>;
  permissions?: Array<
    | 'agent.tools'
    | 'bots.events'
    | 'bots.prompt'
    | 'bots.read'
    | 'bots.triggers'
    | 'browser.open'
    | 'mcp.read'
    | 'mcp.write'
    | 'network'
    | 'tasks.read'
    | 'tasks.write'
    | 'threads.approvals'
    | 'threads.attachments'
    | 'threads.create'
    | 'threads.deliver'
    | 'threads.draft'
    | 'threads.events'
    | 'threads.prompt'
    | 'ui.slots'
    | 'workspace.read'
  >;
  mcp?: Record<string, Array<string>>;
  mcpSlots?: Array<ModMcpSlotSpec>;
}

export interface ModStorageBucket {
  get<T = unknown>(key: string): T | undefined;
  set(key: string, value: unknown): void;
  delete(key: string): void;
  all(): Record<string, unknown>;
}

export type ModSettingValue = boolean | number | string;

export interface ModWorkspaceSettingsView {
  get<T extends ModSettingValue = ModSettingValue>(key: string): T | undefined;
  all(): Record<string, ModSettingValue | undefined>;
}

/** One first-class agent tool registered by a host mod via `ctx.tools.register`. */
export interface ModToolDef {
  /** Tool name (lowercase letters, digits, underscores, hyphens; 1-64 chars). */
  name: string;
  /** Plain-language description shown to the model in the tool catalog. */
  description: string;
  /** JSON Schema (object) describing the tool's input parameters. Defaults to an empty object schema. */
  inputSchema?: Record<string, unknown>;
  /** True when the tool only reads and has no side effects. Defaults to false (subject to approval policy). */
  readOnly?: boolean;
  /** Runs when the model calls this tool. Return a string or plain JSON-serializable value. */
  run: (
    input: Record<string, unknown>,
    context: ModToolRunContext,
  ) => unknown | Promise<unknown>;
}

export interface ModTriggerEventSpec {
  id: string;
  label: string;
  description?: string;
  fields?: Array<ModTriggerFieldSpec>;
  example?: string;
}

/** Payload passed by a host mod to `ctx.triggers.emit(eventId, input)`. */
export interface ModTriggerEmitInput {
  /** One-line summary of what happened, e.g. "Production deploy failed on api-service". */
  summary: string;
  /** Structured key/value lines shown to listening bots under "What happened:". */
  details?: readonly {label: string; value: string}[];
  /** Filterable field values matched against a bot trigger's `match` map (e.g. `{env: "prod"}`). */
  fields?: Record<string, string>;
  /** Optional Werk thread ID related to this event (prevents self-trigger loops). */
  threadId?: string;
}

export type CoreEvent =
  | {
      type: 'agent.finished';
      status:
        | 'cancelled'
        | 'completed'
        | 'context-full'
        | 'failed'
        | 'interrupted'
        | 'step-limit';
      usage: Usage;
      durationMs: number;
      /** The parent's tool call running the subagent. */
      callId: string;
      /** The subagent's own id; stays the same when a later call resumes it. */
      agentId: string;
      sessionId: string;
      seq: number;
    }
  | {
      type: 'agent.started';
      /** The kind of subagent, e.g. "general". */
      agent: string;
      /** A few words saying what it's doing, for one-line displays. */
      description: string;
      task: string;
      /** The parent's tool call running the subagent. */
      callId: string;
      /** The subagent's own id; stays the same when a later call resumes it. */
      agentId: string;
      sessionId: string;
      seq: number;
      /** It continues an earlier, interrupted run rather than starting fresh. */
      resumed?: boolean;
      /** The model it runs on, by name, e.g. "Claude Sonnet 4.5". Absent when the host didn't say. */
      model?: string;
    }
  | {
      type: 'agent.step';
      step: StepUsage;
      /** The parent's tool call running the subagent. */
      callId: string;
      /** The subagent's own id; stays the same when a later call resumes it. */
      agentId: string;
      sessionId: string;
      seq: number;
    }
  | {
      type: 'agent.tool';
      toolCallId: string;
      tool: string;
      status: 'error' | 'ok' | 'running';
      /** The parent's tool call running the subagent. */
      callId: string;
      /** The subagent's own id; stays the same when a later call resumes it. */
      agentId: string;
      sessionId: string;
      seq: number;
      /** Underlying wrapper tool name when `display()` rewrote `tool` (e.g. `'call_tool'`). */
      via?: string;
      /** What the call was about, e.g. its path or command; set when it starts. */
      subject?: string;
      /** Set when authorization refused the subagent's tool call. */
      denied?: true;
      /** Execution span of `run` in epoch ms (excludes pre-run approval wait). */
      startedAt?: number;
      finishedAt?: number;
      summary?: string;
      /** File edits made by this call when it finished. */
      fileEdits?: Array<ToolFileEdit>;
      /** Full step and catalog call counts when the subagent ran `run_script`. */
      scriptTelemetry?: ScriptTelemetry;
    }
  | {
      type: 'approval.finished';
      /** Matches `requestId` on the preceding `approval.request` or `approval.granted`. */
      requestId: string;
      /** The outer tool call it ran inside. */
      callId: string;
      ok: boolean;
      sessionId: string;
      seq: number;
      summary?: string;
    }
  | {
      type: 'approval.granted';
      /** The tool call it let run. */
      callId: string;
      action: PendingAction;
      sessionId: string;
      seq: number;
      /** Unique id for this granted proposal, matched by `approval.finished` when nested. */
      requestId?: string;
      /** True when granted on behalf of a nested tool call (e.g. inside `run_script`), whose outcome is tracked separately from `callId`. */
      nested?: true;
    }
  | {
      type: 'approval.request';
      requestId: string;
      action: PendingAction;
      sessionId: string;
      seq: number;
      /** The tool call waiting for the answer. */
      callId?: string;
      /** True when asked on behalf of a nested tool call (e.g. inside `run_script`), whose outcome is tracked separately from `callId`. */
      nested?: true;
      /** Rules the client can offer to save with an approval ("don't ask again"); absent when the action can't be remembered. */
      suggest?: Array<PermissionRule>;
    }
  | {
      type: 'approval.resolved';
      requestId: string;
      approved: boolean;
      sessionId: string;
      seq: number;
      /** The action that was approved, when the user changed it from the one requested. */
      action?:
        | {
            kind: 'app';
            proposal: AppProposal;
          }
        | {
            kind: 'exec';
            command: string;
            /** What the command would do, in a few plain words, shown as the card title when present. */
            summary?: string;
            reason?: string;
            /** Run without the sandbox, with the user's full permissions, because the sandbox blocked it. */
            outsideSandbox?: boolean;
          }
        | {
            kind: 'external';
            path: string;
            directory: string;
          }
        | {
            kind: 'mcp';
            server: string;
            tool: string;
            input: unknown;
            /** Known OAuth provider identity of the live connection (never the raw URL, which may carry secrets). */
            client?: 'asana' | 'github' | 'google' | 'hubspot' | 'slack';
            /** What the call would do, in one plain sentence, when one was written for the card. */
            summary?: string;
            /** Host-verified context of a one-time reply. The actual text lives in input[textField]. */
            followReply?: {
              subject: string;
              item: string;
              prompt: string;
              textField: string;
              effect?: string;
            };
            /** Why this action needs approval, when flagged by the auto policy. */
            reason?: string;
          }
        | {
            kind: 'question';
            questions: Array<Question>;
            answers?: Array<QuestionAnswer | null>;
            skipped?: boolean;
          }
        | {
            kind: 'write';
            path: string;
            preview: string;
          };
      /** Nobody answered in time while nobody was watching the run (a bot's routine): the call was skipped, not refused. */
      expired?: true;
    }
  | {
      type: 'assistant.delta';
      text: string;
      sessionId: string;
      seq: number;
    }
  | {
      type: 'context.updated';
      contextTokens: number;
      sessionId: string;
      seq: number;
      breakdown?: ContextBreakdown;
      /** What this model call used, as the provider reported it, including how much of the prompt came from its cache. */
      step?: StepUsage;
    }
  | {
      type: 'job.updated';
      callId: string;
      jobId: string;
      command: string;
      /** When the command started, in ms since the epoch. */
      startedAt: number;
      /** `ended`: the app closed or crashed while it ran, so how it would have ended isn't known. */
      state: 'ended' | 'exited' | 'running' | 'stopped';
      sessionId: string;
      seq: number;
      exitCode?: number | null;
      stoppedBy?: 'agent' | 'user';
      endedAt?: number;
      /** The agent is waiting for it to end or print more. */
      waiting?: boolean;
      /** The end of the output, on the event that ends it. */
      output?: string;
      /** The file holding all of its output. */
      logFile?: string;
    }
  | {
      type: 'mcp.update';
      key: string;
      message: string;
      sessionId: string;
      seq: number;
      card?: McpUpdateCard;
    }
  | {
      type: 'memory.recalled';
      moment: 'step' | 'turn';
      entries: Array<RecalledEntry>;
      sessionId: string;
      seq: number;
    }
  | {
      type: 'memory.updated';
      phase: 'failed' | 'observed' | 'observing' | 'resumed';
      sessionId: string;
      seq: number;
      reason?: 'limit';
      refused?: boolean;
      midTurn?: boolean;
      reflected?: boolean;
      tokensBefore?: number;
      tokensAfter?: number;
      step?: StepUsage;
      model?: string;
      /** When `failed`, why: kept with the thread, so a stuck save can be diagnosed later. */
      error?: string;
      /** When `observed` or `failed`, how long the Observer and Reflector took. */
      durationMs?: number;
      /** How many messages it was writing up (`observing`, `failed`) or wrote up (`observed`). */
      messages?: number;
      /** When `observing`, that a turn too full to go on is waiting for it. */
      forced?: boolean;
      /** When `failed`, failures in a row, this one included. */
      failures?: number;
      /** When `failed`, whether an automatic retry is scheduled before the next turn. */
      retrying?: boolean;
    }
  | {
      type: 'model.status';
      phase: 'retrying' | 'waiting';
      /** Current attempt (1-based) and total attempts allowed. */
      attempt: number;
      maxAttempts: number;
      /** Epoch ms when this status was emitted, so a live countdown stays accurate. */
      at: number;
      sessionId: string;
      seq: number;
      /** Short reason from the failed attempt, e.g. "503 overloaded" or "429 rate limited". */
      reason?: string;
      /** Milliseconds until the next attempt starts, when `phase === 'waiting'`. */
      delayMs?: number;
    }
  | {
      type: 'safety.notice';
      kind: 'blocked' | 'held-back' | 'rerouted';
      message: string;
      sessionId: string;
      seq: number;
      reason?: string;
      requestedModel?: string;
      servedModel?: string;
    }
  | {
      type: 'tool.finished';
      callId: string;
      ok: boolean;
      summary: string;
      sessionId: string;
      seq: number;
      /** Execution span of `run` in epoch ms (excludes streamed input and pre-run approval, includes approvals requested during `run`). Absent if the tool never ran. */
      startedAt?: number;
      finishedAt?: number;
      /** Set when authorization refused the tool call (interactive denial or saved deny rule). */
      denied?: true;
      /** Exit status of a completed foreground command, independent of tool success. */
      exitCode?: number;
      /** The result the model saw, possibly truncated. Absent when the tool never ran. */
      output?: string;
      /** File edits made inside a compound tool such as `run_script` or `spawn_agent`, in order. */
      fileEdits?: Array<ToolFileEdit>;
      scriptSteps?: Array<ScriptStep>;
      /** Full step and catalog call counts for `run_script`, independent of `scriptSteps` truncation. */
      scriptTelemetry?: ScriptTelemetry;
      /** The memory proposal the call made, waiting for the user on a card that outlasts the turn. */
      memoryProposal?: MemoryProposalRef;
      /** True when oversized output or scriptSteps were omitted from the tail view and can be loaded on demand via `getToolCallDetail`. */
      detailsOmitted?: true;
      /** Saved event seqs holding the full details for this tool call when `detailsOmitted` is true. */
      detailSeqs?: Array<number>;
    }
  | {
      type: 'tool.output';
      callId: string;
      chunk: string;
      sessionId: string;
      seq: number;
    }
  | {
      type: 'tool.started';
      callId: string;
      tool: string;
      sessionId: string;
      seq: number;
      /** Underlying wrapper tool name when `display()` rewrote `tool` (e.g. `'call_tool'`). */
      via?: string;
      /** When the call started, in ms since the epoch. Absent in threads saved before it was recorded. */
      at?: number;
      /** Absent while the model is still writing the call; the same call is started again with its input when it runs. */
      input?: unknown;
      /** True when oversized input was omitted from the tail view and can be loaded on demand via `getToolCallDetail`. */
      detailsOmitted?: true;
      /** Saved event seqs holding the full details for this tool call when `detailsOmitted` is true. */
      detailSeqs?: Array<number>;
    }
  | {
      type: 'turn.finished';
      status:
        | 'cancelled'
        | 'completed'
        | 'context-full'
        | 'failed'
        | 'interrupted'
        | 'step-limit';
      /** The turn's tokens, including those its subagents used. */
      usage: Usage;
      sessionId: string;
      seq: number;
      error?: string;
      /** Where a failed turn's error came from, when it wasn't a normal model error: `sandbox` means the place the thread
       * runs (e.g. a cloud sandbox's provider refused its key); `safety` means the provider's safety filter blocked it
       * (already surfaced via `safety.notice`). */
      errorSource?: 'safety' | 'sandbox';
      /** How long the turn ran, in milliseconds. Absent in threads saved before it was recorded. */
      durationMs?: number;
      /** The user stopped the turn before the agent did anything, so it was taken back: the message left the history, and
       * clients drop the turn and give the message back to the user. Only on `cancelled` turns. */
      withdrawn?: boolean;
      /** Provider-measured context size and the history length it covers, for restoring the budget on reload. */
      measuredContext?: {
        tokens: number;
        messages: number;
      };
    }
  | {
      type: 'turn.replied';
      at: number;
      text: string;
      sessionId: string;
      seq: number;
    }
  | {
      type: 'turn.started';
      text: string;
      sessionId: string;
      seq: number;
      /** When the turn started, in ms since the epoch. Absent in threads saved before it was recorded. */
      at?: number;
      attachments?: Array<Attachment>;
      intent?:
        | {
            kind: 'board';
            stageId: string;
            stageName: string;
            fromStageName?: string;
            sentBack?: boolean;
            reason?: string;
            /** True when this message hands control back to the card after all stage bots checked in. */
            checkIn?: boolean;
            /** Snapshot of the board pipeline, bots per stage, and current position when this message was sent. */
            boardState?: {
              currentStageId: string;
              status: string;
              stages: Array<{
                id: string;
                name: string;
                bots: Array<string>;
              }>;
            };
            /** The user's task prompt when a new card is created on the board, separate from stage boilerplate. */
            userPrompt?: string;
          }
        | {
            kind: 'bot';
            fromId: string;
            fromName: string;
            chain: Array<string>;
            /** How many answers the request has already come back with, so two bots can't trade messages without end. */
            round?: number;
          }
        | {
            kind: 'bot-reply';
            fromId: string;
            fromName: string;
            chain: Array<string>;
            round?: number;
            /** It couldn't finish: what the sender reads is why, not an answer. */
            failed?: boolean;
          }
        | {
            kind: 'commit';
            paths: Array<string>;
            /** The agent was also asked to push once it committed. */
            push?: boolean;
          }
        | {
            kind: 'resolve';
            paths: Array<string>;
            /** What hit conflicts, when known. */
            operation?: 'merge' | 'rebase';
          }
        | {
            kind: 'resume';
            after?: 'context-full' | 'failed' | 'stopped';
          }
        | {
            kind: 'routine';
            routineId: string;
            reminder?: boolean;
          }
        | {
            kind: 'task';
            fromId: string;
            fromName: string;
          }
        | {
            kind: 'task-reply';
            threadId: string;
            title: string;
            /** It couldn't finish: what the bot reads is why, not an answer. */
            failed?: boolean;
          }
        | {
            kind: 'thread';
            threadId: string;
            title: string;
            started?: boolean;
          }
        | {
            kind: 'trigger';
            triggerId: string;
            event: string;
            summary: string;
            /** Durable inbox receipt: only a matching persisted turn acknowledges this delivery. */
            deliveryId?: string;
          };
      external?: ExternalOrigin;
      /** Set when the user edited a past message and rewound the thread from this turn. */
      edited?: true;
      /** Set only when the user wrote the message themselves in the app's composer. Absent for every prompt something
       * else wrote (another thread or agent, a bot, a schedule, a ticket or task launch, a button of the app, an outside
       * channel) and in threads saved before it was recorded: what such a turn may not do on the user's word alone. */
      typed?: true;
      /** How this turn ran, when that changed since the thread's previous stamp (see `TurnRuntime`). */
      runtime?: TurnRuntime;
    }
  | {
      type: 'turn.steered';
      at: number;
      text: string;
      sessionId: string;
      seq: number;
      attachments?: Array<Attachment>;
      /** Who sent it, when it wasn't the user typing it (another thread), as on `turn.started`. */
      intent?:
        | {
            kind: 'board';
            stageId: string;
            stageName: string;
            fromStageName?: string;
            sentBack?: boolean;
            reason?: string;
            /** True when this message hands control back to the card after all stage bots checked in. */
            checkIn?: boolean;
            /** Snapshot of the board pipeline, bots per stage, and current position when this message was sent. */
            boardState?: {
              currentStageId: string;
              status: string;
              stages: Array<{
                id: string;
                name: string;
                bots: Array<string>;
              }>;
            };
            /** The user's task prompt when a new card is created on the board, separate from stage boilerplate. */
            userPrompt?: string;
          }
        | {
            kind: 'bot';
            fromId: string;
            fromName: string;
            chain: Array<string>;
            /** How many answers the request has already come back with, so two bots can't trade messages without end. */
            round?: number;
          }
        | {
            kind: 'bot-reply';
            fromId: string;
            fromName: string;
            chain: Array<string>;
            round?: number;
            /** It couldn't finish: what the sender reads is why, not an answer. */
            failed?: boolean;
          }
        | {
            kind: 'commit';
            paths: Array<string>;
            /** The agent was also asked to push once it committed. */
            push?: boolean;
          }
        | {
            kind: 'resolve';
            paths: Array<string>;
            /** What hit conflicts, when known. */
            operation?: 'merge' | 'rebase';
          }
        | {
            kind: 'resume';
            after?: 'context-full' | 'failed' | 'stopped';
          }
        | {
            kind: 'routine';
            routineId: string;
            reminder?: boolean;
          }
        | {
            kind: 'task';
            fromId: string;
            fromName: string;
          }
        | {
            kind: 'task-reply';
            threadId: string;
            title: string;
            /** It couldn't finish: what the bot reads is why, not an answer. */
            failed?: boolean;
          }
        | {
            kind: 'thread';
            threadId: string;
            title: string;
            started?: boolean;
          }
        | {
            kind: 'trigger';
            triggerId: string;
            event: string;
            summary: string;
            /** Durable inbox receipt: only a matching persisted turn acknowledges this delivery. */
            deliveryId?: string;
          };
    };

/** Bot lifecycle and delegation events emitted to host mods. */
export type BotModEvent =
  | {type: 'created'; bot: ModBotInfo}
  | {type: 'updated'; bot: ModBotInfo; previousName?: string}
  | {type: 'removed'; botId: string; workspaceId?: string; projectId?: string}
  | {type: 'bot-delegated'; fromBotId: string; toBotId: string}
  | {type: 'thread-delegated'; botId: string; threadId: string};

export interface ModBotInfo {
  id: string;
  name: string;
  job: string;
  threadId: string;
  workspaceId: string;
  /** @deprecated Use workspaceId */
  projectId?: string;
}

/** Prompt addition returned by a mod's `extendBotPrompt` hook. */
export interface BotPromptAddition {
  text: string;
  /** When true, tells Loop this bot can reach the user outside the desktop app (e.g. via Telegram). */
  externalChannel?: boolean;
}

/** Context passed to a mod's `extendThreadPrompt` hook. */
export interface ModThreadPromptContext {
  threadId: string;
  workspaceId: string;
  /** @deprecated Use workspaceId */
  projectId?: string;
  branch?: string;
  workspaceDirs: ModWorkspaceDir[];
  isBot: boolean;
}

export interface ModDeliverMessage {
  text: string;
  attachments?: Attachment[];
  external?: ExternalOrigin;
}

export interface ModThreadOwner {
  bot: ModBotInfo;
  threadTitle?: string;
}

export type ClientMsg =
  | {
      type: 'approval.respond';
      requestId: string;
      decision: 'approve' | 'reject';
      note?: string;
      /** The action as the user changed it before approving, for actions that allow it (app proposals). */
      revised?:
        | {
            kind: 'app';
            proposal: AppProposal;
          }
        | {
            kind: 'exec';
            command: string;
            /** What the command would do, in a few plain words, shown as the card title when present. */
            summary?: string;
            reason?: string;
            /** Run without the sandbox, with the user's full permissions, because the sandbox blocked it. */
            outsideSandbox?: boolean;
          }
        | {
            kind: 'external';
            path: string;
            directory: string;
          }
        | {
            kind: 'mcp';
            server: string;
            tool: string;
            input: unknown;
            /** Known OAuth provider identity of the live connection (never the raw URL, which may carry secrets). */
            client?: 'asana' | 'github' | 'google' | 'hubspot' | 'slack';
            /** What the call would do, in one plain sentence, when one was written for the card. */
            summary?: string;
            /** Host-verified context of a one-time reply. The actual text lives in input[textField]. */
            followReply?: {
              subject: string;
              item: string;
              prompt: string;
              textField: string;
              effect?: string;
            };
            /** Why this action needs approval, when flagged by the auto policy. */
            reason?: string;
          }
        | {
            kind: 'question';
            questions: Array<Question>;
            answers?: Array<QuestionAnswer | null>;
            skipped?: boolean;
          }
        | {
            kind: 'write';
            path: string;
            preview: string;
          };
      /** Rules to save with an approval, so matching actions run without asking from now on. */
      remember?: Array<PermissionRule>;
    }
  | {
      type: 'job.stop';
      jobId: string;
    }
  | {
      type: 'memory.retry';
    }
  | {
      type: 'session.cancel';
    }
  | {
      type: 'session.message';
      text: string;
      attachments?: Array<Attachment>;
      intent?:
        | {
            kind: 'board';
            stageId: string;
            stageName: string;
            fromStageName?: string;
            sentBack?: boolean;
            reason?: string;
            /** True when this message hands control back to the card after all stage bots checked in. */
            checkIn?: boolean;
            /** Snapshot of the board pipeline, bots per stage, and current position when this message was sent. */
            boardState?: {
              currentStageId: string;
              status: string;
              stages: Array<{
                id: string;
                name: string;
                bots: Array<string>;
              }>;
            };
            /** The user's task prompt when a new card is created on the board, separate from stage boilerplate. */
            userPrompt?: string;
          }
        | {
            kind: 'bot';
            fromId: string;
            fromName: string;
            chain: Array<string>;
            /** How many answers the request has already come back with, so two bots can't trade messages without end. */
            round?: number;
          }
        | {
            kind: 'bot-reply';
            fromId: string;
            fromName: string;
            chain: Array<string>;
            round?: number;
            /** It couldn't finish: what the sender reads is why, not an answer. */
            failed?: boolean;
          }
        | {
            kind: 'commit';
            paths: Array<string>;
            /** The agent was also asked to push once it committed. */
            push?: boolean;
          }
        | {
            kind: 'resolve';
            paths: Array<string>;
            /** What hit conflicts, when known. */
            operation?: 'merge' | 'rebase';
          }
        | {
            kind: 'resume';
            after?: 'context-full' | 'failed' | 'stopped';
          }
        | {
            kind: 'routine';
            routineId: string;
            reminder?: boolean;
          }
        | {
            kind: 'task';
            fromId: string;
            fromName: string;
          }
        | {
            kind: 'task-reply';
            threadId: string;
            title: string;
            /** It couldn't finish: what the bot reads is why, not an answer. */
            failed?: boolean;
          }
        | {
            kind: 'thread';
            threadId: string;
            title: string;
            started?: boolean;
          }
        | {
            kind: 'trigger';
            triggerId: string;
            event: string;
            summary: string;
            /** Durable inbox receipt: only a matching persisted turn acknowledges this delivery. */
            deliveryId?: string;
          };
      external?: ExternalOrigin;
      /** Set when this message replaced an earlier one via rewind-and-resend. */
      edited?: true;
      /** Set only when the user wrote the text themselves in the app's composer (see `turn.started`). */
      typed?: true;
    };

export interface ModSaveAttachmentInput {
  name: string;
  mediaType: string;
  data: Uint8Array;
}

export interface Attachment {
  /** Names the stored file, so it can't contain path separators. */
  id: string;
  name: string;
  mediaType: string;
  size: number;
  /** Where the original file was, when it came from disk. */
  path?: string;
}

export interface ModWorkspaceDir {
  name: string;
  path: string;
}

/** What a mod asks to have written in a new thread's box; the host checks every field. */
export interface ModCreateThreadInput {
  /** Initial title for the thread. */
  title?: string;
  /** Workspace to create the thread in; defaults to the most recently active non-bot workspace. */
  workspaceId?: string;
  /** @deprecated Use workspaceId */
  projectId?: string;
  /** Optional grouping key used by the mod to organize its threads (e.g. an agent or MCP slug). */
  groupKey?: string;
  /** Optional preferred model id. */
  modelId?: string;
  /** Optional MCP server names relevant to this thread. */
  mcpServers?: string[];
  /** Optional system prompt instructions injected into this thread while the mod is active. */
  systemPrompt?: string;
}

export interface ModCreatedThreadInfo {
  id: string;
  title: string;
  workspaceId: string;
  /** @deprecated Use workspaceId */
  projectId?: string;
  groupKey?: string;
  updatedAt: number;
}

export interface ModDraftThreadInput {
  /** The text put in the box, for the user to edit and send. */
  prompt: string;
  /** Workspace to open it in; defaults to the most recently active non-bot workspace when omitted. */
  workspaceId?: string;
  /** @deprecated Use workspaceId */
  projectId?: string;
  /** A command or menu context's threadId: the new thread opens where that one works. */
  threadId?: string;
}

export interface ModPanelDef {
  id: string;
  title: string;
  icon?: string;
  badge?: string | number;
  order?: number;
  when?: ModPanelWhen;
  /** The conversations it shows beside: `'thread'` (the default) and/or `'bot'` for bot chats. */
  surfaces?: ModPanelSurface[];
  /** When set, scopes this right-sidebar panel to one of this mod's registered rail pages. */
  railPage?: string;
  /** Declarative ViewSpec renderer (returns a native ShowViewInput). */
  render?: (
    context: ModRenderContext,
  ) => ShowViewInput | Promise<ShowViewInput>;
  /** Relative path to a sandboxed HTML file inside the mod folder (alternative to render). */
  htmlFile?: string;
  /** Inline HTML renderer (alternative to htmlFile / render). */
  renderHtml?: (context: ModRenderContext) => string | Promise<string>;
}

export interface ModRailPageDef {
  id: string;
  title: string;
  icon?: string;
  badge?: string | number;
  order?: number;
  render?: (
    context: ModRenderContext,
  ) => ShowViewInput | Promise<ShowViewInput>;
  htmlFile?: string;
  renderHtml?: (context: ModRenderContext) => string | Promise<string>;
  /** Optional left sidebar shown in Werk's native sidebar column while this rail page is active. */
  leftSidebar?: ModRailSidebarDef;
  /** Optional compact actions rendered in the top windowbar beside this rail page's title. */
  headerActions?: ModRailHeaderAction[];
}

export interface ModArtifactDef {
  id: string;
  title: string;
  description?: string;
  icon?: string;
  order?: number;
  when?: ModPanelWhen;
  render?: (
    context: ModRenderContext,
  ) => ShowViewInput | Promise<ShowViewInput>;
  htmlFile?: string;
  renderHtml?: (context: ModRenderContext) => string | Promise<string>;
}

export interface ModCommandDef {
  id: string;
  title: string;
  subtitle?: string;
  icon?: string;
  group?: string;
  run: (context: ModRenderContext) => unknown | Promise<unknown>;
}

export interface ModMenuDef {
  id: string;
  label: string;
  icon?: string;
  run: (context: ModRenderContext) => unknown | Promise<unknown>;
}

export interface ModThreadBadgeInput {
  id?: string;
  label: string;
  icon?: string;
  tone?: ModUiTone;
  tooltip?: string;
}

export interface ModStatusPillInput {
  slot: ModStatusPillSlot;
  label: string;
  detail?: string;
  icon?: string;
  tone?: ModUiTone;
  /** Shows the pill only when this workspace is active; in every enabled workspace when absent. */
  workspaceId?: string;
  rpcMethod?: string;
  rpcPayload?: unknown;
}

export interface ModComposerBannerInput {
  text: string;
  /** Quieter text after the message. It can change without bringing back a banner the user dismissed. */
  detail?: string;
  icon?: string;
  tone?: ModUiTone;
  /** Shows the banner only in this thread; in every thread when absent. */
  threadId?: string;
  /** Shows the banner only in this workspace; in every enabled workspace when absent. */
  workspaceId?: string;
  action?: {label: string; rpcMethod: string; rpcPayload?: unknown};
}

export interface ModNotifyInput {
  /** Reuses/updates an open notice with the same id. */
  id?: string;
  title: string;
  detail?: string;
  tone?: ModNotifyTone;
  durationMs?: number;
  action?: {label: string; rpcMethod: string; rpcPayload?: unknown};
}

export interface ModOpenFileOptions {
  /** 1-based line number to reveal in the editor. */
  line?: number;
  /** 1-based column number. */
  column?: number;
}

/** Declarative native left sidebar for a mod rail page. */
export interface ModRailNav {
  title?: string;
  searchPlaceholder?: string;
  headerActions?: ModRailHeaderAction[];
  sections: ModRailNavSection[];
}

/** One compact action button rendered in the window bar beside a mod rail page's title. */
export interface ModRailHeaderAction {
  id: string;
  label: string;
  icon?: string;
  detail?: string;
  tone?: ModUiTone;
  rpcMethod: string;
  rpcPayload?: unknown;
}

export interface ModOpenArtifactOptions {
  title?: string;
  instanceKey?: string;
  params?: Record<string, unknown>;
  split?: boolean;
}

export interface ModConfirmInput {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
}

export interface ModPickInput {
  title: string;
  message?: string;
  placeholder?: string;
  options: ModPickOptionView[];
}

export interface ModPromptInput {
  title: string;
  message?: string;
  placeholder?: string;
  defaultValue?: string;
  confirmLabel?: string;
}

export interface ModWorkspaceInfo {
  id: string;
  name: string;
  dirs: string[];
}

export interface ModThreadInfo {
  id: string;
  title: string;
  workspaceId: string;
  /** @deprecated Use workspaceId */
  projectId?: string;
  branch?: string;
  running: boolean;
  updatedAt: number;
}

export interface ModMcpServerStatus {
  name: string;
  state: McpServerState | 'not-configured';
  signedIn: boolean;
  error?: string;
  tools: ModMcpToolInfo[];
}

export interface ModMcpCallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ModMcpCallResult {
  ok: boolean;
  text: string;
  structuredContent?: unknown;
  needsAuth?: boolean;
  error?: string;
}

export interface ModMcpResourceListResult {
  ok: boolean;
  resources: ModMcpResourceInfo[];
  error?: string;
}

export interface ModMcpResourceResult {
  ok: boolean;
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
  error?: string;
}

/** Filter passed to `ctx.tasks.list(filter?)`. */
export interface ModTaskFilter {
  source?: TodoSourceId;
  workspaceId?: string;
  /** @deprecated Use workspaceId */
  projectId?: string;
  threadId?: string;
  completed?: boolean;
  plannedFor?: string | null;
  query?: string;
}

export interface TodoItem {
  id: string;
  source: TodoSourceId;
  externalId?: string;
  key?: string;
  url?: string;
  title: string;
  notes?: string;
  remoteStatus?: TodoStatusOption;
  completed: boolean;
  dismissed?: boolean;
  /** 'today' | 'tomorrow' | YYYY-MM-DD | null */
  plannedFor: string | null;
  remoteDue?: string | null;
  assignee?: string | null;
  priority?: string | null;
  team?: string | null;
  labels?: string[];
  workspaceId?: string | null;
  checklist: TodoChecklistItem[];
  linkedThreadId?: string | null;
  thread?: TodoLinkedThread | null;
  sourceMeta?: TodoSourceMeta;
  capabilities: TodoCapabilities;
  createdAt: number;
  updatedAt: number;
}

export interface TodoCreateInput {
  title: string;
  notes?: string;
  source?:
    | 'github'
    | 'gmail'
    | 'linear'
    | 'local'
    | 'notion'
    | 'plain'
    | 'reminders'
    | 'todoist';
  plannedFor?: string | null;
  workspaceId?: string | null;
  runInLoop?: boolean;
}

export interface TodoUpdateInput {
  id: string;
  title?: string;
  notes?: string;
  plannedFor?: string | null;
  workspaceId?: string | null;
  completed?: boolean;
  statusId?: string;
  dismissed?: boolean;
  checklist?: Array<TodoChecklistItem>;
}

export type ModSettingSpec =
  | {
      key: string;
      type: 'boolean';
      label: string;
      description?: string;
      default?: boolean;
    }
  | {
      key: string;
      type: 'number';
      label: string;
      description?: string;
      placeholder?: string;
      default?: number;
      min?: number;
      max?: number;
      step?: number;
    }
  | {
      key: string;
      type: 'select';
      label: string;
      options: Array<ModSettingOption>;
      description?: string;
      default?: string;
    }
  | {
      key: string;
      type: 'string';
      label: string;
      description?: string;
      placeholder?: string;
      default?: string;
    };

export interface ModSecretSpec {
  key: string;
  label: string;
  placeholder?: string;
  required?: boolean;
}

export interface ModMcpSlotSpec {
  id: string;
  label: string;
  description?: string;
  /** Substrings or exact server names used to auto-match connected MCP servers. */
  match?: Array<string>;
  required?: boolean;
  multiple?: boolean;
  tools?: Array<string>;
  write?: boolean;
}

/** Context passed to a mod-registered agent tool's `run` handler. */
export interface ModToolRunContext {
  threadId: string;
  workspaceId: string;
  /** @deprecated Use workspaceId */
  projectId?: string;
  workspaceDirs: ModWorkspaceDir[];
  isBot: boolean;
  signal: AbortSignal;
}

export interface ModTriggerFieldSpec {
  key: string;
  label: string;
  /** How the picker reads with nothing picked, e.g. "Any environment". */
  any?: string;
  /** Known values shown in a dropdown picker; when omitted, users and bots can still match by exact value. */
  options?: Array<ModTriggerFieldOption>;
  /** True when values are workspace/project IDs. */
  projects?: boolean;
}

export interface ExternalOrigin {
  modId: string;
  meta?: Record<string, unknown>;
}

export interface TurnRuntime {
  model: {
    /** The app's id for the model, e.g. "anthropic/claude-sonnet-4-5". */
    id: string;
    name: string;
    providerName: string;
  };
  /** The chosen reasoning level, or null when the model has none. */
  effort: string | null;
  policy: 'ask' | 'auto' | 'read-only' | 'yolo';
  network: 'full' | 'git' | 'off';
  placement: 'cloud' | 'local';
  /** The app ids of the models picked for subagents, the memory's Observer and quick jobs; null for the default. */
  subagentModel: string | null;
  observerModel: string | null;
  smallModel: string | null;
  memoryWatch: 'off' | 'on' | 'shadow';
  messageWhileRunning: 'interrupt' | 'queue' | 'steer';
  /** What the thread could send per call: the model's window, capped by the model's and thread's limits. */
  contextWindow?: number;
}

export interface McpUpdateCard {
  server: string;
  subject: string;
  label: string;
  subjectUrl?: string;
  category?: 'attention' | 'outcome';
  detail?: string;
  link?: {
    label: string;
    url: string;
  };
}

export interface StepUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Of `outputTokens`, how many the model spent thinking, when its provider says. */
  reasoningTokens?: number;
  /** What the call (or calls) cost in USD, priced when they ran at the rates of the model that made them: the same
   * figure the usage ledger holds. Absent for calls from before costs were recorded, and for models without prices. */
  cost?: number;
  /** Some of `cost` is a lower bound: a price the catalog doesn't list was taken from another (see `CallCost`). */
  costEstimated?: boolean;
  /** Covered by a subscription plan (Claude / ChatGPT): `cost` is what it would have cost at API rates, not a charge. */
  subscription?: boolean;
}

export interface RecalledEntry {
  id: string;
  text: string;
  /** Whose memory it is from: the user's own, the project's, or an outside system's by name. */
  where: string;
  inferred?: boolean;
}

export type ToolFileEdit =
  | {
      kind: 'edit';
      path: string;
      oldString: string;
      newString: string;
      replaceAll?: boolean;
    }
  | {
      kind: 'write';
      path: string;
      /** Number of lines written, for diff stats before git diffs load. */
      lines: number;
    };

export interface ScriptStep {
  tool: string;
  subject: string;
  status: 'denied' | 'error' | 'ok' | 'running';
  count?: number;
  output?: string;
  exitCode?: number;
}

export interface ScriptTelemetry {
  stepCount: number;
  catalogCalls: Array<ScriptCatalogCall>;
  worker?: ScriptWorkerMetrics;
}

export interface MemoryProposalRef {
  id: string;
}

export interface ContextBreakdown {
  system: number;
  tools: number;
  /** Project instruction files such as AGENTS.md. */
  rules: number;
  conversation: number;
  /** The skills list and `load_skill`. Absent on threads saved before skills were counted. */
  skills?: number;
  /** MCP tool definitions and their prompt section. Absent on older threads. */
  mcp?: number;
  /** `mcp` split by server, largest first. */
  mcpServers?: Array<{
    server: string;
    tokens: number;
  }>;
}

export type PendingAction =
  | {
      kind: 'app';
      proposal: AppProposal;
    }
  | {
      kind: 'exec';
      command: string;
      /** What the command would do, in a few plain words, shown as the card title when present. */
      summary?: string;
      reason?: string;
      /** Run without the sandbox, with the user's full permissions, because the sandbox blocked it. */
      outsideSandbox?: boolean;
    }
  | {
      kind: 'external';
      path: string;
      directory: string;
    }
  | {
      kind: 'mcp';
      server: string;
      tool: string;
      input: unknown;
      /** Known OAuth provider identity of the live connection (never the raw URL, which may carry secrets). */
      client?: 'asana' | 'github' | 'google' | 'hubspot' | 'slack';
      /** What the call would do, in one plain sentence, when one was written for the card. */
      summary?: string;
      /** Host-verified context of a one-time reply. The actual text lives in input[textField]. */
      followReply?: {
        subject: string;
        item: string;
        prompt: string;
        textField: string;
        effect?: string;
      };
      /** Why this action needs approval, when flagged by the auto policy. */
      reason?: string;
    }
  | {
      kind: 'question';
      questions: Array<Question>;
      answers?: Array<QuestionAnswer | null>;
      skipped?: boolean;
    }
  | {
      kind: 'write';
      path: string;
      preview: string;
    };

export interface PermissionRule {
  decision: 'allow' | 'deny';
  match: RuleMatch;
}

/** Something the agent proposes to change in the app. Its shape isn't promised to mods. */
export type AppProposal = unknown;

export interface Question {
  type: 'choice' | 'confirm' | 'text';
  prompt: string;
  details?: string;
  options?: Array<QuestionOption>;
  multiple?: boolean;
  recommended?: string;
  labels?: Array<string>;
  placeholder?: string;
  default?: string;
  multiline?: boolean;
}

export interface QuestionAnswer {
  choices?: Array<string>;
  text?: string;
  yes?: boolean;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export type ModPanelWhen = 'always' | 'git' | 'thread';

export type ModPanelSurface = 'bot' | 'thread';

export interface ModRenderContext {
  threadId?: string;
  workspaceId?: string;
  projectId?: string;
  workspacePath?: string;
  branch?: string;
  params?: Record<string, unknown>;
}

export interface ShowViewInput {
  title: string;
  spec: Record<string, unknown>;
  icon?: string;
  meta?: string;
  right?: string;
  status?: {
    label: string;
    tone?: 'bad' | 'good' | 'warn';
  };
  source?: string;
}

export type ModRailSidebarDef =
  | {mode: 'nav'; nav: ModRailNav}
  | ({mode?: 'slot'} & ModRailSidebarSlotDef);

export type ModUiTone = 'bad' | 'good' | 'neutral' | 'warn';

export type ModStatusPillSlot =
  | 'bots'
  | 'composer'
  | 'sidebar-footer'
  | 'windowbar';

export type ModNotifyTone = 'info' | 'done' | 'warn' | 'error';

/** One section in a mod rail page's native left sidebar. */
export interface ModRailNavSection {
  id: string;
  label?: string;
  collapsible?: boolean;
  collapsed?: boolean;
  items: ModRailNavItem[];
}

export interface ModPickOptionView {
  value: string;
  label: string;
  description?: string;
}

export type McpServerState =
  | 'authorizing'
  | 'connected'
  | 'disabled'
  | 'error'
  | 'idle'
  | 'needs-auth'
  | 'starting'
  | 'untrusted';

export interface ModMcpToolInfo {
  name: string;
  description?: string;
  readOnly: boolean;
}

export interface ModMcpResourceInfo {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export type TodoSourceId =
  | 'github'
  | 'gmail'
  | 'linear'
  | 'local'
  | 'notion'
  | 'plain'
  | 'reminders'
  | 'todoist';

export interface TodoStatusOption {
  id: string;
  label: string;
  type: TodoStatusType;
}

export interface TodoChecklistItem {
  id: string;
  text: string;
  done: boolean;
}

export interface TodoLinkedThread {
  id: string;
  workspaceId: string;
  title: string;
  status: 'idle' | 'running' | 'waiting';
  state: TodoThreadState;
  hasWorktree: boolean;
  summary?: string;
  updatedAt: number;
}

export interface TodoSourceMeta {
  plain?: TodoPlainMeta;
}

export interface TodoCapabilities {
  archetype: TodoArchetype;
  completionMode: TodoCompletionMode;
  syncsWhen: boolean;
  editableFields: {
    title: boolean;
    notes: boolean;
  };
  canCreate: boolean;
  canDelete: boolean;
  commentPolicy: 'none' | 'draft-then-post' | 'auto-optional';
  checklistMode: 'synced' | 'local-only';
  statusOptions?: TodoStatusOption[];
}

export interface ModSettingOption {
  value: string;
  label: string;
}

export interface ModTriggerFieldOption {
  value: string;
  label: string;
  description?: string;
}

export interface ScriptCatalogCall {
  target: string;
  status: 'denied' | 'error' | 'ok';
}

export interface ScriptWorkerMetrics {
  warm: boolean;
  startMs: number;
  exitReason: 'aborted' | 'error' | 'ok' | 'oom' | 'timeout' | 'uncaught_async';
  heapUsedMb?: number;
  heapTotalMb?: number;
}

export type RuleMatch =
  | {
      kind: 'app';
      domain: string;
      scope?: 'org' | 'repo' | 'system' | 'team' | 'user' | 'workspace';
    }
  | {
      kind: 'exec';
      command: string;
      outsideSandbox?: boolean;
    }
  | {
      kind: 'external';
      directory: string;
      workspace?: string;
    }
  | {
      kind: 'mcp';
      server: string;
      tool: string;
    }
  | {
      kind: 'write';
      path: string;
    };

export interface QuestionOption {
  label: string;
  description?: string;
}

export interface ModRailSidebarSlotDef {
  title?: string;
  render?: (
    context: ModRenderContext,
  ) => ShowViewInput | Promise<ShowViewInput>;
  htmlFile?: string;
  renderHtml?: (context: ModRenderContext) => string | Promise<string>;
}

/** One navigation item in a mod rail page's native left sidebar. */
export interface ModRailNavItem {
  id: string;
  label: string;
  subtitle?: string;
  icon?: string;
  badge?: string | number;
  tone?: ModUiTone;
  active?: boolean;
  collapsible?: boolean;
  collapsed?: boolean;
  children?: ModRailNavItem[];
  rpcMethod?: string;
  rpcPayload?: unknown;
}

export type TodoStatusType = WorkflowStatusType;

export type TodoThreadState =
  | 'none'
  | 'running'
  | 'needs-input'
  | 'review'
  | 'done'
  | 'failed';

export interface TodoPlainMeta {
  customerName?: string;
  customerEmail?: string;
  companyName?: string;
  tier?: string;
  sla?: string;
  channel?: string;
  latestMessage?: string;
  latestMessageAuthor?: string;
  latestMessageAt?: string;
}

export type TodoArchetype = 'personal' | 'tracker' | 'triage';

export type TodoCompletionMode = 'checkbox' | 'dismiss' | 'workflow';

export type WorkflowStatusType =
  | 'backlog'
  | 'canceled'
  | 'completed'
  | 'started'
  | 'unstarted';
