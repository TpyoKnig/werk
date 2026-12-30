import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  getActiveEditorSelection,
  setActiveEditorSelection,
  subscribeActiveEditorSelection,
} from '../src/renderer/src/features/voice/active-selection.ts';
import {
  SETTINGS_TAB_LABELS,
  VIEW_LABELS,
  executeVoiceTool,
  findBestByName,
  resolveSettingsTab,
} from '../src/renderer/src/features/voice/voice-actions.ts';
import {
  isEditableTarget,
  isInteractiveControlTarget,
  shouldHandleVoiceEscape,
  shouldHandleVoicePttDown,
} from '../src/renderer/src/features/voice/voice-keyboard.ts';
import {runVoiceAppScript} from '../src/renderer/src/features/voice/voice-script-runner.ts';
import {
  VOICE_TOOLS,
  buildVoiceContextUpdate,
  buildVoiceInstructions,
  describeVoiceToolCall,
  getVoiceActiveContextKey,
} from '../src/renderer/src/features/voice/voice-tools.ts';
import type {
  VoiceAppBridge,
  VoiceAppSnapshot,
} from '../src/renderer/src/features/voice/voice-types.ts';

function makeSnapshot(
  overrides: Partial<VoiceAppSnapshot> = {},
): VoiceAppSnapshot {
  return {
    activeWorkspaceId: 'p1',
    activeProjectName: 'rokura',
    activeThreadId: 't1',
    activeThreadTitle: 'Voice memo',
    activeThreadRunning: false,
    activeView: 'conversation',
    sidebarOpen: true,
    panelOpen: false,
    panelTab: 'changes',
    panelDock: 'right',
    modelId: 'm1',
    modelName: 'Claude Opus 4.6',
    effort: 'medium',
    policy: 'ask',
    network: 'full',
    changesCount: 2,
    openTabs: [
      {id: 'tab-1', title: 'voice-hud.tsx', kind: 'file', active: false},
      {id: 'tab-2', title: 'Terminal', kind: 'terminal', active: true},
    ],
    capabilities: {
      canNewWorktree: true,
      canManageWorktrees: true,
      canOpenChanges: true,
      canOpenTodos: true,
      canOpenTerminal: true,
      canExport: true,
      canFork: true,
      hasActiveThread: true,
      isArchived: false,
    },
    pendingApproval: null,
    projects: [
      {id: 'p1', name: 'rokura'},
      {id: 'p2', name: 'n8n-cloud'},
    ],
    threads: [
      {
        id: 't1',
        title: 'Voice memo',
        workspaceId: 'p1',
        projectName: 'rokura',
        status: 'idle',
        unread: false,
        failed: false,
        updatedAt: 200,
      },
      {
        id: 't2',
        title: 'Fix auth middleware',
        workspaceId: 'p2',
        projectName: 'n8n-cloud',
        status: 'waiting',
        unread: true,
        failed: false,
        updatedAt: 100,
      },
      {
        id: 't3',
        title: 'Deploy staging pipeline',
        workspaceId: 'p2',
        projectName: 'n8n-cloud',
        status: 'idle',
        unread: false,
        failed: true,
        updatedAt: 50,
      },
    ],
    bots: [{id: 'b1', name: 'Research Bot', threadId: 'bt1', status: 'idle'}],
    models: [
      {id: 'm1', name: 'Claude Opus 4.6', efforts: ['low', 'medium', 'high']},
      {id: 'm2', name: 'GPT-5.2', efforts: ['low', 'medium', 'high']},
    ],
    ...overrides,
  };
}

function makeBridge(snapshot: VoiceAppSnapshot) {
  const calls: Array<{fn: string; args: unknown}> = [];
  const bridge: VoiceAppBridge = {
    getSnapshot: () => snapshot,
    openThread: id => {
      calls.push({fn: 'openThread', args: id});
    },
    searchThreads: async query => {
      calls.push({fn: 'searchThreads', args: query});

      return query.includes('billing')
        ? [
            {
              id: 't99',
              title: 'Billing webhooks cleanup',
              workspaceId: 'p2',
              projectName: 'n8n-cloud',
              status: 'idle',
              unread: false,
              failed: false,
              updatedAt: 10,
            },
          ]
        : [];
    },
    newThread: opts => {
      calls.push({fn: 'newThread', args: opts});
    },
    manageThread: opts => {
      calls.push({fn: 'manageThread', args: opts});
    },
    newWorktree: pid => {
      calls.push({fn: 'newWorktree', args: pid});
    },
    manageWorktrees: pid => {
      calls.push({fn: 'manageWorktrees', args: pid});
    },
    switchProject: pid => {
      calls.push({fn: 'switchProject', args: pid});
    },
    sendMessage: opts => {
      calls.push({fn: 'sendMessage', args: opts});
    },
    stopTurn: threadId => {
      calls.push({fn: 'stopTurn', args: threadId ?? null});
    },
    readThread: limit => {
      calls.push({fn: 'readThread', args: limit});

      return {
        title: snapshot.activeThreadTitle,
        running: snapshot.activeThreadRunning,
        status: 'idle',
        messages: [
          {role: 'user', text: 'Run tests'},
          {role: 'assistant', text: 'All 12 tests passed.'},
        ],
        pendingApproval: snapshot.pendingApproval,
        changesCount: snapshot.changesCount ?? 0,
      };
    },
    respondToApproval: opts => {
      calls.push({fn: 'respondToApproval', args: opts});
    },
    answerQuestion: opts => {
      calls.push({fn: 'answerQuestion', args: opts});
    },
    navigateView: opts => {
      calls.push({fn: 'navigateView', args: opts});
    },
    controlUi: opts => {
      calls.push({fn: 'controlUi', args: opts});
    },
    openBot: (botId, message) => {
      calls.push({fn: 'openBot', args: {botId, message}});
    },
    setModel: opts => {
      calls.push({fn: 'setModel', args: opts});
    },
    updateSettings: opts => {
      calls.push({fn: 'updateSettings', args: opts});
    },
    endVoiceSession: () => {
      calls.push({fn: 'endVoiceSession', args: null});
    },
  };

  return {bridge, calls};
}

test('findBestByName matches exact IDs, prefixes, substrings, and token overlap', () => {
  const items = [
    {id: 't1', label: 'Fix auth middleware'},
    {id: 't2', label: 'Billing webhooks refactor'},
  ];

  assert.equal(
    findBestByName(
      items,
      't2',
      i => i.id,
      i => i.label,
    )?.id,
    't2',
  );

  assert.equal(
    findBestByName(
      items,
      'auth',
      i => i.id,
      i => i.label,
    )?.id,
    't1',
  );

  assert.equal(
    findBestByName(
      items,
      'webhooks billing',
      i => i.id,
      i => i.label,
    )?.id,
    't2',
  );

  assert.equal(
    findBestByName(
      items,
      'nonexistent',
      i => i.id,
      i => i.label,
    ),
    undefined,
  );
});

test('resolveSettingsTab maps real tabs and conversational aliases', () => {
  assert.equal(resolveSettingsTab('editor'), 'editor');
  assert.equal(resolveSettingsTab('general'), 'editor');
  assert.equal(resolveSettingsTab('account'), 'cloud');
  assert.equal(resolveSettingsTab('integrations'), 'mcp');
  assert.equal(resolveSettingsTab('about'), 'updates');
  assert.equal(resolveSettingsTab('permissions'), 'agent');
  assert.equal(resolveSettingsTab('nonexistent'), undefined);
});

test('switch_thread supports waiting, failed, unread, direction, and host search fallback', async () => {
  const {bridge, calls} = makeBridge(makeSnapshot());

  const r1 = await executeVoiceTool('switch_thread', {waiting: true}, bridge);
  assert.equal(r1.ok, true);
  assert.deepEqual(calls[0], {fn: 'openThread', args: 't2'});

  const r2 = await executeVoiceTool('switch_thread', {failed: true}, bridge);
  assert.equal(r2.ok, true);
  assert.deepEqual(calls[1], {fn: 'openThread', args: 't3'});

  const r3 = await executeVoiceTool(
    'switch_thread',
    {direction: 'next'},
    bridge,
  );

  assert.equal(r3.ok, true);
  assert.deepEqual(calls[2], {fn: 'openThread', args: 't2'});

  const r4 = await executeVoiceTool(
    'switch_thread',
    {query: 'billing'},
    bridge,
  );

  assert.equal(r4.ok, true);
  assert.deepEqual(calls[3], {fn: 'searchThreads', args: 'billing'});
  assert.deepEqual(calls[4], {fn: 'openThread', args: 't99'});

  const r5 = await executeVoiceTool(
    'switch_thread',
    {query: 'completely missing'},
    bridge,
  );

  assert.equal(r5.ok, false);
  assert.ok(r5.detail && r5.detail.includes('Try one of:'));
  assert.ok(Array.isArray(r5.data?.suggestions));
});

test('search_threads and read_thread return structured conversational context', async () => {
  const {bridge} = makeBridge(makeSnapshot());

  const searchRes = await executeVoiceTool(
    'search_threads',
    {status: 'failed'},
    bridge,
  );

  assert.equal(searchRes.ok, true);
  assert.equal(
    ((searchRes.data?.matches as unknown[] | undefined) ?? []).length,
    1,
  );

  const readRes = await executeVoiceTool('read_thread', {limit: 4}, bridge);
  assert.equal(readRes.ok, true);
  assert.equal(readRes.summary, 'Read "Voice memo"');
});

test('manage_thread validates inputs and invokes bridge', async () => {
  const {bridge, calls} = makeBridge(makeSnapshot());

  const missingTitle = await executeVoiceTool(
    'manage_thread',
    {action: 'rename'},
    bridge,
  );

  assert.equal(missingTitle.ok, false);
  assert.ok(missingTitle.detail);

  const renamed = await executeVoiceTool(
    'manage_thread',
    {action: 'rename', title: 'Voice polish'},
    bridge,
  );

  assert.equal(renamed.ok, true);
  assert.deepEqual(calls[0], {
    fn: 'manageThread',
    args: {action: 'rename', threadId: 't1', title: 'Voice polish'},
  });
});

test('new_thread creates worktree thread with prompt in named project', async () => {
  const {bridge, calls} = makeBridge(makeSnapshot());
  const res = await executeVoiceTool(
    'new_thread',
    {project: 'n8n-cloud', fresh_worktree: true, prompt: 'Run the test suite'},
    bridge,
  );

  assert.equal(res.ok, true);
  assert.deepEqual(calls[0], {
    fn: 'newThread',
    args: {
      workspaceId: 'p2',
      freshWorktree: true,
      prompt: 'Run the test suite',
    },
  });
});

test('respond_to_approval approves pending tool approval and suggests waiting thread when none pending', async () => {
  const empty = makeBridge(makeSnapshot());
  const noneRes = await executeVoiceTool(
    'respond_to_approval',
    {approved: true},
    empty.bridge,
  );

  assert.equal(noneRes.ok, false);
  assert.ok(noneRes.detail?.includes('Fix auth middleware'));

  const withApproval = makeBridge(
    makeSnapshot({
      pendingApproval: {
        id: 'req-1',
        kind: 'tool',
        summary: 'Run command: pnpm test',
      },
    }),
  );

  const okRes = await executeVoiceTool(
    'respond_to_approval',
    {approved: true, remember: true},
    withApproval.bridge,
  );

  assert.equal(okRes.ok, true);
  assert.deepEqual(withApproval.calls[0], {
    fn: 'respondToApproval',
    args: {requestId: 'req-1', approved: true, note: undefined, remember: true},
  });

  // String "false" from model tool calls must be parsed as false, not Boolean("false") === true.
  const rejectRes = await executeVoiceTool(
    'respond_to_approval',
    {approved: 'false', remember: 'false'},
    withApproval.bridge,
  );

  assert.equal(rejectRes.ok, true);
  assert.equal(rejectRes.summary, 'Rejected');
  assert.deepEqual(withApproval.calls[1], {
    fn: 'respondToApproval',
    args: {
      requestId: 'req-1',
      approved: false,
      note: undefined,
      remember: false,
    },
  });
});

test('get_app_state returns capabilities and manage_thread unarchive forwards archived thread ref', async () => {
  const {bridge, calls} = makeBridge(makeSnapshot());
  const stateRes = await executeVoiceTool('get_app_state', {}, bridge);
  assert.equal(stateRes.ok, true);
  assert.ok(stateRes.data?.capabilities);

  const unarchiveRes = await executeVoiceTool(
    'manage_thread',
    {action: 'unarchive', thread: 'Billing'},
    bridge,
  );

  assert.equal(unarchiveRes.ok, true);
  assert.deepEqual(calls[0], {
    fn: 'manageThread',
    args: {
      action: 'unarchive',
      threadId: 'Billing',
      title: undefined,
    },
  });
});

test('manage_thread delete requires exact match and explicit confirmation', async () => {
  const {bridge, calls} = makeBridge(makeSnapshot());

  const fuzzyRes = await executeVoiceTool(
    'manage_thread',
    {action: 'delete', thread: 'Fix auth', confirmed: true},
    bridge,
  );

  assert.equal(fuzzyRes.ok, false);
  assert.equal(calls.length, 0);

  const unconfirmedRes = await executeVoiceTool(
    'manage_thread',
    {action: 'delete', thread: 'Fix auth middleware'},
    bridge,
  );

  assert.equal(unconfirmedRes.ok, false);
  assert.equal(calls.length, 0);

  const confirmedRes = await executeVoiceTool(
    'manage_thread',
    {action: 'delete', thread: 'Fix auth middleware', confirmed: true},
    bridge,
  );

  assert.equal(confirmedRes.ok, true);
  assert.deepEqual(calls[0], {
    fn: 'manageThread',
    args: {action: 'delete', threadId: 't2', title: undefined},
  });
});

test('navigate_view validates capabilities and resolves settings aliases', async () => {
  const noChanges = makeBridge(
    makeSnapshot({
      capabilities: {
        canNewWorktree: false,
        canManageWorktrees: false,
        canOpenChanges: false,
        canOpenTodos: false,
        canOpenTerminal: true,
        canExport: true,
        canFork: false,
        hasActiveThread: true,
        isArchived: false,
      },
    }),
  );

  const changesRes = await executeVoiceTool(
    'navigate_view',
    {view: 'changes'},
    noChanges.bridge,
  );

  assert.equal(changesRes.ok, false);
  assert.ok(changesRes.detail?.includes('no uncommitted'));

  const todosRes = await executeVoiceTool(
    'navigate_view',
    {view: 'todos'},
    noChanges.bridge,
  );

  assert.equal(todosRes.ok, false);
  assert.ok(todosRes.detail?.includes('Feature flags'));

  const aliasRes = await executeVoiceTool(
    'navigate_view',
    {view: 'settings', settings_tab: 'general'},
    noChanges.bridge,
  );

  assert.equal(aliasRes.ok, true);
  assert.deepEqual(noChanges.calls[0], {
    fn: 'navigateView',
    args: {
      view: 'settings',
      settingsTab: 'editor',
      provider: undefined,
      section: undefined,
      workspaceId: undefined,
    },
  });

  const modsRes = await executeVoiceTool(
    'navigate_view',
    {view: 'settings', settings_tab: 'mods'},
    noChanges.bridge,
  );

  assert.equal(modsRes.ok, true);
  assert.deepEqual(noChanges.calls[1], {
    fn: 'navigateView',
    args: {
      view: 'settings',
      settingsTab: 'mods',
      provider: undefined,
      section: undefined,
      workspaceId: undefined,
    },
  });

  const modsDisabled = makeBridge(
    makeSnapshot({
      capabilities: {
        canNewWorktree: false,
        canManageWorktrees: false,
        canOpenChanges: false,
        canOpenTodos: false,
        canOpenMods: false,
        canOpenTerminal: false,
        canExport: false,
        canFork: false,
        hasActiveThread: true,
        isArchived: false,
      },
    }),
  );

  const modsBlocked = await executeVoiceTool(
    'navigate_view',
    {view: 'settings', settings_tab: 'mods'},
    modsDisabled.bridge,
  );

  assert.equal(modsBlocked.ok, false);
  assert.match(
    modsBlocked.detail ?? '',
    /Enable Mods under Settings → Feature flags/,
  );

  assert.equal(modsDisabled.calls.length, 0);

  const voiceRes = await executeVoiceTool(
    'navigate_view',
    {view: 'settings', settings_tab: 'voice'},
    noChanges.bridge,
  );

  assert.equal(voiceRes.ok, true);
  assert.deepEqual(noChanges.calls[2], {
    fn: 'navigateView',
    args: {
      view: 'settings',
      settingsTab: 'models',
      provider: undefined,
      section: 'Voice control',
      workspaceId: undefined,
    },
  });

  assert.equal(resolveSettingsTab('microphone'), 'models');
  assert.equal(resolveSettingsTab('speech'), 'models');
  assert.equal(resolveSettingsTab('mods'), 'mods');
});

test('voice-keyboard guards block Escape and Space PTT on interactive controls, modals, and shortcut capture', () => {
  const makeTarget = (
    tagName: string,
    selectorMatches = false,
    editable = false,
  ) =>
    ({
      tagName,
      isContentEditable: editable,
      closest: () => (selectorMatches ? {} : null),
    }) as unknown as EventTarget;

  assert.equal(isEditableTarget(makeTarget('input')), true);
  assert.equal(isEditableTarget(makeTarget('TEXTAREA')), true);
  assert.equal(isEditableTarget(makeTarget('select')), true);
  assert.equal(isEditableTarget(makeTarget('div', false, true)), true);
  assert.equal(isEditableTarget(makeTarget('button', true, false)), false);
  assert.equal(isEditableTarget(null), false);

  assert.equal(isInteractiveControlTarget(makeTarget('button', true)), true);
  assert.equal(isInteractiveControlTarget(makeTarget('div', true)), true);
  assert.equal(isInteractiveControlTarget(makeTarget('div', false)), false);

  // Escape: allowed on plain body/div, blocked when already consumed, in modal, capturing shortcut, or editing text.
  assert.equal(
    shouldHandleVoiceEscape({
      target: makeTarget('div', false),
      defaultPrevented: false,
      hasModal: false,
      capturingShortcut: false,
    }),
    true,
  );

  assert.equal(
    shouldHandleVoiceEscape({
      target: makeTarget('div', false),
      defaultPrevented: true,
      hasModal: false,
      capturingShortcut: false,
    }),
    false,
  );

  assert.equal(
    shouldHandleVoiceEscape({
      target: makeTarget('div', false),
      defaultPrevented: false,
      hasModal: true,
      capturingShortcut: false,
    }),
    false,
  );

  assert.equal(
    shouldHandleVoiceEscape({
      target: makeTarget('div', false),
      defaultPrevented: false,
      hasModal: false,
      capturingShortcut: true,
    }),
    false,
  );

  assert.equal(
    shouldHandleVoiceEscape({
      target: makeTarget('input', false),
      defaultPrevented: false,
      hasModal: false,
      capturingShortcut: false,
    }),
    false,
  );

  // PTT Space: blocked on repeat, interactive controls (button/switch/tab/combobox), modals, shortcut capture, or defaultPrevented.
  assert.equal(
    shouldHandleVoicePttDown({
      target: makeTarget('div', false),
      defaultPrevented: false,
      hasModal: false,
      capturingShortcut: false,
      repeat: false,
    }),
    true,
  );

  assert.equal(
    shouldHandleVoicePttDown({
      target: makeTarget('div', false),
      defaultPrevented: false,
      hasModal: false,
      capturingShortcut: false,
      repeat: true,
    }),
    false,
  );

  assert.equal(
    shouldHandleVoicePttDown({
      target: makeTarget('button', true),
      defaultPrevented: false,
      hasModal: false,
      capturingShortcut: false,
      repeat: false,
    }),
    false,
  );

  assert.equal(
    shouldHandleVoicePttDown({
      target: makeTarget('div', false),
      defaultPrevented: false,
      hasModal: false,
      capturingShortcut: true,
      repeat: false,
    }),
    false,
  );
});

test('runVoiceAppScript supports settings provider/section, project, memory scope, closeOverlay, and expanded settings.update', async () => {
  const {bridge, calls} = makeBridge(
    makeSnapshot({
      availableSettingsTabs: ['editor', 'models', 'flags', 'advanced'],
      capabilities: {
        canNewWorktree: true,
        canManageWorktrees: true,
        canOpenChanges: true,
        canOpenTodos: true,
        canOpenMods: true,
        canOpenTerminal: true,
        canExport: true,
        canFork: true,
        hasActiveThread: true,
        isArchived: false,
        hasOverlay: true,
      },
    }),
  );

  const navRes = await runVoiceAppScript({
    title: 'Open OpenAI settings and close overlay',
    code: `
      await app.view.navigate('settings', {
        settingsTab: 'models',
        provider: 'openai',
        section: 'Voice control',
      });
      await app.view.navigate('memory', {section: 'pending'});
      await app.view.navigate('project');
      await app.view.closeOverlay();
      await app.settings.update({
        voiceInputMode: 'ptt',
        voiceSpokenReplies: false,
        featureFlag: {id: 'mods', enabled: true},
      });
      return {tabs: app.state().availableSettingsTabs};
    `,
    bridge,
    executeTool: (name, args) => executeVoiceTool(name, args, bridge),
  });

  assert.equal(navRes.ok, true, `${navRes.summary}: ${navRes.detail ?? ''}`);
  assert.equal((navRes.data as {navigated?: boolean})?.navigated, true);
  assert.deepEqual(
    (navRes.data as {result?: {tabs?: string[]}})?.result?.tabs,
    ['editor', 'models', 'flags', 'advanced'],
  );

  assert.deepEqual(
    calls.map(c => c.fn),
    [
      'navigateView',
      'navigateView',
      'navigateView',
      'controlUi',
      'updateSettings',
    ],
  );

  assert.deepEqual(calls[0]?.args, {
    view: 'settings',
    settingsTab: 'models',
    provider: 'openai',
    section: 'Voice control',
    workspaceId: undefined,
  });

  assert.deepEqual(calls[1]?.args, {
    view: 'memory',
    settingsTab: undefined,
    provider: undefined,
    section: 'pending',
    workspaceId: undefined,
  });

  assert.deepEqual(calls[2]?.args, {
    view: 'project',
    settingsTab: undefined,
    provider: undefined,
    section: undefined,
    workspaceId: undefined,
  });

  assert.deepEqual(calls[3]?.args, {
    action: 'close_overlay',
    url: undefined,
    path: undefined,
    tab: undefined,
    panelTab: undefined,
  });

  assert.deepEqual(calls[4]?.args, {
    policy: undefined,
    network: undefined,
    theme: undefined,
    voiceInputMode: 'ptt',
    voiceSpokenReplies: false,
    featureFlag: {id: 'mods', enabled: true},
  });
});

test('voice instructions, tool labels, and view/settings label maps stay in sync', () => {
  const instructions = buildVoiceInstructions(
    makeSnapshot({
      availableSettingsTabs: ['editor', 'models', 'advanced'],
    }),
  );

  assert.match(instructions, /settingsTab: editor\|models\|advanced/);
  assert.match(instructions, /\|project\|/);
  assert.match(instructions, /app\.view\.closeOverlay\(\)/);

  assert.equal(
    describeVoiceToolCall('navigate_view', {view: 'project'}),
    'Opening workspace settings...',
  );

  assert.equal(
    describeVoiceToolCall('navigate_view', {view: 'conflicts'}),
    'Opening conflicts...',
  );

  assert.equal(VIEW_LABELS.project, 'Workspace settings');
  assert.equal(VIEW_LABELS.todos, 'Tasks');
  assert.equal(SETTINGS_TAB_LABELS.advanced, 'Advanced');
  assert.equal(SETTINGS_TAB_LABELS.flags, 'Feature flags');
});

test('runVoiceAppScript awaits bridge.waitForSync after navigation so closeOverlay sees the opened overlay', async () => {
  let hasOverlay = false;
  let syncCalls = 0;

  const base = makeBridge(makeSnapshot());
  const bridge: VoiceAppBridge = {
    ...base.bridge,
    navigateView: opts => {
      base.bridge.navigateView?.(opts);

      if (opts.view === 'settings') {
        setTimeout(() => {
          hasOverlay = true;
        }, 5);
      }
    },
    controlUi: opts => {
      base.bridge.controlUi?.(opts);

      if (opts.action === 'close_overlay') {
        if (!hasOverlay) {
          return {ok: false, summary: 'No overlay is open'};
        }

        hasOverlay = false;

        return {ok: true, summary: 'Closed overlay'};
      }
    },
    waitForSync: () =>
      new Promise(resolve => {
        syncCalls += 1;
        setTimeout(resolve, 15);
      }),
  };

  const res = await runVoiceAppScript({
    title: 'Open then close Settings',
    code: `
      await app.view.navigate('settings');
      const closed = await app.view.closeOverlay();
      return {closed};
    `,
    bridge,
    executeTool: (name, args, b) => executeVoiceTool(name, args, b),
  });

  assert.equal(res.ok, true, `${res.summary}: ${res.detail ?? ''}`);
  assert.equal(syncCalls, 1);
  assert.equal(hasOverlay, false);
});

test('navigate_view, control_ui, open_bot, set_model, and update_settings invoke bridge cleanly', async () => {
  const {bridge, calls} = makeBridge(makeSnapshot());

  await executeVoiceTool(
    'navigate_view',
    {view: 'settings', settings_tab: 'models'},
    bridge,
  );

  await executeVoiceTool(
    'control_ui',
    {action: 'open_browser', url: 'https://example.com'},
    bridge,
  );

  await executeVoiceTool(
    'control_ui',
    {action: 'switch_tab', tab: 'voice-hud'},
    bridge,
  );

  await executeVoiceTool(
    'open_bot',
    {bot: 'research', message: 'Check Linear'},
    bridge,
  );

  await executeVoiceTool(
    'set_model',
    {model: 'gpt-5', effort: 'high', subagent_model: 'default'},
    bridge,
  );

  await executeVoiceTool(
    'update_settings',
    {policy: 'auto', theme: 'dark'},
    bridge,
  );

  assert.deepEqual(calls, [
    {
      fn: 'navigateView',
      args: {
        view: 'settings',
        settingsTab: 'models',
        provider: undefined,
        section: undefined,
        workspaceId: undefined,
      },
    },
    {
      fn: 'controlUi',
      args: {
        action: 'open_browser',
        url: 'https://example.com',
        path: undefined,
        tab: undefined,
        panelTab: undefined,
      },
    },
    {
      fn: 'controlUi',
      args: {
        action: 'switch_tab',
        url: undefined,
        path: undefined,
        tab: 'voice-hud',
        panelTab: undefined,
      },
    },
    {
      fn: 'openBot',
      args: {botId: 'b1', message: 'Check Linear'},
    },
    {
      fn: 'setModel',
      args: {
        modelId: 'm2',
        effort: 'high',
        subagentModelId: null,
        subagentEffort: undefined,
      },
    },
    {
      fn: 'updateSettings',
      args: {
        policy: 'auto',
        network: undefined,
        theme: 'dark',
        voiceInputMode: undefined,
        voiceSpokenReplies: undefined,
        featureFlag: undefined,
      },
    },
  ]);
});

test('describeVoiceToolCall returns friendly in-flight status messages', () => {
  assert.equal(
    describeVoiceToolCall('navigate_view', {
      view: 'settings',
      settings_tab: 'models',
    }),
    'Opening settings (models)...',
  );

  assert.equal(
    describeVoiceToolCall('switch_thread', {waiting: true}),
    'Finding a waiting thread...',
  );

  assert.equal(
    describeVoiceToolCall('read_thread', {}),
    'Reading this thread...',
  );

  assert.equal(
    describeVoiceToolCall('navigate_view', {view: 'new_artifact'}),
    'Opening a new artifact...',
  );

  assert.equal(
    describeVoiceToolCall('control_ui', {
      action: 'set_panel_tab',
      panel_tab: 'changes',
    }),
    'Opening changes panel...',
  );

  assert.equal(
    describeVoiceToolCall('control_ui', {action: 'set_panel_tab'}),
    'Switching side panel tab...',
  );

  assert.equal(
    describeVoiceToolCall('control_ui', {action: 'toggle_sidebar'}),
    'Toggling sidebar...',
  );

  assert.equal(
    describeVoiceToolCall('control_ui', {action: 'go_back'}),
    'Going back...',
  );

  assert.equal(
    describeVoiceToolCall('control_ui', {action: 'go_forward'}),
    'Going forward...',
  );

  assert.equal(
    describeVoiceToolCall('control_ui', {action: 'focus_other_pane'}),
    'Switching pane...',
  );
});

test('buildVoiceInstructions and buildVoiceContextUpdate surface active view, tab, thread, and bot', () => {
  const snap = makeSnapshot({
    activeView: 'conversation',
    activeViewDetail: 'bot: Research Bot',
    activeBot: {id: 'b1', name: 'Research Bot'},
    activeTab: {
      id: 'tab-1',
      title: 'voice-hud.tsx',
      kind: 'file',
      active: true,
      detail: 'apps/desktop/src/renderer/src/features/voice/voice-hud.tsx',
      unsaved: true,
    },
    openTabs: [
      {
        id: 'tab-1',
        title: 'voice-hud.tsx',
        kind: 'file',
        active: true,
        detail: 'apps/desktop/src/renderer/src/features/voice/voice-hud.tsx',
        unsaved: true,
      },
      {
        id: 'tab-2',
        title: 'Terminal',
        kind: 'terminal',
        active: false,
        detail: '~/Projects/rokura',
      },
    ],
  });

  const instructions = buildVoiceInstructions(snap, false);
  assert.ok(
    instructions.includes('Active view/page: conversation (bot: Research Bot)'),
  );

  assert.ok(
    instructions.includes(
      'Active tab: "voice-hud.tsx" (file, apps/desktop/src/renderer/src/features/voice/voice-hud.tsx, unsaved)',
    ),
  );

  assert.ok(
    instructions.includes(
      'Active thread: Voice memo (t1, running: false) [bot: Research Bot]',
    ),
  );

  const update = buildVoiceContextUpdate(snap);
  assert.ok(update.includes('view=conversation (bot: Research Bot)'));
  assert.ok(update.includes('tab="voice-hud.tsx"'));
  assert.ok(update.includes('bot "Research Bot"'));
});

test('getVoiceActiveContextKey changes on focus shifts and ignores background list churn', () => {
  const base = makeSnapshot({
    activeTab: {id: 'tab-2', title: 'Terminal', kind: 'terminal', active: true},
  });

  const sameFocusDifferentThreads = makeSnapshot({
    activeTab: {id: 'tab-2', title: 'Terminal', kind: 'terminal', active: true},
    threads: base.threads.slice(0, 1),
  });

  assert.equal(
    getVoiceActiveContextKey(base),
    getVoiceActiveContextKey(sameFocusDifferentThreads),
  );

  const differentTab = makeSnapshot({
    activeTab: {
      id: 'tab-1',
      title: 'voice-hud.tsx',
      kind: 'file',
      active: true,
      detail: 'apps/desktop/src/renderer/src/features/voice/voice-hud.tsx',
    },
  });

  assert.notEqual(
    getVoiceActiveContextKey(base),
    getVoiceActiveContextKey(differentTab),
  );

  const differentView = makeSnapshot({
    activeView: 'settings:models',
    activeTab: null,
  });

  assert.notEqual(
    getVoiceActiveContextKey(base),
    getVoiceActiveContextKey(differentView),
  );
});

test('get_app_state and send_message include active context and guard archived threads', async () => {
  const snap = makeSnapshot({
    activeView: 'changes',
    activeViewDetail: '2 files',
    activeTab: {
      id: 'page:changes',
      title: 'Code Review',
      kind: 'page',
      active: true,
    },
    capabilities: {
      canNewWorktree: true,
      canManageWorktrees: true,
      canOpenChanges: true,
      canOpenTodos: true,
      canOpenTerminal: true,
      canExport: true,
      canFork: true,
      hasActiveThread: true,
      isArchived: true,
    },
  });

  const {bridge} = makeBridge(snap);
  const stateRes = await executeVoiceTool('get_app_state', {}, bridge);
  assert.equal(stateRes.ok, true);
  assert.equal(stateRes.data?.activeView, 'changes');
  assert.equal(stateRes.data?.activeViewDetail, '2 files');
  assert.deepEqual(stateRes.data?.activeTab, {
    id: 'page:changes',
    title: 'Code Review',
    kind: 'page',
    detail: undefined,
    unsaved: undefined,
  });

  const archivedSend = await executeVoiceTool(
    'send_message',
    {text: 'Please fix this'},
    bridge,
  );

  assert.equal(archivedSend.ok, false);
  assert.match(archivedSend.summary, /archived/i);
});

test('buildVoiceInstructions defaults to silent HUD mode without spoken preambles and keeps spoken mode snappy', () => {
  const snap = makeSnapshot();
  const silent = buildVoiceInstructions(snap);
  assert.match(silent, /Spoken replies are OFF \(silent HUD mode\)/);
  assert.match(
    silent,
    /do not speak aloud or emit conversational\/spoken-style preambles/i,
  );

  const spoken = buildVoiceInstructions(snap, true);
  assert.match(
    spoken,
    /Spoken replies are ON: speak briskly and keep replies snappy/,
  );
});

test('split panes, editor selection, and composer tray surface in instructions, updates, and focus key', () => {
  const base = makeSnapshot({
    activeTab: {id: 'chat', title: 'Chat', kind: 'chat', active: true},
  });

  const rich = makeSnapshot({
    activeTab: {id: 'chat', title: 'Chat', kind: 'chat', active: true},
    visibleTabs: [
      {id: 'chat', title: 'Chat', kind: 'chat', active: true},
      {
        id: 'tab-1',
        title: 'app.tsx',
        kind: 'file',
        active: false,
        detail: 'apps/desktop/src/renderer/src/app/app.tsx',
      },
    ],
    activeSelection: {
      path: 'apps/desktop/src/renderer/src/app/app.tsx',
      startLine: 40,
      endLine: 52,
      preview: 'const visibleTabs = ...',
      diff: true,
    },
    composerState: {
      hasDraft: true,
      draftPreview: 'Please simplify this',
      attachmentCount: 1,
      pendingCommentsCount: 2,
    },
  });

  assert.notEqual(
    getVoiceActiveContextKey(base),
    getVoiceActiveContextKey(rich),
  );

  const instructions = buildVoiceInstructions(rich);
  assert.ok(instructions.includes('Split view panes:'));
  assert.ok(instructions.includes('app.tsx'));
  assert.ok(
    instructions.includes(
      'Active selection: apps/desktop/src/renderer/src/app/app.tsx lines 40-52 (diff)',
    ),
  );

  assert.ok(instructions.includes('2 pending review comment(s)/quote(s)'));
  assert.ok(instructions.includes('unsent draft ("Please simplify this")'));

  const update = buildVoiceContextUpdate(rich);
  assert.ok(update.includes('visiblePanes=Chat[chat,focused] + app.tsx[file]'));
  assert.ok(
    update.includes(
      'selection=apps/desktop/src/renderer/src/app/app.tsx:40-52',
    ),
  );

  assert.ok(
    update.includes('composer=draft, 1 attachments, 2 pending comments'),
  );
});

test('read_active_tab, background read_thread, composer flags on send_message, and nav/pane control_ui', async () => {
  const snap = makeSnapshot();
  const {bridge, calls} = makeBridge(snap);
  let readTabArg: {tab?: string} | undefined;
  let readThreadArg: number | {limit?: number; threadId?: string} | undefined;

  bridge.readActiveTab = opts => {
    readTabArg = opts;

    return {
      ok: true,
      summary: 'Read app.tsx',
      data: {
        kind: 'file',
        path: 'src/app.tsx',
        excerpt: 'export function App() {}',
      },
    };
  };

  bridge.readThread = opts => {
    readThreadArg = opts;

    return {
      threadId: 't2',
      title: 'Fix login redirect',
      running: false,
      status: 'waiting',
      messages: [{role: 'assistant', text: 'Waiting on approval.'}],
      pendingApproval: null,
      changesCount: 1,
    };
  };

  const tabRes = await executeVoiceTool(
    'read_active_tab',
    {tab: 'app.tsx'},
    bridge,
  );

  assert.equal(tabRes.ok, true);
  assert.deepEqual(readTabArg, {tab: 'app.tsx'});
  assert.equal(
    describeVoiceToolCall('read_active_tab', {tab: 'app.tsx'}),
    'Reading app.tsx...',
  );

  const bgRead = await executeVoiceTool(
    'read_thread',
    {query: 'auth middleware', limit: 4},
    bridge,
  );

  assert.equal(bgRead.ok, true);
  assert.deepEqual(readThreadArg, {limit: 4, threadId: 't2'});
  assert.equal(
    describeVoiceToolCall('read_thread', {query: 'auth middleware'}),
    'Reading "auth middleware"...',
  );

  const missingBg = await executeVoiceTool(
    'read_thread',
    {query: 'nonexistent xyz thread'},
    bridge,
  );

  assert.equal(missingBg.ok, false);

  const sendRes = await executeVoiceTool(
    'send_message',
    {
      text: 'Apply these',
      include_pending_comments: true,
      include_draft: true,
    },
    bridge,
  );

  assert.equal(sendRes.ok, true);
  const sendCall = calls.find(c => c.fn === 'sendMessage');
  assert.deepEqual(sendCall?.args, {
    text: 'Apply these',
    threadId: undefined,
    mode: undefined,
    includePendingComments: true,
    includeDraft: true,
  });

  const paneRes = await executeVoiceTool(
    'control_ui',
    {action: 'focus_other_pane'},
    bridge,
  );

  assert.equal(paneRes.ok, true);
  assert.equal(paneRes.summary, 'Focused other pane');

  const backRes = await executeVoiceTool(
    'control_ui',
    {action: 'go_back'},
    bridge,
  );

  assert.equal(backRes.ok, true);
  assert.equal(backRes.summary, 'Went back');

  const fwdRes = await executeVoiceTool(
    'control_ui',
    {action: 'go_forward'},
    bridge,
  );

  assert.equal(fwdRes.ok, true);
  assert.equal(fwdRes.summary, 'Went forward');
});

test('active editor selection store updates, clips, deduplicates, and notifies subscribers', () => {
  let notifications = 0;
  const off = subscribeActiveEditorSelection(() => {
    notifications++;
  });

  setActiveEditorSelection(null);
  const startNotifications = notifications;

  setActiveEditorSelection({
    path: 'src/index.ts',
    startLine: 10,
    endLine: 15,
    text: 'const x = 1;',
  });

  assert.equal(notifications, startNotifications + 1);
  assert.equal(getActiveEditorSelection()?.path, 'src/index.ts');
  assert.equal(getActiveEditorSelection()?.startLine, 10);

  // Deduplicate identical selection
  setActiveEditorSelection({
    path: 'src/index.ts',
    startLine: 10,
    endLine: 15,
    text: 'const x = 1;',
  });

  assert.equal(notifications, startNotifications + 1);

  setActiveEditorSelection(null);
  assert.equal(getActiveEditorSelection(), null);
  assert.equal(notifications, startNotifications + 2);
  off();
});

test('utterance turn anchor routes implicit voice actions to the thread/project where speech started', async () => {
  const startedOnA = makeSnapshot({
    activeWorkspaceId: 'p1',
    activeProjectName: 'rokura',
    activeThreadId: 't1',
    activeThreadTitle: 'Voice memo',
    activeThreadRunning: true,
    pendingApproval: {
      id: 'req-a',
      kind: 'tool',
      summary: 'Run tests',
    },
  });

  const movedToB = makeSnapshot({
    activeWorkspaceId: 'p2',
    activeProjectName: 'n8n-cloud',
    activeThreadId: 't2',
    activeThreadTitle: 'Fix auth middleware',
    activeThreadRunning: false,
    pendingApproval: null,
  });

  const {bridge, calls} = makeBridge(movedToB);
  bridge.getTurnSnapshot = () => startedOnA;

  // send_message without explicit thread goes to t1 (where user started speaking)
  const sendRes = await executeVoiceTool(
    'send_message',
    {text: 'Ship it'},
    bridge,
  );

  assert.equal(sendRes.ok, true);
  assert.match(sendRes.summary, /to Voice memo/);
  assert.deepEqual(calls.find(c => c.fn === 'sendMessage')?.args, {
    text: 'Ship it',
    threadId: 't1',
    mode: undefined,
  });

  // Explicit thread name still overrides the turn anchor
  const explicitSend = await executeVoiceTool(
    'send_message',
    {text: 'Check auth', thread: 'Fix auth middleware'},
    bridge,
  );

  assert.equal(explicitSend.ok, true);
  assert.equal(
    (calls.filter(c => c.fn === 'sendMessage')[1]?.args as {threadId?: string})
      ?.threadId,
    't2',
  );

  // stop_turn stops t1
  const stopRes = await executeVoiceTool('stop_turn', {}, bridge);
  assert.equal(stopRes.ok, true);
  assert.equal(calls.find(c => c.fn === 'stopTurn')?.args, 't1');

  // respond_to_approval targets t1's approval
  const approveRes = await executeVoiceTool(
    'respond_to_approval',
    {approved: true},
    bridge,
  );

  assert.equal(approveRes.ok, true);
  assert.deepEqual(calls.find(c => c.fn === 'respondToApproval')?.args, {
    requestId: 'req-a',
    approved: true,
    note: undefined,
    remember: false,
    threadId: 't1',
  });

  // manage_thread without explicit thread targets t1
  const archiveRes = await executeVoiceTool(
    'manage_thread',
    {action: 'archive'},
    bridge,
  );

  assert.equal(archiveRes.ok, true);
  assert.deepEqual(calls.find(c => c.fn === 'manageThread')?.args, {
    action: 'archive',
    threadId: 't1',
    title: undefined,
  });

  // read_thread without explicit thread targets t1
  const readRes = await executeVoiceTool('read_thread', {}, bridge);
  assert.equal(readRes.ok, true);
  assert.deepEqual(calls.find(c => c.fn === 'readThread')?.args, {
    limit: 6,
    threadId: 't1',
  });

  // new_thread and new_worktree default to p1 (where user started speaking)
  await executeVoiceTool('new_thread', {}, bridge);
  assert.equal(
    (calls.find(c => c.fn === 'newThread')?.args as {workspaceId?: string})
      ?.workspaceId,
    'p1',
  );

  await executeVoiceTool('new_worktree', {}, bridge);
  assert.equal(calls.find(c => c.fn === 'newWorktree')?.args, 'p1');
});

test('run_terminal_command executes or types directly in terminal and guards unavailable/empty cases', async () => {
  const snap = makeSnapshot();
  const {bridge} = makeBridge(snap);
  const termCalls: Array<Record<string, unknown>> = [];

  bridge.runTerminalCommand = async opts => {
    termCalls.push(opts as unknown as Record<string, unknown>);
  };

  // Default submit=true runs the command and strips trailing newline
  const runRes = await executeVoiceTool(
    'run_terminal_command',
    {command: 'pnpm test\n'},
    bridge,
  );

  assert.equal(runRes.ok, true);
  assert.match(runRes.summary, /Ran in terminal: "pnpm test"/);
  assert.deepEqual(termCalls[0], {
    command: 'pnpm test',
    submit: true,
    tab: undefined,
    newTab: false,
    workspaceId: 'p1',
    threadId: 't1',
    checkoutKey: undefined,
  });

  // submit=false types without pressing Enter, and passes tab/new_tab
  const typeRes = await executeVoiceTool(
    'run_terminal_command',
    {command: 'git status', submit: false, tab: 'Terminal 2', new_tab: true},
    bridge,
  );

  assert.equal(typeRes.ok, true);
  assert.match(typeRes.summary, /Typed in terminal: "git status"/);
  assert.deepEqual(termCalls[1], {
    command: 'git status',
    submit: false,
    tab: 'Terminal 2',
    newTab: true,
    workspaceId: 'p1',
    threadId: 't1',
    checkoutKey: undefined,
  });

  // Empty command fails cleanly
  const emptyRes = await executeVoiceTool(
    'run_terminal_command',
    {command: '   '},
    bridge,
  );

  assert.equal(emptyRes.ok, false);
  assert.match(emptyRes.summary, /Empty command/);

  // Unavailable terminal capability fails cleanly
  const noTermSnap = makeSnapshot({
    capabilities: {...snap.capabilities!, canOpenTerminal: false},
  });

  const {bridge: noTermBridge} = makeBridge(noTermSnap);

  noTermBridge.runTerminalCommand = async () => {};

  const blocked = await executeVoiceTool(
    'run_terminal_command',
    {command: 'ls'},
    noTermBridge,
  );

  assert.equal(blocked.ok, false);
  assert.match(blocked.summary, /Terminal unavailable/);

  assert.equal(
    describeVoiceToolCall('run_terminal_command', {command: 'ls'}),
    'Running in terminal...',
  );

  assert.equal(
    describeVoiceToolCall('run_terminal_command', {
      command: 'ls',
      submit: false,
    }),
    'Typing in terminal...',
  );
});

test('send_message distinguishes queued/steered chat messages when thread is running', async () => {
  const runningSnap = makeSnapshot({activeThreadRunning: true});
  const {bridge} = makeBridge(runningSnap);

  const queued = await executeVoiceTool(
    'send_message',
    {text: 'Run tests next'},
    bridge,
  );

  assert.equal(queued.ok, true);
  assert.match(queued.summary, /^Queued in Chat:/);
  assert.equal(queued.data?.sentToChatThread, true);
  assert.equal(queued.data?.queued, true);

  const steered = await executeVoiceTool(
    'send_message',
    {text: 'Switch approach', mode: 'steer'},
    bridge,
  );

  assert.equal(steered.ok, true);
  assert.match(steered.summary, /^Steered Chat:/);
  assert.equal(steered.data?.steered, true);
});

test('buildVoiceInstructions separates voice session requests from Chat thread context and enforces terminal/honesty rules', () => {
  const snap = makeSnapshot({
    activeThreadContext: {
      messageCount: 4,
      lastUserMessage: 'Fix the flaky test in CI',
      lastAssistantMessage: 'I updated the retry logic.',
      changesCount: 1,
    },
    recentVoiceTurns: [
      {
        userRequest: 'Run git status in the terminal',
        actions: [
          {
            tool: 'run_terminal_command',
            summary: 'Ran in Terminal: "git status"',
            ok: true,
          },
        ],
      },
    ],
  });

  const instructions = buildVoiceInstructions(snap, false);
  assert.match(instructions, /run_terminal_command/);
  assert.match(instructions, /never silently queue a Chat message/i);
  assert.match(instructions, /do NOT call read_thread/i);
  assert.ok(
    instructions.includes(
      'Recent voice requests in this session (what the user asked YOU, separate from the Chat thread):',
    ),
  );

  assert.ok(
    instructions.includes(
      '- User asked: "Run git status in the terminal" -> run_terminal_command (Ran in Terminal: "git status")',
    ),
  );

  assert.ok(
    instructions.includes(
      'Active Chat thread context (coding agent conversation, NOT your voice session):',
    ),
  );
});

test('VOICE_TOOLS uses the lean hybrid tool set with run_app_script', () => {
  const names = VOICE_TOOLS.map(t => t.name).sort();
  assert.deepEqual(names, [
    'answer_question',
    'end_voice_session',
    'respond_to_approval',
    'run_app_script',
    'run_terminal_command',
    'send_message',
    'stop_turn',
    'switch_thread',
  ]);

  assert.equal(
    describeVoiceToolCall('run_app_script', {title: 'Stage and commit'}),
    'Stage and commit...',
  );
});

test('run_app_script executes multi-step chains, composer drafts, git actions, and tracks navigation', async () => {
  const calls: string[] = [];
  const drafts: Array<{text: string; mode?: string}> = [];
  const gitOps: Array<{action: string; message?: string}> = [];
  const base = makeBridge(makeSnapshot());
  const bridge: VoiceAppBridge = {
    ...base.bridge,
    openThread: id => {
      calls.push(`openThread:${id}`);
    },
    runTerminalCommand: opts => {
      calls.push(`term:${opts.command}`);

      return {ok: true, summary: `Ran in Terminal: "${opts.command}"`};
    },
    setComposerDraft: opts => {
      drafts.push(opts);

      return {ok: true, summary: 'Updated composer draft'};
    },
    gitAction: opts => {
      gitOps.push(opts);

      return {ok: true, summary: `git:${opts.action}`};
    },
    readCurrentView: () => ({
      ok: true,
      summary: 'Changes view (2 files)',
      data: {view: 'changes', totalFiles: 2},
    }),
  };

  const multi = await executeVoiceTool(
    'run_app_script',
    {
      title: 'Switch and run tests',
      code: `
        await app.threads.switch('Fix auth');
        await app.terminal.run('pnpm test');
        const view = await app.view.read();
        return {view: view.summary};
      `,
    },
    bridge,
  );

  assert.equal(multi.ok, true);
  assert.deepEqual(calls, ['openThread:t2', 'term:pnpm test']);
  assert.equal(multi.data?.navigated, true);
  assert.deepEqual(multi.data?.result, {view: 'Changes view (2 files)'});

  // Also handles models wrapping scripts in `async () => { ... }`
  const wrapped = await executeVoiceTool(
    'run_app_script',
    {
      title: 'Draft and stage',
      code: `async () => {
        await app.composer.setDraft('Please add unit tests');
        await app.git.stageAll();
        await app.git.commit('fix voice');
        return {done: true};
      }`,
    },
    bridge,
  );

  assert.equal(wrapped.ok, true);
  assert.deepEqual(drafts, [{text: 'Please add unit tests', mode: 'replace'}]);
  assert.deepEqual(gitOps, [
    {action: 'stage_all'},
    {action: 'commit', message: 'fix voice'},
  ]);

  assert.deepEqual(wrapped.data?.result, {done: true});
});

test('run_app_script returns structured errors on syntax or runtime failure', async () => {
  const {bridge} = makeBridge(makeSnapshot());
  const bad = await executeVoiceTool(
    'run_app_script',
    {
      title: 'Broken script',
      code: 'throw new Error("boom");',
    },
    bridge,
  );

  assert.equal(bad.ok, false);
  assert.equal(bad.summary, 'Script error: Broken script');
  assert.equal(bad.detail, 'boom');
});

test('buildVoiceInstructions includes assistantReply in recent voice turns and run_app_script API docs', () => {
  const snap = makeSnapshot({
    recentVoiceTurns: [
      {
        userRequest: 'Stage all changes',
        actions: [
          {tool: 'run_app_script', summary: 'Staged 2 files', ok: true},
        ],
        assistantReply: 'Staged 2 files.',
      },
    ],
  });

  const instructions = buildVoiceInstructions(snap, false);
  assert.ok(instructions.includes('run_app_script `app` API'));
  assert.ok(
    instructions.includes(
      '- User asked: "Stage all changes" -> run_app_script (Staged 2 files) | You replied: "Staged 2 files."',
    ),
  );

  const ctxUpdate = buildVoiceContextUpdate(snap);
  assert.ok(ctxUpdate.includes('recentVoiceRequests=["Stage all changes"'));

  const keyBefore = getVoiceActiveContextKey(makeSnapshot());
  const keyAfter = getVoiceActiveContextKey(snap);
  assert.notEqual(keyBefore, keyAfter);
});

test('run_app_script interpreter is isolated from renderer globals and prototype escapes', async () => {
  const {bridge} = makeBridge(makeSnapshot());

  const winAccess = await executeVoiceTool(
    'run_app_script',
    {title: 'Check window', code: 'return window.location;'},
    bridge,
  );

  assert.equal(winAccess.ok, false);
  assert.match(winAccess.detail ?? '', /window is not defined/);

  const protoEscape = await executeVoiceTool(
    'run_app_script',
    {
      title: 'Check constructor',
      code: 'return ({}).constructor.constructor("return 1")();',
    },
    bridge,
  );

  assert.equal(protoEscape.ok, false);
  assert.match(protoEscape.detail ?? '', /not allowed/);

  // Conditional statements inside sync array callbacks (e.g. filter) must execute, not be skipped.
  const filtered = await executeVoiceTool(
    'run_app_script',
    {
      title: 'Filter with if',
      code: `
        const list = app.threads.list();
        return list.filter(t => {
          if (t.id === 't1') return false;
          return true;
        }).map(t => t.id);
      `,
    },
    bridge,
  );

  assert.equal(filtered.ok, true);
  assert.deepEqual(filtered.data?.result, ['t2', 't3']);
});

test('run_terminal_command rejects embedded line breaks when submit is false and passes anchored checkout ids', async () => {
  const received: Array<Record<string, unknown>> = [];
  const base = makeBridge(
    makeSnapshot({activeWorkspaceId: 'p1', activeThreadId: 't1'}),
  );

  const bridge: VoiceAppBridge = {
    ...base.bridge,
    runTerminalCommand: opts => {
      received.push(opts as unknown as Record<string, unknown>);

      return {ok: true, summary: 'ok'};
    },
  };

  const multiline = await executeVoiceTool(
    'run_terminal_command',
    {command: 'echo first\necho second', submit: false},
    bridge,
  );

  assert.equal(multiline.ok, false);
  assert.match(multiline.summary, /multi-line/i);
  assert.equal(received.length, 0);

  const single = await executeVoiceTool(
    'run_terminal_command',
    {command: 'git status', submit: true},
    bridge,
  );

  assert.equal(single.ok, true);
  assert.equal(received[0]?.workspaceId, 'p1');
  assert.equal(received[0]?.threadId, 't1');
});

test('run_app_script exposes data fields directly on read results while keeping data wrapper', async () => {
  const base = makeBridge(makeSnapshot());
  const bridge: VoiceAppBridge = {
    ...base.bridge,
    readThread: () => ({
      threadId: 't2',
      title: 'Auth middleware',
      running: false,
      status: 'idle',
      messages: [
        {role: 'user', text: 'Check token refresh'},
        {role: 'assistant', text: 'Increased clock skew leeway to 60s.'},
      ],
      pendingApproval: null,
      changesCount: 1,
    }),
    readCurrentView: () => ({
      ok: true,
      summary: 'Conversation view',
      data: {view: 'conversation', activeThread: 't2'},
    }),
    gitAction: () => ({
      ok: true,
      summary: '1 modified',
      data: {branch: 'main', modified: ['a.ts']},
    }),
  };

  const res = await executeVoiceTool(
    'run_app_script',
    {
      title: 'Read unwrapped data',
      code: `
        const t = await app.threads.read('t2');
        const v = await app.view.read();
        const g = await app.git.status();
        return {
          directLast: t.messages[t.messages.length - 1].text,
          nestedLast: t.data.messages[t.data.messages.length - 1].text,
          view: v.view,
          branch: g.branch,
          ok: t.ok && v.ok && g.ok,
        };
      `,
    },
    bridge,
  );

  assert.equal(res.ok, true);
  assert.deepEqual(res.data?.result, {
    directLast: 'Increased clock skew leeway to 60s.',
    nestedLast: 'Increased clock skew leeway to 60s.',
    view: 'conversation',
    branch: 'main',
    ok: true,
  });

  // Returning a full read result with 6 x 300-char messages must not duplicate
  // data during JSON serialization and hit the 3,500-char truncation cap.
  const largeBridge: VoiceAppBridge = {
    ...base.bridge,
    readThread: () => ({
      threadId: 't2',
      title: 'Auth middleware',
      running: false,
      status: 'idle',
      messages: Array.from({length: 6}, (_, i) => ({
        role: i % 2 === 0 ? 'user' : 'assistant',
        text: `msg-${i}-${'x'.repeat(290)}`,
      })),
      pendingApproval: null,
      changesCount: 1,
    }),
  };

  const fullRes = await executeVoiceTool(
    'run_app_script',
    {
      title: 'Return full read',
      code: "return await app.threads.read('t2');",
    },
    largeBridge,
  );

  assert.equal(fullRes.ok, true);
  const returned = fullRes.data?.result as Record<string, unknown>;
  assert.equal(returned.truncated, undefined);
  assert.equal(
    ((returned.data as {messages?: unknown[]})?.messages ?? []).length,
    6,
  );

  assert.equal('messages' in returned, false);
});

test('Settings tab aliases include advanced and navigate_view gates unavailable tabs', async () => {
  assert.equal(resolveSettingsTab('advanced'), 'advanced');
  assert.equal(resolveSettingsTab('factory reset'), 'advanced');
  assert.equal(resolveSettingsTab('import'), 'advanced');
  assert.equal(resolveSettingsTab('feature flags'), 'flags');
  assert.equal(SETTINGS_TAB_LABELS.mcp, 'MCP');
  assert.equal(SETTINGS_TAB_LABELS.flags, 'Feature flags');
  assert.equal(SETTINGS_TAB_LABELS.advanced, 'Advanced');

  const snap = makeSnapshot({
    availableSettingsTabs: ['editor', 'models', 'agent', 'flags'],
  });

  const {bridge, calls} = makeBridge(snap);

  // Disabled / desktop-only tab returns an error instead of silently redirecting.
  const deniedCloud = await executeVoiceTool(
    'navigate_view',
    {view: 'settings', settings_tab: 'cloud'},
    bridge,
  );

  assert.equal(deniedCloud.ok, false);
  assert.match(deniedCloud.summary, /Account & Cloud/i);
  assert.equal(calls.length, 0);

  const deniedAdvanced = await executeVoiceTool(
    'navigate_view',
    {view: 'settings', settings_tab: 'advanced'},
    bridge,
  );

  assert.equal(deniedAdvanced.ok, false);
  assert.match(deniedAdvanced.detail ?? '', /desktop app/i);

  // Asking for "voice" settings infers the Voice control section under Models.
  const voiceNav = await executeVoiceTool(
    'navigate_view',
    {view: 'settings', settings_tab: 'voice'},
    bridge,
  );

  assert.equal(voiceNav.ok, true);
  assert.deepEqual(calls[0], {
    fn: 'navigateView',
    args: {
      view: 'settings',
      settingsTab: 'models',
      provider: undefined,
      section: 'Voice control',
      workspaceId: undefined,
    },
  });

  // Opening a provider sub-page under Models passes provider through.
  const providerNav = await executeVoiceTool(
    'navigate_view',
    {view: 'settings', provider: 'OpenAI'},
    bridge,
  );

  assert.equal(providerNav.ok, true);
  assert.deepEqual(calls[1], {
    fn: 'navigateView',
    args: {
      view: 'settings',
      settingsTab: 'models',
      provider: 'OpenAI',
      section: undefined,
      workspaceId: undefined,
    },
  });
});

test('close_overlay, conflicts gating, and expanded update_settings work via run_app_script', async () => {
  const snap = makeSnapshot({
    activeView: 'settings:models',
    capabilities: {
      canNewWorktree: true,
      canManageWorktrees: true,
      canOpenChanges: true,
      canOpenConflicts: false,
      canOpenTodos: true,
      canOpenTerminal: true,
      canExport: true,
      canFork: true,
      hasActiveThread: true,
      isArchived: false,
      hasOverlay: true,
    },
  });

  const {bridge, calls} = makeBridge(snap);

  const projectNav = await executeVoiceTool(
    'navigate_view',
    {view: 'project'},
    bridge,
  );

  assert.equal(projectNav.ok, true);
  assert.equal(calls.at(-1)?.fn, 'navigateView');
  assert.equal((calls.at(-1)?.args as {view?: string})?.view, 'project');

  const memoryPending = await executeVoiceTool(
    'navigate_view',
    {view: 'memory', section: 'pending'},
    bridge,
  );

  assert.equal(memoryPending.ok, true);
  assert.equal((calls.at(-1)?.args as {section?: string})?.section, 'pending');

  calls.length = 0;

  const noConflicts = await executeVoiceTool(
    'navigate_view',
    {view: 'conflicts'},
    bridge,
  );

  assert.equal(noConflicts.ok, false);
  assert.match(noConflicts.summary, /no merge conflicts/i);

  const closed = await executeVoiceTool(
    'run_app_script',
    {
      title: 'Close overlay',
      code: 'return await app.view.closeOverlay();',
    },
    bridge,
  );

  assert.equal(closed.ok, true);
  assert.equal(calls[0]?.fn, 'controlUi');
  assert.deepEqual(calls[0]?.args, {
    action: 'close_overlay',
    url: undefined,
    path: undefined,
    tab: undefined,
    panelTab: undefined,
  });

  const updated = await executeVoiceTool(
    'run_app_script',
    {
      title: 'Update voice prefs and flag',
      code: "return await app.settings.update({voiceInputMode: 'ptt', voiceSpokenReplies: true, featureFlag: {id: 'mods', enabled: true}});",
    },
    bridge,
  );

  assert.equal(updated.ok, true);
  assert.equal(calls[1]?.fn, 'updateSettings');
  assert.deepEqual(calls[1]?.args, {
    policy: undefined,
    network: undefined,
    theme: undefined,
    voiceInputMode: 'ptt',
    voiceSpokenReplies: true,
    featureFlag: {id: 'mods', enabled: true},
  });
});

test('voice keyboard guards prevent Escape and Space PTT collisions', () => {
  const inputTarget = {tagName: 'INPUT'} as unknown as EventTarget;
  const switchTarget = {
    tagName: 'BUTTON',
    closest: (sel: string) => (sel.includes('button') ? {} : null),
  } as unknown as EventTarget;

  const pageTarget = {
    tagName: 'DIV',
    closest: () => null,
  } as unknown as EventTarget;

  assert.equal(isEditableTarget(inputTarget), true);
  assert.equal(isEditableTarget(switchTarget), false);
  assert.equal(isInteractiveControlTarget(switchTarget), true);
  assert.equal(isInteractiveControlTarget(pageTarget), false);

  // Escape is blocked when defaultPrevented (e.g. SettingsPage handled it), modal open, or capturing shortcuts.
  assert.equal(
    shouldHandleVoiceEscape({
      target: pageTarget,
      defaultPrevented: true,
      hasModal: false,
      capturingShortcut: false,
    }),
    false,
  );

  assert.equal(
    shouldHandleVoiceEscape({
      target: pageTarget,
      defaultPrevented: false,
      hasModal: false,
      capturingShortcut: true,
    }),
    false,
  );

  assert.equal(
    shouldHandleVoiceEscape({
      target: pageTarget,
      defaultPrevented: false,
      hasModal: false,
      capturingShortcut: false,
    }),
    true,
  );

  // Space PTT is blocked on interactive controls (switches, buttons, tabs), repeat, modal, or shortcut capture.
  assert.equal(
    shouldHandleVoicePttDown({
      target: switchTarget,
      defaultPrevented: false,
      repeat: false,
      hasModal: false,
      capturingShortcut: false,
    }),
    false,
  );

  assert.equal(
    shouldHandleVoicePttDown({
      target: pageTarget,
      defaultPrevented: false,
      repeat: false,
      hasModal: false,
      capturingShortcut: true,
    }),
    false,
  );

  assert.equal(
    shouldHandleVoicePttDown({
      target: pageTarget,
      defaultPrevented: false,
      repeat: false,
      hasModal: false,
      capturingShortcut: false,
    }),
    true,
  );
});

test('worktree and side panel tools pass on why the app says no, not a guess of their own', async () => {
  // As from Settings: the sidebar's dialogs are off screen, though the workspace is a git repository.
  const snap = makeSnapshot();
  snap.capabilities = {
    ...snap.capabilities!,
    canNewWorktree: false,
    canManageWorktrees: false,
  };

  const {bridge} = makeBridge(snap);

  const no = {
    ok: false,
    summary: 'Unavailable here',
    detail: 'Go back to the workspace first.',
  };

  bridge.newWorktree = () => no;
  bridge.manageWorktrees = () => no;
  bridge.controlUi = () => no;

  assert.deepEqual(await executeVoiceTool('new_worktree', {}, bridge), no);
  assert.deepEqual(await executeVoiceTool('manage_worktrees', {}, bridge), no);

  for (const action of [
    'toggle_panel',
    'open_panel',
    'close_panel',
    'set_panel_tab',
    'dock_panel_right',
    'dock_panel_left',
    'dock_panel_bottom',
  ])
    assert.deepEqual(
      await executeVoiceTool(
        'control_ui',
        {action, panel_tab: 'files'},
        bridge,
      ),
      no,
      action,
    );
});

test('set_panel_tab trims panel_tab and forwards bot panel tabs', async () => {
  const seen: Array<{action: string; panelTab?: string}> = [];
  const {bridge} = makeBridge(makeSnapshot());

  bridge.controlUi = opts => {
    seen.push({action: opts.action, panelTab: opts.panelTab});
  };

  const trimmed = await executeVoiceTool(
    'control_ui',
    {action: 'set_panel_tab', panel_tab: '  folders  '},
    bridge,
  );

  assert.equal(trimmed.ok, true);
  assert.equal(trimmed.summary, 'Opened folders panel');

  await executeVoiceTool(
    'control_ui',
    {action: 'set_panel_tab', panel_tab: '   '},
    bridge,
  );

  assert.deepEqual(seen, [
    {action: 'set_panel_tab', panelTab: 'folders'},
    {action: 'set_panel_tab', panelTab: undefined},
  ]);
});
