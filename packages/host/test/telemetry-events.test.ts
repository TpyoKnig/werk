import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe, it} from 'node:test';

import {
  createTelemetryClient,
  type TelemetryAdapter,
} from '@n8n-werk/telemetry';

import {type AppContext, classifyToolError} from '../src/app-context';
import {botHandlers} from '../src/handlers/bot-handlers';
import {fileHandlers} from '../src/handlers/file-handlers';
import {issueHandlers} from '../src/handlers/issue-handlers';
import {modHandlers} from '../src/handlers/mod-handlers';
import {scratchpadHandlers} from '../src/handlers/scratchpad-handlers';
import {scriptsHandlers} from '../src/handlers/scripts-handlers';
import {todoHandlers} from '../src/handlers/todo-handlers';
import {scratchpadTools} from '../src/scratchpad/scratchpad-tool';

function createRecorder() {
  const captured: Array<{event: string; properties: Record<string, unknown>}> =
    [];

  const adapter: TelemetryAdapter = {
    name: 'recorder',
    capture(event, properties) {
      captured.push({event, properties});
    },
    identify() {},
    reset() {},
    captureException() {},
    setSuperProperties() {},
    setEnabled() {},
    async flush() {},
    async shutdown() {},
  };

  const telemetry = createTelemetryClient({adapter, enabled: true});

  return {telemetry, captured};
}

describe('End-to-end telemetry emission & scrubbing', () => {
  it('todoHandlers emits todo_action and throws synchronously when flag is off', async () => {
    const {telemetry, captured} = createRecorder();
    let enabled = false;
    const todos = {
      snapshot: () => ({}),
      sync: async () => ({}),
      create: async () => ({id: 't1'}),
      update: async () => ({id: 't1'}),
      delete: async () => true,
      runInLoop: async () => ({threadId: 'th1'}),
      reply: async () => ({}),
      moveThread: async () => ({}),
      unlinkThread: async () => ({}),
      postComment: async () => ({}),
      updateSource: () => ({}),
    };

    const h = todoHandlers({
      settings: {featureFlag: () => enabled},
      todos,
      telemetry,
    } as unknown as AppContext);

    // Sync throw when flag is off, zero events emitted
    assert.throws(
      () => h.todosCreate({title: 'x'} as never),
      /Tasks is turned off/,
    );

    assert.equal(captured.length, 0);

    enabled = true;
    await h.todosSync('linear' as never);
    await h.todosCreate({title: 'x'} as never);
    await h.todosUpdate({id: 't1'} as never);
    await h.todosDelete('t1');
    await h.todosRunInLoop('t1', 'p1', false);
    await h.todosReply('t1', 'hi');
    await h.todosMoveThread('t1', 'p2');
    await h.todosUnlinkThread('t1');
    await h.todosPostComment('t1', 'note');
    h.todosUpdateSource({id: 'linear', enabled: true} as never);

    assert.deepEqual(
      captured.map(c => [c.event, c.properties.action, c.properties.source]),
      [
        ['todo_action', 'synced', 'linear'],
        ['todo_action', 'created', undefined],
        ['todo_action', 'updated', undefined],
        ['todo_action', 'deleted', undefined],
        ['todo_action', 'run_in_loop', undefined],
        ['todo_action', 'replied', undefined],
        ['todo_action', 'moved', undefined],
        ['todo_action', 'unlinked', undefined],
        ['todo_action', 'comment_posted', undefined],
        ['todo_action', 'source_updated', 'linear'],
      ],
    );
  });

  it('modHandlers emits mod_action and throws synchronously when flag is off', async () => {
    const {telemetry, captured} = createRecorder();
    let enabled = false;
    const mods = {
      view: () => ({}),
      refresh: async () => ({}),
      setEnabled: async () => ({}),
      approve: async () => ({}),
      setGroup: async () => ({}),
      setSecrets: async () => ({}),
      remove: async () => ({}),
      setPaused: async () => ({}),
      createGroup: async () => ({}),
      renameGroup: async () => ({}),
      deleteGroup: async () => ({}),
      setGroupEnabled: async () => ({}),
      folderPath: () => '/tmp',
      callRpc: async () => ({}),
      uiSnapshot: () => ({}),
      renderUi: async () => ({}),
      runUiAction: async () => ({}),
    };

    const h = modHandlers({
      settings: {featureFlag: () => enabled},
      mods,
      env: {},
      telemetry,
    } as unknown as AppContext);

    assert.throws(
      () => h.modsSetEnabled({id: 'm1', enabled: true}),
      /Mods is turned off/,
    );

    assert.equal(captured.length, 0);

    enabled = true;
    await h.modsSetEnabled({id: 'm1', enabled: true});
    await h.modsSetEnabled({id: 'm1', enabled: false});
    await h.modsApprove('m1', true);
    await h.modsRemove('m1');
    await h.modsSetPaused(true);
    await h.modsSetPaused(false);
    await h.modsCreateGroup({name: 'g1'});
    await h.modsSetGroupEnabled({id: 'g1', enabled: true});
    await h.modsDeleteGroup('g1');
    await h.modsRpc({id: 'm1', method: 'ping', payload: {}});
    await h.modsUiAction({id: 'm1', action: 'click'} as never);

    assert.deepEqual(
      captured.map(c => [c.event, c.properties.action]),
      [
        ['mod_action', 'enabled'],
        ['mod_action', 'disabled'],
        ['mod_action', 'approved'],
        ['mod_action', 'removed'],
        ['mod_action', 'paused'],
        ['mod_action', 'resumed'],
        ['mod_action', 'group_created'],
        ['mod_action', 'group_toggled'],
        ['mod_action', 'group_deleted'],
        ['mod_action', 'rpc'],
        ['mod_action', 'ui_action'],
      ],
    );
  });

  it('fileHandlers.editComments emits comment_created for page add/reply/resolve/reopen only', async () => {
    const {telemetry, captured} = createRecorder();
    const dir = mkdtempSync(join(tmpdir(), 'werk-comments-tel-'));

    try {
      const h = fileHandlers({
        store: {
          thread: () => ({id: 't1'}),
          attachmentsDir: () => dir,
        },
        cloud: {},
        env: {},
        fileWatch: {},
        previewStage: {},
        telemetry,
      } as unknown as AppContext);

      const added = await h.editComments('t1', {
        op: 'add',
        group: 'g1',
        page: 'index.html',
        version: 1,
        anchor: {kind: 'point', x: 10, y: 20},
        text: 'Looks good',
      });

      const id = added[0]!.id;

      await h.editComments('t1', {op: 'reply', id, text: 'Thanks'});
      await h.editComments('t1', {op: 'status', id, status: 'resolved'});
      await h.editComments('t1', {op: 'status', id, status: 'open'});
      await h.editComments('t1', {op: 'delete', id});

      assert.deepEqual(
        captured.map(c => [c.event, c.properties.kind, c.properties.action]),
        [
          ['comment_created', 'page', 'add'],
          ['comment_created', 'page', 'reply'],
          ['comment_created', 'page', 'resolve'],
          ['comment_created', 'page', 'reopen'],
        ],
      );
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  });

  it('scriptsHandlers emits workspace_script_used for scripts and hooks', () => {
    const {telemetry, captured} = createRecorder();
    const h = scriptsHandlers({
      store: {
        project: () => ({scripts: [], hooks: []}),
        addProjectScript: () => ({id: 's1'}),
        updateProjectScript: () => ({id: 's1'}),
        removeProjectScript: () => {},
        addProjectHook: () => ({id: 'h1'}),
        updateProjectHook: () => ({id: 'h1'}),
        removeProjectHook: () => {},
      },
      scripts: {
        runsForPlace: () => [],
        removeItem: () => {},
        run: () => ({id: 'r1'}),
        stop: () => true,
      },
      events: {push: () => {}},
      telemetry,
    } as unknown as AppContext);

    h.createScript('p1', {name: 'dev', command: 'pnpm dev'} as never);
    h.updateScript('p1', {id: 's1', name: 'dev', command: 'pnpm dev'} as never);
    h.runScript(
      {projectId: 'p1'} as never,
      {id: 's1', kind: 'script'} as never,
    );

    h.stopScript({projectId: 'p1'} as never, {id: 's1', kind: 'script'});
    h.runScript({projectId: 'p1'} as never, {id: 'h1', kind: 'hook'} as never);
    h.stopScript({projectId: 'p1'} as never, {id: 'h1', kind: 'hook'});
    h.deleteScript('p1', 's1');
    h.createHook('p1', {name: 'pre', command: 'lint'} as never);
    h.updateHook('p1', {id: 'h1', name: 'pre', command: 'lint'} as never);
    h.deleteHook('p1', 'h1');

    assert.deepEqual(
      captured.map(c => [c.event, c.properties.kind, c.properties.action]),
      [
        ['workspace_script_used', 'script', 'created'],
        ['workspace_script_used', 'script', 'updated'],
        ['workspace_script_used', 'script', 'run'],
        ['workspace_script_used', 'script', 'stopped'],
        ['workspace_script_used', 'hook', 'run'],
        ['workspace_script_used', 'hook', 'stopped'],
        ['workspace_script_used', 'script', 'deleted'],
        ['workspace_script_used', 'hook', 'created'],
        ['workspace_script_used', 'hook', 'updated'],
        ['workspace_script_used', 'hook', 'deleted'],
      ],
    );
  });

  it('issueHandlers tracks link/unlink/listRecentIssues and does NOT spam on getProjectIssues poll', async () => {
    const {telemetry, captured} = createRecorder();
    const h = issueHandlers({telemetry} as unknown as AppContext, {
      getProjectIssues: async () => ({issues: {}, status: 'ok'}) as never,
      setThreadIssue: () => ({}) as never,
      listRecentIssues: async () => ({issues: []}) as never,
      groupLinearIssues: async () => {
        throw new Error('Unexpected group lookup');
      },
    });

    await h.getProjectIssues('p1', 'local', []);
    assert.equal(captured.length, 0);

    await h.listRecentIssues();
    h.setThreadIssue('t1', 'ENG-123');
    h.setThreadIssue('t1', null);

    assert.deepEqual(
      captured.map(c => [c.event, c.properties.action]),
      [
        ['linear_issue_used', 'list_recent'],
        ['linear_issue_used', 'linked'],
        ['linear_issue_used', 'unlinked'],
      ],
    );
  });

  it('scratchpadHandlers (user) and scratchpadTools (agent) emit scratchpad_used without read spam on UI', async () => {
    const {telemetry, captured} = createRecorder();
    const store = {
      listPads: async () => [],
      getPad: async () => null,
      upsertPad: async () => ({
        id: 'p1',
        title: 'P1',
        kind: 'general',
        ttlMs: 1000,
        createdAt: 0,
        updatedAt: 0,
        entryCount: 0,
      }),
      deletePad: async () => true,
      readEntries: async () => [],
      upsertEntry: async () => ({
        id: 'e1',
        key: 'k1',
        version: 1,
        updatedBy: 'user',
        expiresAt: Date.now() + 1000,
      }),
      appendEntry: async () => ({
        id: 'e2',
        key: 'k2',
        version: 1,
        updatedBy: 'user',
        expiresAt: Date.now() + 1000,
      }),
      deleteEntry: async () => true,
    };

    const h = scratchpadHandlers({scratchpad: store, telemetry} as never);
    await h.readScratchpadEntries({padId: 'status-ledger'});
    assert.equal(captured.length, 0);

    await h.upsertScratchpadPad({id: 'custom'} as never);
    await h.upsertScratchpadEntry({
      padId: 'custom',
      key: 'k1',
      content: 'hi',
    } as never);

    await h.appendScratchpadEntry({padId: 'custom', content: 'log'} as never);
    await h.deleteScratchpadEntry('custom', 'k1');
    await h.deleteScratchpadPad('custom');

    const tools = scratchpadTools({
      store: store as never,
      actor: () => 'bot',
      onUsed: action =>
        telemetry.track('scratchpad_used', {action, source: 'agent'}),
    });

    const spTool = tools.tools.scratchpad!;
    await spTool.run({action: 'list_pads'}, {} as never);

    assert.deepEqual(
      captured.map(c => [c.event, c.properties.action, c.properties.source]),
      [
        ['scratchpad_used', 'create_pad', 'user'],
        ['scratchpad_used', 'upsert', 'user'],
        ['scratchpad_used', 'append', 'user'],
        ['scratchpad_used', 'delete', 'user'],
        ['scratchpad_used', 'delete_pad', 'user'],
        ['scratchpad_used', 'list_pads', 'agent'],
      ],
    );
  });

  it('botHandlers emits bot_interacted for delete and mute/unmute', () => {
    const {telemetry, captured} = createRecorder();
    const h = botHandlers({
      bots: {
        view: () => [],
        save: () => ({}),
        delete: () => true,
        move: () => {},
        setMuted: () => ({}),
        runRoutine: () => {},
        all: () => [],
      },
      settings: {},
      catalog: {},
      mcp: {},
      threads: {},
      telemetry,
    } as unknown as AppContext);

    h.muteBot('b1', true);
    h.muteBot('b1', false);
    h.deleteBot('b1');

    assert.deepEqual(
      captured.map(c => [c.event, c.properties.action]),
      [
        ['bot_interacted', 'muted'],
        ['bot_interacted', 'unmuted'],
        ['bot_interacted', 'deleted'],
      ],
    );
  });

  it('no new event properties are stripped by telemetry scrubber', () => {
    const {telemetry, captured} = createRecorder();

    telemetry.track('voice_mode_toggled', {
      enabled: true,
      provider: 'openai',
      model: 'gpt-realtime',
      is_default_model: true,
      input_mode: 'live',
      spoken_replies: false,
    });

    telemetry.track('voice_model_changed', {
      provider: 'google',
      model: 'gemini-live',
      previous_provider: 'openai',
      previous_model: 'gpt-realtime',
    });

    telemetry.track('voice_session_started', {
      provider: 'openai',
      model: 'gpt-realtime',
      input_mode: 'vad',
      spoken_replies: true,
    });

    telemetry.track('voice_session_ended', {
      provider: 'openai',
      model: 'gpt-realtime',
      input_mode: 'vad',
      spoken_replies: true,
      duration_ms: 4200,
      turn_count: 2,
      tool_call_count: 1,
      outcome: 'completed',
    });

    telemetry.track('command_palette_used', {mode: 'commands'});
    telemetry.track('agent_session_imported', {agent: 'claude'});
    telemetry.track('thread_bundle_used', {action: 'imported', source: 'file'});
    telemetry.track('bot_interacted', {
      action: 'trigger_fired',
      trigger_kind: 'thread.finished',
    });

    telemetry.track('usage_page_viewed', {});
    telemetry.track('context_page_viewed', {turn_count: 5});
    telemetry.track('turn_started', {
      provider: 'anthropic',
      model: 'claude-opus-4-6',
      context_limit: 200_000,
      context_window: 1_000_000,
      has_attachments: false,
      is_bot: false,
      source: 'user',
    });

    assert.equal(captured.length, 11);
    assert.equal(captured[0]!.properties.provider, 'openai');
    assert.equal(captured[0]!.properties.model, 'gpt-realtime');
    assert.equal(captured[3]!.properties.duration_ms, 4200);
    assert.equal(captured[3]!.properties.outcome, 'completed');
    assert.equal(captured[4]!.properties.mode, 'commands');
    assert.equal(captured[5]!.properties.agent, 'claude');
    assert.equal(captured[6]!.properties.source, 'file');
    assert.equal(captured[7]!.properties.trigger_kind, 'thread.finished');
    assert.equal(captured[9]!.properties.turn_count, 5);
    assert.equal(captured[10]!.properties.context_limit, 200_000);
    assert.equal(captured[10]!.properties.context_window, 1_000_000);
  });

  it('classifyToolError treats routine ENOENT/EACCES/ECONN tool errors as tool_error rather than exception', () => {
    assert.equal(
      classifyToolError("ENOENT: no such file or directory, open 'foo.ts'"),
      'tool_error',
    );

    assert.equal(
      classifyToolError("EACCES: permission denied, open '/etc/shadow'"),
      'tool_error',
    );

    assert.equal(
      classifyToolError('connect ECONNREFUSED 127.0.0.1:5432'),
      'tool_error',
    );

    assert.equal(
      classifyToolError('Uncaught TypeError: cannot read property'),
      'exception',
    );

    assert.equal(classifyToolError('Worker crashed unexpectedly'), 'exception');
    assert.equal(
      classifyToolError('Unknown tool: nonexistent'),
      'unknown_tool',
    );

    assert.equal(
      classifyToolError('Invalid schema for arguments'),
      'parse_error',
    );
  });
});
