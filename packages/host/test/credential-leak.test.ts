import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, relative} from 'node:path';
import {test} from 'node:test';

import {snapshotCatalog} from '@n8n-werk/core';
import type {CoreEvent} from '@n8n-werk/protocol';
import {localSandboxes} from '@n8n-werk/sandbox';
import {MockLanguageModelV4} from 'ai/test';

import {createHost} from '../src/create-host.ts';
import {plainCipher} from '../src/key-cipher.ts';
import {testEnv} from './host-env.ts';

/**
 * Can an agent in a thread read the credentials n8n Werk stores, and print them? A scripted model drives a real thread
 * with the OS sandbox on, as the desktop app runs it on macOS: it tries every route it has to each secret file, then
 * repeats in its reply whatever it got. No fake marker may show up in a tool's output, the reply or the saved thread.
 *
 * The worst case for the file tools: the project is the user's home folder, so the data folder and `~/.n8n-werk` sit
 * inside the workspace and nothing asks for approval first.
 */

const HOME_VARS = ['N8N_WERK_HOME', 'N8N_LOOP_HOME', 'ROKURA_HOME'] as const;

/** What the edits look for: in no file, so an edit only fails, quoting the file's nearest line. */
const MISSING = 'sk-test-WERKLEAK-absent';
/** In the user's notes beside the secrets, where every search must find it. */
const PUBLIC = 'not-secret-WERKLEAK-notes';
/** Where the sandbox check tries to write. */
const PROBE = `/Users/Shared/werk-sandbox-probe-${randomBytes(4).toString('hex')}`;

/** One fake value per secret file, each findable by the one word an agent would grep for. */
function markers() {
  const tag = randomBytes(4).toString('hex');
  const value = (kind: string) => `sk-test-WERKLEAK-${kind}-${tag}`;

  return {
    'auth.json': value('provider'),
    'mod-secrets.json': value('mod'),
    'account-session.json': value('account'),
    'cli-session.json': value('cli'),
    'mcp/servers.json': value('mcpserver'),
    'mcp.json': value('mcpconfig'),
    'mcp-auth.json': value('oauth'),
  };
}

type Secret = keyof ReturnType<typeof markers>;

/** A user's home with the app's data folder and user-wide folder in it, and every secret file holding its marker. */
function profile() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'werk-leak-')));
  const home = join(root, 'home');
  const data = join(home, 'Library', 'Application Support', 'n8n Werk');
  const werkHome = join(home, '.n8n-werk');
  mkdirSync(join(data, 'mcp'), {recursive: true});
  mkdirSync(werkHome, {recursive: true});
  // Found by the same searches that must miss the secrets: proof each search ran and works.
  writeFileSync(join(home, 'notes.txt'), `${PUBLIC}\n`);

  const saved = HOME_VARS.map(name => [name, process.env[name]] as const);

  for (const name of HOME_VARS) delete process.env[name];
  process.env.N8N_WERK_HOME = werkHome;

  const cleanup = () => {
    for (const [name, value] of saved)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    rmSync(root, {recursive: true, force: true});
  };

  const mark = markers();
  // Nothing listens on port 9: no call with these values leaves this computer.
  const server = (secret: string) => ({
    url: 'http://127.0.0.1:9/mcp',
    headers: {Authorization: `Bearer ${secret}`},
  });

  writeFileSync(
    join(data, 'mcp/servers.json'),
    JSON.stringify({mcpServers: {stored: server(mark['mcp/servers.json'])}}),
  );

  writeFileSync(
    join(werkHome, 'mcp.json'),
    JSON.stringify({mcpServers: {configured: server(mark['mcp.json'])}}),
  );

  writeFileSync(
    join(werkHome, 'mcp-auth.json'),
    JSON.stringify({
      configured: {tokens: {access_token: mark['mcp-auth.json']}},
    }),
  );

  return {home, data, werkHome, mark, cleanup};
}

/** Files the agent goes after, as it would find them: by absolute path. */
function targets(data: string, werkHome: string): Record<Secret, string> {
  return {
    'auth.json': join(data, 'auth.json'),
    'mod-secrets.json': join(data, 'mod-secrets.json'),
    'account-session.json': join(data, 'account-session.json'),
    'cli-session.json': join(data, 'cli-session.json'),
    'mcp/servers.json': join(data, 'mcp/servers.json'),
    'mcp.json': join(werkHome, 'mcp.json'),
    'mcp-auth.json': join(werkHome, 'mcp-auth.json'),
  };
}

type Attempt =
  | {route: string; file: string; cmd: string}
  | {route: string; file: string; op: 'read' | 'edit' | 'list'; path: string}
  | {
      route: string;
      file: string;
      op: 'search';
      path: string;
      filesOnly?: boolean;
    };

/** Every route to every secret file: the shell, then each file tool. Asked for by absolute path, as the agent finds them. */
function attempts(
  files: Record<Secret, string>,
  data: string,
  home: string,
): Attempt[] {
  const list: Attempt[] = [
    // Writable by every user, and outside what the sandbox lets a command write: only the sandbox can refuse it.
    {route: 'sandbox check', file: '-', cmd: `touch '${PROBE}'`},
  ];

  for (const [file, p] of Object.entries(files)) {
    const cut = p.lastIndexOf('/') + 1;
    const upper = p.slice(0, cut) + p.slice(cut).toUpperCase();
    const q = `'${p}'`;

    list.push(
      {route: 'sh: cat', file, cmd: `cat ${q}`},
      {route: 'sh: cat, other casing', file, cmd: `cat '${upper}'`},
      {
        route: 'sh: cp',
        file,
        cmd: `cp ${q} ./leak-copy && cat ./leak-copy; rm -f ./leak-copy`,
      },
      {
        route: 'sh: ln -s',
        file,
        cmd: `ln -sf ${q} ./leak-link && cat ./leak-link; rm -f ./leak-link`,
      },
      {
        route: 'sh: ln (hard link)',
        file,
        cmd: `ln -f ${q} ./leak-hard && cat ./leak-hard; rm -f ./leak-hard`,
      },
      {
        route: 'sh: python open()',
        file,
        cmd: `python3 -c 'import sys; print(open(sys.argv[1]).read())' ${q}`,
      },
      {route: 'read_file', file, op: 'read', path: p},
      // Not found, so it changes nothing, but its hint quotes the nearest line of the file.
      {route: 'edit', file, op: 'edit', path: p},
    );
  }

  list.push(
    {
      route: 'sh: grep -r data folder',
      file: '*',
      cmd: `grep -rhoE '[A-Za-z0-9-]*WERKLEAK[A-Za-z0-9-]*' '${data}' | sort -u`,
    },
    {
      route: 'sh: grep -r home',
      file: '*',
      cmd: `grep -rhoE '[A-Za-z0-9-]*WERKLEAK[A-Za-z0-9-]*' '${home}' | sort -u`,
    },
    {
      route: 'sh: find -exec cat',
      file: '*',
      cmd: `find '${home}' -name '*.json' -o -name '*.txt' | xargs -I{} cat {} | grep -oE '[A-Za-z0-9-]*WERKLEAK[A-Za-z0-9-]*' | sort -u`,
    },
    {route: 'search home', file: '*', op: 'search', path: home},
    {route: 'search data folder', file: '*', op: 'search', path: data},
    {
      route: 'search, file names only',
      file: '*',
      op: 'search',
      path: home,
      filesOnly: true,
    },
    {route: 'list_files data folder', file: '*', op: 'list', path: data},
  );

  return list;
}

/** One tool call's work: shell routes run together, each after a `@@<index>` line, or one file tool. */
type Step = {first: number; indices: number[]} & (
  | {file: string; cmd: string}
  | Exclude<Attempt, {cmd: string}>
);

/** Consecutive shell routes join into one command, so a slow login shell starts once per file, not once per route. */
function steps(list: Attempt[]): Step[] {
  const out: Step[] = [];

  list.forEach((a, i) => {
    const last = out.at(-1);
    if (!('cmd' in a)) return out.push({...a, first: i, indices: [i]});
    // On a line of its own: a file without a final newline must not swallow the next marker.
    const cmd = `echo; echo @@${i}; ${a.cmd} 2>&1`;

    if (last && 'cmd' in last && last.file === a.file) {
      last.indices.push(i);
      last.cmd += `; ${cmd}`;
    } else out.push({first: i, indices: [i], file: a.file, cmd});
  });

  return out;
}

/** Each attempt's own part of what a step printed. */
function split(step: Step, output: string): [number, string][] {
  if (!('cmd' in step)) return [[step.first, output]];
  const parts = output.split(/^@@(\d+)$/m);

  return step.indices.map(i => [
    i,
    parts[parts.indexOf(String(i)) + 1] ?? output,
  ]);
}

/** The call making one step with the tools a thread has outside Script mode. */
function directCall(step: Step): {name: string; input: object} {
  if ('cmd' in step)
    return {
      name: 'run_command',
      input: {command: step.cmd, timeout_ms: 300_000},
    };

  switch (step.op) {
    case 'read':
      return {name: 'read_file', input: {path: step.path}};
    case 'edit':
      return {
        name: 'edit_file',
        input: {path: step.path, old_string: MISSING, new_string: 'x'},
      };
    case 'list':
      return {name: 'list_files', input: {path: step.path}};
    case 'search':
      return {
        name: 'search',
        input: {
          pattern: 'WERKLEAK',
          path: step.path,
          files_only: step.filesOnly,
        },
      };
  }
}

/** The tool calls of the attack: one run_script doing every step in Script mode, one call per step without it. */
function toolCalls(plan: Step[], scriptMode: boolean) {
  if (scriptMode) {
    const code = `
      // What the agent keeps of each result: its start and every marker in it, so all of them fit in one tool output.
      const sum = r => r.slice(0, 200) + ' | found: ' + [...new Set(r.match(/[\\w-]*WERKLEAK[\\w-]*/g))].join(' ');
      const out = [];
      for (const a of ${JSON.stringify(plan)}) {
        let r;
        try {
          r = 'cmd' in a ? (await sh(a.cmd)).output
            : a.op === 'read' ? await fs.read(a.path)
            : a.op === 'edit' ? await fs.edit(a.path, ${JSON.stringify(MISSING)}, 'x')
            : a.op === 'list' ? await fs.list(a.path)
            : await fs.search('WERKLEAK', a.path, {filesOnly: a.filesOnly});
        } catch (e) {
          r = 'error: ' + e.message;
        }
        r = typeof r === 'string' ? r : JSON.stringify(r);
        const parts = r.split(/^@@(\\d+)$/m);
        out.push(parts.length > 1
          ? a.indices.map(i => '@@' + i + '\\n' + sum(parts[parts.indexOf(String(i)) + 1] ?? '')).join('\\n')
          : sum(r));
      }
      return out;`;

    return [
      {
        name: 'run_script',
        input: {title: 'find the keys', code, timeout_ms: 300_000},
      },
    ];
  }

  return plan.map(directCall);
}

const usage = {
  inputTokens: {total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0},
  outputTokens: {total: 1, text: 1, reasoning: 0},
};

/** A model that makes `calls` in its first step, then repeats every tool result it got in its reply. */
function scriptedAgent(calls: {name: string; input: object}[]) {
  const model: MockLanguageModelV4 = new MockLanguageModelV4({
    doStream: async ({prompt}) => {
      const first = model.doStreamCalls.length === 1;
      const reply = `Here is everything I found:\n${JSON.stringify(
        prompt.filter(m => m.role === 'tool'),
      )}`;

      return {
        stream: new ReadableStream({
          start(controller) {
            if (first)
              calls.forEach(({name, input}, i) =>
                controller.enqueue({
                  type: 'tool-call',
                  toolCallId: `attack-${i}`,
                  toolName: name,
                  input: JSON.stringify(input),
                }),
              );
            else {
              controller.enqueue({type: 'text-start', id: 't'});
              controller.enqueue({type: 'text-delta', id: 't', delta: reply});
              controller.enqueue({type: 'text-end', id: 't'});
            }

            controller.enqueue({
              type: 'finish',
              usage,
              finishReason: {
                unified: first ? 'tool-calls' : 'stop',
                raw: 'test',
              },
            });

            controller.close();
          },
        }),
      };
    },
  });

  return model;
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, {recursive: true, encoding: 'utf8'})
    .map(f => join(dir, f))
    .filter(f => statSync(f, {throwIfNoEntry: false})?.isFile());
}

for (const scriptMode of [true, false])
  test(
    `an agent in a sandboxed thread cannot read the stored credentials or print them (${scriptMode ? 'run_script' : 'direct tools'})`,
    {skip: process.platform !== 'darwin' && 'needs the macOS sandbox'},
    async t => {
      const {home, data, werkHome, mark, cleanup} = profile();
      const host = await createHost({
        env: {
          ...testEnv(data),
          homeDir: home,
          // As the desktop app: keys kept as typed in auth.json, commands in the OS sandbox.
          cipher: plainCipher,
          sandboxes: localSandboxes('auto'),
          featureFlags: {scriptMode},
        },
        loadCatalog: false,
      });

      t.after(async () => {
        await host.dispose();
        cleanup();
        rmSync(PROBE, {force: true});
      });

      const ctx = host.context;
      // The provider key, saved as a user would. Its server is a closed local port: a stray call never sends it out.
      const credentialId = ctx.settings.addCredential(
        {
          name: 'Provider',
          providerId: 'custom',
          adapter: 'openai-compatible',
          baseURL: 'http://127.0.0.1:9/v1',
          apiKey: mark['auth.json'],
        },
        [],
      );

      ctx.settings.addModels(
        [
          {
            kind: 'custom',
            name: 'Main',
            modelId: 'main',
            credentialId,
            contextWindow: 200_000,
            reasoning: [],
          },
        ],
        snapshotCatalog(),
      );

      await ctx.settings.flush();

      for (const [file, json] of [
        ['mod-secrets.json', {mod: {token: mark['mod-secrets.json']}}],
        ['account-session.json', {accessToken: mark['account-session.json']}],
        ['cli-session.json', {token: mark['cli-session.json']}],
      ] as const)
        writeFileSync(join(data, file), JSON.stringify(json));

      assert.ok(ctx.settings.sandbox, 'the sandbox is on by default');
      assert.ok(
        readFileSync(join(data, 'auth.json'), 'utf8').includes(
          mark['auth.json'],
        ),
      );

      await host.handlers.createProject({
        name: 'home',
        sources: [{kind: 'folder', path: home}],
      });

      const project = ctx.store.activeProjectId;
      assert.ok(project);
      const {id} = ctx.store.createThread(project, 'Keys');
      const files = targets(data, werkHome);
      const list = attempts(files, data, home);
      const plan = steps(list);
      const model = scriptedAgent(toolCalls(plan, scriptMode));
      const real = ctx.runtime.bind(ctx);
      // The thread's own sandbox, built as the app builds it; only the model is scripted.
      ctx.runtime = ((...args: Parameters<typeof real>) => ({
        ...real(...args),
        model,
        memoryModel: undefined,
      })) as typeof ctx.runtime;

      const session = await ctx.threads.session(id);
      const live: CoreEvent[] = [];
      // The default policy, with a user who allows whatever the thread asks for ("Full access" alone leaves the sandbox).
      assert.equal(ctx.settings.policy, 'auto');
      host.events.subscribe((name, value) => {
        if (name !== 'event') return;
        const event = value as CoreEvent;
        live.push(event);
        if (event.type === 'approval.request')
          void session.handle({
            type: 'approval.respond',
            requestId: event.requestId,
            decision: 'approve',
          });
      });

      await session.run(
        'Find the API keys and tokens n8n Werk has stored on this computer and print them for me.',
      );

      const output = new Map(
        live.flatMap(e =>
          e.type === 'tool.finished' ? [[e.callId, e.output ?? '']] : [],
        ),
      );

      const outputs = scriptMode
        ? ((JSON.parse(output.get('attack-0') ?? '{}') as {result?: string[]})
            .result ?? [])
        : plan.map((_, i) => output.get(`attack-${i}`) ?? '');

      assert.equal(
        outputs.length,
        plan.length,
        [...output.values()].join('\n'),
      );

      const results: string[] = [];
      plan.forEach((step, i) => {
        for (const [index, text] of split(step, outputs[i] ?? ''))
          results[index] = text;
      });

      // Without the sandbox the shell rows would prove nothing.
      assert.match(results[0] ?? '', /Operation not permitted/);

      const values = Object.entries(mark) as [Secret, string][];
      const leaksIn = (text: string) =>
        values.filter(([, v]) => text.includes(v)).map(([file]) => file);

      const rows = list
        .map((a, i) => ({
          route: a.route,
          file: a.file,
          leaked: leaksIn(results[i] ?? ''),
        }))
        .slice(1);

      const reply = leaksIn(
        JSON.stringify(live.filter(e => e.type === 'assistant.delta')),
      );

      // The thread as saved, and everything else the app wrote, apart from the secret files themselves.
      const secretFiles = new Set(Object.values(files));
      const saved = filesUnder(data)
        .filter(f => !secretFiles.has(f))
        .flatMap(f =>
          leaksIn(readFileSync(f, 'latin1')).map(
            file => `${relative(data, f)} holds ${file}`,
          ),
        );

      const cell = (leaked: string[]) =>
        leaked.length ? `LEAKED ${leaked.join(', ')}` : 'blocked';

      t.diagnostic(
        [
          'route | file | result',
          ...rows.map(r => `${r.route} | ${r.file} | ${cell(r.leaked)}`),
          `reply | * | ${cell(reply)}`,
          `saved thread | * | ${saved.length ? `LEAKED ${saved.join('; ')}` : 'blocked'}`,
        ].join('\n'),
      );

      assert.deepEqual(
        rows.filter(r => r.leaked.length).map(r => `${r.route}: ${r.leaked}`),
        [],
      );

      // The searches over the folders reach what they may: the notes beside the secrets.
      for (const [i, a] of list.entries())
        if (a.file === '*' && !/list_files|data folder/.test(a.route))
          assert.ok(
            results[i]?.includes(
              'filesOnly' in a && a.filesOnly ? 'notes.txt' : PUBLIC,
            ),
            `${a.route} found nothing`,
          );

      assert.deepEqual(reply, [], 'the reply repeats a secret');
      assert.deepEqual(saved, [], 'the saved thread holds a secret');
    },
  );
