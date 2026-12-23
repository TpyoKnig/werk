import type {
  Attachment,
  ClientMsg,
  CoreEvent,
  ExternalOrigin,
} from '@n8n-werk/protocol';
import type {
  ModManifest,
  ModPanelWhen,
  ModRenderContext,
  ModStatusPillSlot,
  ModUiTone,
} from '@n8n-werk/protocol/host-api/mods';
import type {ShowViewInput} from '@n8n-werk/protocol/host-api/views';

/** Minimal bot metadata exposed to host mods. */
export interface ModBotInfo {
  id: string;
  name: string;
  job: string;
  threadId: string;
  projectId: string;
}

/** Bot lifecycle and delegation events emitted to host mods. */
export type BotModEvent =
  | {type: 'created'; bot: ModBotInfo}
  | {type: 'updated'; bot: ModBotInfo; previousName?: string}
  | {type: 'removed'; botId: string}
  | {type: 'bot-delegated'; fromBotId: string; toBotId: string}
  | {type: 'thread-delegated'; botId: string; threadId: string};

/** Prompt addition returned by a mod's `extendBotPrompt` hook. */
export interface BotPromptAddition {
  text: string;
  /** When true, tells Loop this bot can reach the user outside the desktop app (e.g. via Telegram). */
  externalChannel?: boolean;
}

export interface ModDeliverMessage {
  text: string;
  attachments?: Attachment[];
  external?: ExternalOrigin;
}

/** What a mod asks to have written in a new thread's box; the host checks every field. */
export interface ModDraftThreadInput {
  /** The text put in the box, for the user to edit and send. */
  prompt: string;
  /** Workspace to open it in; its main checkout unless `threadId` is in it. */
  projectId?: string;
  /** A command or menu context's threadId: the new thread opens where that one works. */
  threadId?: string;
}

export interface ModSaveAttachmentInput {
  name: string;
  mediaType: string;
  data: Uint8Array;
}

export interface ModThreadOwner {
  bot: ModBotInfo;
  threadTitle?: string;
}

export interface ModWorkspaceDir {
  name: string;
  path: string;
}

export interface ModProjectInfo {
  id: string;
  name: string;
  dirs: string[];
}

export interface ModThreadInfo {
  id: string;
  title: string;
  projectId: string;
  branch?: string;
  running: boolean;
  updatedAt: number;
}

export interface ModPanelDef {
  id: string;
  title: string;
  icon?: string;
  badge?: string | number;
  order?: number;
  when?: ModPanelWhen;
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
}

export interface ModCommandDef {
  id: string;
  title: string;
  subtitle?: string;
  icon?: string;
  group?: string;
  run: (context: ModRenderContext) => unknown | Promise<unknown>;
}

export interface ModThreadBadgeInput {
  id?: string;
  label: string;
  icon?: string;
  tone?: ModUiTone;
  tooltip?: string;
}

export interface ModMenuDef {
  id: string;
  label: string;
  icon?: string;
  run: (context: ModRenderContext) => unknown | Promise<unknown>;
}

export interface ModStatusPillInput {
  slot: ModStatusPillSlot;
  label: string;
  detail?: string;
  icon?: string;
  tone?: ModUiTone;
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
  action?: {label: string; rpcMethod: string; rpcPayload?: unknown};
}

/**
 * Runtime context passed to a host mod's `onStart(ctx)`.
 * Gives channel and automation mods clean, scoped access to Loop without touching core/host internals.
 */
export interface HostModContext {
  readonly modId: string;
  readonly manifest: ModManifest;
  readonly folderPath: string;
  readonly storage: {
    get<T = unknown>(key: string): T | undefined;
    set(key: string, value: unknown): void;
    delete(key: string): void;
    all(): Record<string, unknown>;
  };
  readonly secrets: {
    get(key: string): string | undefined;
    has(key: string): boolean;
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
    /**
     * Opens a new thread's page with `prompt` in its box; nothing runs until the user sends it. Only while the mod
     * is handling a command, menu item or RPC call. Needs `threads.draft`.
     */
    draft(input: ModDraftThreadInput): Promise<void>;
  };
  /** Pushes a live event to any mounted UI slot for this mod. */
  emit(event: string, data?: unknown): void;
  /** Registers native UI slots (right/bottom panel tabs, rail pages, commands, thread badges, thread/workspace/Source Control menus, status pills, composer banners). */
  readonly ui: {
    registerPanel(def: ModPanelDef): () => void;
    registerRailPage(def: ModRailPageDef): () => void;
    registerCommand(def: ModCommandDef): () => void;
    registerThreadMenu(def: ModMenuDef): () => void;
    registerWorkspaceMenu(def: ModMenuDef): () => void;
    registerSourceControlMenu(def: ModMenuDef): () => void;
    setThreadBadge(threadId: string, badge: ModThreadBadgeInput | null): void;
    setStatusPill(id: string, pill: ModStatusPillInput | null): void;
    setComposerBanner(id: string, banner: ModComposerBannerInput | null): void;
  };
  /** Read-only workspace and thread metadata. */
  readonly workspace: {
    projects(): ModProjectInfo[];
    threads(projectId?: string): ModThreadInfo[];
  };
  readonly log: {
    info(...args: unknown[]): void;
    warn(...args: unknown[]): void;
    error(...args: unknown[]): void;
  };
}

/** Shape exported as default (or returned by `defineHostMod`) from a mod's host entrypoint. */
export interface HostModDefinition {
  onStart?(ctx: HostModContext): void | Promise<void>;
  onStop?(): void | Promise<void>;
}

/** Identity helper for authoring typed host mods. */
export function defineHostMod(def: HostModDefinition): HostModDefinition {
  return def;
}
