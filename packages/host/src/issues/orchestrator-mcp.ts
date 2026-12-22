import type {ToolProvider, Tools} from '@n8n-werk/core';
import {readOnlyMcpTool} from '@n8n-werk/mcp';

import type {AppContext} from '../app-context';
import {threadStarterHost} from '../threads/thread-starter';

/** Snapshot only verified service reads. Never forward direct tools, live namespaces or server prompts. */
export async function orchestratorMcpTools(
  ctx: AppContext,
  threadId: string,
): Promise<ToolProvider> {
  const thread = ctx.store.thread(threadId);
  const {orchestration} = threadStarterHost(ctx, threadId);
  const groupId = orchestration?.()?.groupId;
  if (!thread || !groupId || !ctx.mcp) return {tools: {}};
  const {projectId, mcpServers} = thread;

  const allowed = (server: string) => {
    const live = ctx.store.thread(threadId);

    return (
      live?.projectId === projectId &&
      orchestration?.()?.groupId === groupId &&
      (!mcpServers || mcpServers.includes(server)) &&
      (!live.mcpServers || live.mcpServers.includes(server))
    );
  };

  const provider = await ctx.mcp.forSession(mcpServers).catch(() => undefined);
  if (!provider) return {tools: {}};
  const deferred = (provider.deferred ?? []).flatMap(ns => {
    if (/^(werk|mem)$/i.test(ns.name) || !allowed(ns.name)) return [];
    const tools: Tools = {};

    for (const [name, tool] of Object.entries(ns.tools)) {
      if (
        /(^|[-_.])(werk|run|exec|execute|shell|eval|call[-_]tool|read[-_]history)([-_.]|$)/i.test(
          name,
        )
      )
        continue;
      const read = readOnlyMcpTool(
        tool,
        server => server === ns.name && allowed(server),
      );

      if (read) tools[name] = read;
    }

    return Object.keys(tools).length
      ? [
          {
            name: ns.name,
            summary: 'Read-only MCP tools',
            exactNames: true,
            tools,
            displayName: ns.displayName,
          },
        ]
      : [];
  });

  return {tools: {}, deferred, onChange: provider.onChange};
}
