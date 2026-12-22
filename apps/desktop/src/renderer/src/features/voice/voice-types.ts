export type VoicePanelTab =
  | 'pulls'
  | 'changes'
  | 'files'
  | 'agents'
  | 'ports'
  | 'scripts'
  | 'schedules'
  | 'issue';

export type VoiceSettingsTab =
  | 'editor'
  | 'accessibility'
  | 'terminal'
  | 'shortcuts'
  | 'models'
  | 'agent'
  | 'mcp'
  | 'skills'
  | 'mods'
  | 'cloud'
  | 'updates'
  | 'flags';

export type VoiceView =
  | 'conversation'
  | 'changes'
  | 'context'
  | 'board'
  | 'overview'
  | 'bots'
  | 'todos'
  | 'memory'
  | 'scratchpad'
  | 'settings'
  | 'usage'
  | 'new_artifact';

export type VoiceUiAction =
  | 'toggle_sidebar'
  | 'open_sidebar'
  | 'close_sidebar'
  | 'toggle_terminal'
  | 'open_terminal'
  | 'open_browser'
  | 'next_tab'
  | 'previous_tab'
  | 'switch_tab'
  | 'close_tab'
  | 'split_right'
  | 'split_down'
  | 'focus_other_pane'
  | 'go_back'
  | 'go_forward'
  | 'toggle_panel'
  | 'open_panel'
  | 'close_panel'
  | 'set_panel_tab'
  | 'dock_panel_right'
  | 'dock_panel_bottom'
  | 'open_file'
  | 'create_file'
  | 'search_files'
  | 'open_command_palette';

export type VoiceThreadAction =
  | 'rename'
  | 'archive'
  | 'unarchive'
  | 'delete'
  | 'fork'
  | 'export'
  | 'import';

export type VoiceApprovalPolicy = 'read-only' | 'ask' | 'auto' | 'yolo';
export type VoiceNetworkAccess = 'off' | 'git' | 'full';
export type VoiceThemePreference = 'light' | 'dark' | 'system';

export type VoiceStatus =
  | 'idle'
  | 'connecting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'error';

export type VoiceMode = 'vad' | 'ptt';

export interface VoiceActionLog {
  id: string;
  tool: string;
  summary: string;
  detail?: string;
  ok: boolean;
  at: number;
}

export interface VoiceThreadInfo {
  id: string;
  title: string;
  projectId: string;
  projectName: string;
  status: 'idle' | 'running' | 'waiting';
  unread: boolean;
  failed: boolean;
  updatedAt: number;
}

export interface VoiceProjectInfo {
  id: string;
  name: string;
}

export interface VoiceBotInfo {
  id: string;
  name: string;
  threadId: string;
  status: 'idle' | 'running' | 'waiting';
}

export interface VoiceModelInfo {
  id: string;
  name: string;
  efforts?: string[];
}

export interface VoiceTabInfo {
  id: string;
  title: string;
  kind: string;
  active: boolean;
  /** Extra context such as workspace file path, browser URL, or terminal cwd. */
  detail?: string;
  unsaved?: boolean;
}

interface VoiceThreadMessage {
  role: 'user' | 'assistant' | 'error' | 'tool';
  text: string;
}

interface VoiceThreadContext {
  lastUserMessage?: string;
  lastAssistantMessage?: string;
  runningTool?: string;
  lastError?: string;
  changesCount: number;
  messageCount: number;
}

interface VoiceCapabilities {
  canNewWorktree: boolean;
  canManageWorktrees: boolean;
  canOpenChanges: boolean;
  canOpenTodos: boolean;
  canOpenMods?: boolean;
  canOpenTerminal: boolean;
  canExport: boolean;
  canFork: boolean;
  hasActiveThread: boolean;
  isArchived: boolean;
  canGoBack?: boolean;
  canGoForward?: boolean;
}

export interface VoiceComposerState {
  hasDraft: boolean;
  draftPreview?: string;
  attachmentCount: number;
  pendingCommentsCount: number;
}

export interface VoiceSelectionInfo {
  path: string;
  startLine: number;
  endLine: number;
  preview: string;
  diff?: boolean;
}

export interface VoicePendingApproval {
  id: string;
  kind: 'tool' | 'app' | 'question';
  summary: string;
  questions?: Array<{
    prompt: string;
    type: 'choice' | 'confirm' | 'text';
    options?: string[];
    multiple?: boolean;
  }>;
}

export interface VoiceAppSnapshot {
  activeProjectId: string | null;
  activeProjectName: string | null;
  activeThreadId: string | null;
  activeThreadTitle: string | null;
  activeThreadRunning: boolean;
  activeView: string;
  activeViewDetail?: string | null;
  activeTab?: VoiceTabInfo | null;
  /** All front tabs currently visible across split panes (present when split view is active). */
  visibleTabs?: VoiceTabInfo[];
  /** Unsent composer draft, attachments, and pending quotes/diff comments for the active thread. */
  composerState?: VoiceComposerState | null;
  /** Active code/diff selection in the focused editor, when any lines are highlighted. */
  activeSelection?: VoiceSelectionInfo | null;
  activeBot?: {id: string; name: string} | null;
  sidebarOpen: boolean;
  panelOpen: boolean;
  panelTab: VoicePanelTab;
  panelDock?: 'right' | 'bottom';
  modelId: string | null;
  modelName: string | null;
  effort: string | null;
  policy?: VoiceApprovalPolicy | null;
  network?: VoiceNetworkAccess | null;
  changesCount?: number;
  openTabs?: VoiceTabInfo[];
  activeThreadContext?: VoiceThreadContext | null;
  capabilities?: VoiceCapabilities;
  pendingApproval: VoicePendingApproval | null;
  projects: VoiceProjectInfo[];
  threads: VoiceThreadInfo[];
  bots: VoiceBotInfo[];
  models: VoiceModelInfo[];
}

export interface VoiceToolResult {
  ok: boolean;
  summary: string;
  detail?: string;
  data?: Record<string, unknown>;
}

export interface VoiceAppBridge {
  getSnapshot: () => VoiceAppSnapshot;
  /** Snapshot captured when the user started speaking for the current voice turn, if active. */
  getTurnSnapshot?: () => VoiceAppSnapshot | null;
  openThread: (threadId: string) => Promise<void> | void;
  searchThreads?: (query: string) => Promise<VoiceThreadInfo[]>;
  newThread: (opts: {
    projectId?: string;
    freshWorktree?: boolean;
    prompt?: string;
  }) => Promise<void> | void;
  manageThread?: (opts: {
    action: VoiceThreadAction;
    threadId?: string;
    title?: string;
  }) => Promise<VoiceToolResult | void> | VoiceToolResult | void;
  newWorktree: (projectId?: string) => Promise<void> | void;
  manageWorktrees?: (projectId?: string) => Promise<void> | void;
  switchProject: (projectId: string) => Promise<void> | void;
  sendMessage: (opts: {
    text: string;
    threadId?: string;
    mode?: 'steer' | 'queue';
    includePendingComments?: boolean;
    includeDraft?: boolean;
  }) => Promise<void> | void;
  stopTurn: (threadId?: string) => void;
  readThread?: (opts?: number | {limit?: number; threadId?: string}) =>
    | Promise<{
        threadId?: string | null;
        title: string | null;
        running: boolean;
        status: string;
        messages: VoiceThreadMessage[];
        pendingApproval: VoicePendingApproval | null;
        changesCount: number;
      }>
    | {
        threadId?: string | null;
        title: string | null;
        running: boolean;
        status: string;
        messages: VoiceThreadMessage[];
        pendingApproval: VoicePendingApproval | null;
        changesCount: number;
      };
  readActiveTab?: (opts?: {
    tab?: string;
  }) => Promise<VoiceToolResult> | VoiceToolResult;
  respondToApproval: (opts: {
    requestId: string;
    approved: boolean;
    note?: string;
    remember?: boolean;
    threadId?: string;
  }) => void;
  answerQuestion: (opts: {
    requestId: string;
    answers?: unknown[];
    skipped?: boolean;
    threadId?: string;
  }) => void;
  navigateView: (opts: {
    view: VoiceView;
    settingsTab?: VoiceSettingsTab;
    projectId?: string;
  }) => Promise<void> | void;
  controlUi: (opts: {
    action: VoiceUiAction;
    url?: string;
    path?: string;
    tab?: string;
    panelTab?: VoicePanelTab;
  }) => Promise<VoiceToolResult | void> | VoiceToolResult | void;
  openBot: (botId: string, message?: string) => Promise<void> | void;
  setModel: (opts: {
    modelId?: string;
    effort?: string;
    subagentModelId?: string | null;
    subagentEffort?: string | null;
  }) => Promise<void> | void;
  updateSettings?: (opts: {
    policy?: VoiceApprovalPolicy;
    network?: VoiceNetworkAccess;
    theme?: VoiceThemePreference;
  }) => Promise<void> | void;
  endVoiceSession: () => void;
}
