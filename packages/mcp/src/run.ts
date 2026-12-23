import {
  Client,
  StreamableHTTPClientTransport,
  type Tool as McpToolInfo,
  type Transport,
} from '@modelcontextprotocol/client';
import {
  DEFAULT_INHERITED_ENV_VARS,
  StdioClientTransport,
} from '@modelcontextprotocol/client/stdio';
import {ListToolsResultSchema} from '@modelcontextprotocol/core';
import type {
  RemoteSkillSource,
  Tool,
  ToolNamespace,
  ToolProvider,
  ToolResult,
  Tools,
} from '@n8n-werk/core';
import {mcpToolName, type McpView} from '@n8n-werk/protocol';
import {type JSONSchema7, jsonSchema} from 'ai';

import {type BeforeCall, formatResult} from './manager.ts';
import type {RunServer} from './run-config.ts';
import type {McpProject} from './service.ts';

/** What a host needs from MCP during turns, exports and lifecycle. Both `McpService` and `RunMcp` implement it. */
export interface McpRuntime {
  forSession(
    only?: readonly string[],
    waitMs?: number,
    beforeCall?: BeforeCall,
    project?: McpProject | null,
  ): Promise<ToolProvider>;
  skillsForSession(
    only?: readonly string[],
    project?: McpProject | null,
  ): RemoteSkillSource | undefined;
  view(): Pick<McpView, 'servers'>;
  start(): Promise<void>;
  close(): Promise<void>;
  /** Stops repository connections for a checkout that changed or closed, when managed by this runtime. */
  closeProject?(projectId: string): Promise<void>;
  closeWorktree?(projectId: string, worktreeId: string): Promise<void>;
  /** Extra secret values to scrub from thread exports when not stored in SettingsStore. */
  secretValues?(): readonly string[];
}

const EMPTY_PROVIDER: ToolProvider = Object.freeze({
  tools: Object.freeze({}),
});

/** An inert MCP runtime with no servers, no config migration and no background startup. */
export function emptyMcpRuntime(): McpRuntime {
  return {
    forSession: async () => EMPTY_PROVIDER,
    skillsForSession: () => undefined,
    view: () => ({servers: []}),
    start: async () => {},
    close: async () => {},
    secretValues: () => [],
  };
}

export interface RunMcp extends McpRuntime {
  provider: ToolProvider;
  assertReady(): void;
  secrets: string[];
}

export interface RunConnection {
  readonly server: string;
  readonly client: Client;
  state: 'starting' | 'connected' | 'error';
  tools: McpToolInfo[];
  readonly grants: ReadonlyMap<string, 'read' | 'write'>;
  readonly timeoutMs: number;
  /** Single-use write approvals scoped to this server and run. */
  readonly writes: WeakSet<object>;
  readonly scrub: (text: string) => string;
}

const fail = (error: string): ToolResult => ({
  ok: false,
  output: error,
  summary: error,
});

/** No sign-in, retries, session recovery or server errors on this path. */
async function callRunTool(
  conn: RunConnection,
  tool: string,
  input: Record<string, unknown>,
  {signal, subagent, approved}: Parameters<Tool['run']>[1],
): Promise<ToolResult> {
  if (conn.state !== 'connected' || signal.aborted)
    return fail('MCP server unavailable.');

  const {grants, timeoutMs, scrub, writes} = conn;
  const access = grants.get(tool);
  // Both call_tool and run_script carry the session's approval into run().
  const writeApproved =
    access === 'write' &&
    !subagent &&
    approved?.kind === 'mcp' &&
    approved.server === conn.server &&
    approved.tool === tool &&
    writes.delete(approved);

  if (access !== 'read' && !writeApproved)
    return fail('MCP tool not granted for this run.');

  try {
    const result = await conn.client.callTool(
      {name: tool, arguments: input},
      {signal, timeout: timeoutMs},
    );

    const {text, images} = formatResult(result);
    const label = `${conn.server} › ${tool}`;

    const safeImages = images.filter(image => {
      const data = Buffer.from(image.data).toString();

      return scrub(data) === data;
    });

    return {
      ok: !result.isError,
      output: scrub(text),
      summary: scrub(result.isError ? `${label} failed` : label),
      ...(safeImages.length && {images: safeImages}),
    };
  } catch {
    return fail(signal.aborted ? 'MCP call cancelled.' : 'MCP call failed.');
  }
}

function runMcpTool(conn: RunConnection, info: McpToolInfo): Tool {
  const schema = {...info.inputSchema, type: 'object'} as JSONSchema7;
  const readOnly = conn.grants.get(info.name) === 'read';
  const description =
    info.description ||
    info.title ||
    `${info.name} from the ${conn.server} MCP server.`;

  return {
    spec: {
      description: readOnly ? `${description}\n(Read-only.)` : description,
      inputSchema: jsonSchema(schema),
      jsonSchema: schema,
      parse: input =>
        input && typeof input === 'object' && !Array.isArray(input)
          ? {ok: true, input}
          : {ok: false, error: 'Expected an object.'},
    },
    policy: {
      readOnly,
      concurrent: readOnly,
      async approval(input, {policy, parentPolicy}) {
        const action = {
          kind: 'mcp' as const,
          server: conn.server,
          tool: info.name,
          input,
        };

        if (!readOnly && parentPolicy)
          return {
            decision: 'deny',
            readOnly,
            action,
            refusal: 'Subagents cannot call run-scoped MCP write tools.',
          };

        const allowed = readOnly || policy === 'yolo';
        if (allowed && !readOnly) conn.writes.add(action);

        return {decision: allowed ? 'allow' : 'deny', readOnly, action};
      },
    },
    run: (input, ctx) =>
      callRunTool(conn, info.name, input as Record<string, unknown>, ctx),
  };
}

/** Granted tools for a run-scoped connection, keyed by their exact native names. */
export function runConnectionTools(conn: RunConnection): Tools {
  const out: Tools = Object.create(null);
  if (conn.state !== 'connected') return out;

  for (const info of conn.tools) {
    if (!conn.grants.has(info.name)) continue;
    out[info.name] ??= runMcpTool(conn, info);
  }

  return out;
}

function transportFor({config}: RunServer) {
  if (config.command) {
    // The SDK merges its defaults even with an explicit env. Shadow them
    // with undefined, which Node's spawn omits rather than passing as ''.
    const env = Object.fromEntries(
      [...DEFAULT_INHERITED_ENV_VARS, 'NODE_V8_COVERAGE'].map(key => [
        key,
        undefined,
      ]),
    ) as unknown as Record<string, string>;

    return new StdioClientTransport({
      command: config.command,
      args: config.args,
      env: {...env, ...config.env},
      stderr: 'ignore',
    });
  }

  if (!config.url) throw new Error('Missing MCP URL.');

  return new StreamableHTTPClientTransport(new URL(config.url), {
    requestInit: {headers: config.headers},
    fetch: (url, init) =>
      fetch(url, {
        ...init,
        redirect: 'error',
        ...(init?.method === 'DELETE' && {signal: AbortSignal.timeout(500)}),
      }),
    reconnectionOptions: {
      maxRetries: 0,
      initialReconnectionDelay: 0,
      maxReconnectionDelay: 0,
      reconnectionDelayGrowFactor: 1,
    },
  });
}

/** Scrub both keys and values before the schema reaches the catalog. */
function clean(value: unknown, scrub: (text: string) => string): unknown {
  if (typeof value === 'string') return scrub(value);
  if (Array.isArray(value)) return value.map(item => clean(item, scrub));
  if (!value || typeof value !== 'object') return value;

  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      scrub(key),
      clean(item, scrub),
    ]),
  );
}

async function discover(
  transport: Transport,
  conn: RunConnection,
  signal: AbortSignal,
) {
  const {client, grants, scrub} = conn;
  const options = {timeout: conn.timeoutMs};
  await client.connect(transport, options);
  if (!client.getServerCapabilities()?.tools) return;

  // Don't compile server-provided output validators for ungranted tools.
  let cursor: string | undefined;

  do {
    signal.throwIfAborted();
    const page = await client.request(
      {method: 'tools/list', params: cursor ? {cursor} : {}},
      ListToolsResultSchema,
      options,
    );

    for (const {name, description, title, inputSchema} of page.tools) {
      if (!grants.has(name) || name !== scrub(name)) continue;
      conn.tools.push({
        name,
        description: scrub(description || title || ''),
        inputSchema: clean(inputSchema, scrub) as typeof inputSchema,
      });
    }

    cursor = page.nextCursor;
  } while (cursor);
}

/** One static catalog per run. No desktop state, sign-in, or late discovery. */
export async function connectRunMcp(
  servers: RunServer[],
  signal: AbortSignal | undefined,
  warn: (message: string) => void,
): Promise<RunMcp> {
  const secrets = [
    ...new Set(servers.flatMap(s => s.secrets).filter(Boolean)),
  ].sort((a, b) => b.length - a.length);

  const scrub = (text: string) => {
    for (const secret of secrets) text = text.replaceAll(secret, '[redacted]');

    return text;
  };

  const requiredConnections: RunConnection[] = [];

  const assertReady = () => {
    if (requiredConnections.some(conn => conn.state !== 'connected'))
      throw new Error('A required MCP server disconnected during setup.');
  };

  const lifetime = new AbortController();
  const stops: (() => Promise<void>)[] = [];

  const close = async () => {
    signal?.removeEventListener('abort', close);
    lifetime.abort();
    await Promise.all(stops.map(stop => stop()));
  };

  const start = async (
    server: RunServer,
  ): Promise<ToolNamespace | undefined> => {
    const {name, required, requiredTools, timeoutMs} = server;
    const client = new Client(
      {name: 'n8n-werk', version: '0.1.0'},
      {
        versionNegotiation: server.config.url ? {mode: 'auto'} : undefined,
      },
    );

    const conn: RunConnection = {
      server: name,
      state: 'starting',
      tools: [],
      client,
      grants: new Map(server.grants),
      timeoutMs,
      writes: new WeakSet(),
      scrub,
    };

    client.onclose = () => {
      conn.state = 'error';
    };

    let transport: Transport | undefined;
    let closing: Promise<void> | undefined;

    const stop = () => {
      conn.state = 'error';

      return (closing ??= (async () => {
        // During server/discover the SDK hasn't attached the transport yet.
        if (transport && !client.transport)
          return transport.close().catch(() => {});
        if (
          transport instanceof StreamableHTTPClientTransport &&
          transport.sessionId
        )
          await transport.terminateSession().catch(() => {});
        await client.close().catch(() => {});
      })());
    };

    stops.push(stop);

    // One deadline spans spawning, initialization and *all* pages, including
    // transport work (such as notifications) outside SDK request timeouts.
    const deadline = AbortSignal.timeout(timeoutMs);
    const startup = AbortSignal.any([lifetime.signal, deadline]);
    let failure = 'failed to connect or list tools';

    try {
      if (server.unavailable || scrub(name) !== name) {
        failure = 'configuration unavailable';
      } else {
        transport = transportFor(server);
        await Promise.race([
          discover(transport, conn, startup),
          new Promise<never>((_, reject) => {
            startup.addEventListener('abort', () => reject(new Error()), {
              once: true,
            });
          }),
        ]);

        startup.throwIfAborted();
        if (conn.state !== 'starting') throw new Error();
        conn.state = 'connected';
        const tools = runConnectionTools(conn);
        const missing = requiredTools.filter(
          tool => !Object.hasOwn(tools, tool),
        );

        if (!missing.length && Object.keys(tools).length) {
          if (required) requiredConnections.push(conn);

          return Object.freeze({
            name,
            exactNames: true,
            summary: 'MCP server',
            tools: Object.freeze(tools),
            displayName: (tool: string) => mcpToolName(name, tool),
          });
        }

        failure = missing.length
          ? `missing required tools: ${missing.slice(0, 3).join(', ')}${missing.length > 3 ? ', …' : ''}`
          : 'no granted tools available';
      }
    } catch {
      if (deadline.aborted) failure = 'startup timed out';
    }

    await stop();
    if (lifetime.signal.aborted) throw new Error('MCP startup cancelled.');
    const message = scrub(`MCP server "${name}": ${failure}.`);
    if (required || requiredTools.length) throw new Error(message);
    warn(message);
  };

  if (signal?.aborted) throw new Error('MCP startup cancelled.');
  signal?.addEventListener('abort', close, {once: true});

  try {
    const results = await Promise.all(servers.map(start));
    if (lifetime.signal.aborted) throw new Error('MCP startup cancelled.');
    const deferred = results.filter(ns => ns !== undefined);
    Object.freeze(deferred);
    const provider: ToolProvider = Object.freeze({
      tools: Object.freeze({}),
      deferred,
      sections: [
        {
          slot: 'app' as const,
          title: 'Run-scoped MCP',
          body: 'Only listed tools are available. MCP settings and sign-in are disabled. Use exact native names; report unavailable tools rather than attempting to connect.',
        },
      ],
    });

    assertReady();
    const secretList = [...secrets];

    return {
      provider,
      assertReady,
      close,
      secrets: secretList,
      forSession: async (_only, waitMs) => {
        // Context previews and exports (waitMs === 0) must still work after cancellation or disconnect.
        if (waitMs !== 0) assertReady();

        return provider;
      },
      skillsForSession: () => undefined,
      view: () => ({servers: []}),
      start: async () => {},
      secretValues: () => secretList,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
