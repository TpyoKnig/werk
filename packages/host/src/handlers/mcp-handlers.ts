import path from 'node:path';

import type {AppContext} from '../app-context';
import type {Handlers} from '../dispatcher';

export function mcpHandlers(
  ctx: Pick<AppContext, 'mcpService' | 'threads' | 'telemetry' | 'projectAt'>,
): Pick<Handlers, 'mcp' | 'mcpCatalog'> {
  const service = () => {
    if (!ctx.mcpService)
      throw new Error('MCP management is disabled for this host.');

    return ctx.mcpService;
  };

  return {
    async mcpCatalog(query) {
      if (query.discoverN8n !== undefined) {
        const detectedN8nUrl = await service().discoverN8n(query.discoverN8n);

        return {entries: [], registry: 'off' as const, detectedN8nUrl};
      }

      return service().catalog(query);
    },
    async mcp(req) {
      const mcp = service();
      const draft =
        (req.type === 'mcp.list' || req.type === 'mcp.trust') && req.projectDirs
          ? {
              id: req.projectId ?? 'draft',
              dirs: req.projectDirs.map(dir => path.resolve(dir)),
              preview: true as const,
            }
          : undefined;

      if (draft && req.worktreeId)
        throw new Error('Draft folders do not belong to a worktree.');

      const saved =
        !draft && req.projectId
          ? ctx.projectAt(req.projectId, req.worktreeId)
          : undefined;

      // Never turn a stale worktree request into an operation on the main checkout.
      if (
        req.projectId &&
        !draft &&
        (!saved || (req.worktreeId && saved.worktreeId !== req.worktreeId))
      )
        throw new Error('Project not found.');

      const project = draft ?? saved;

      // Every session is rebuilt, so it picks up changed global or repository tools with its next message.
      const invalidate = () => ctx.threads.invalidateAll();

      if (req.type === 'mcp.signIn') {
        // The user finishes in the browser; the view shows progress meanwhile.
        mcp.signIn(req.name, project).then(
          () => {
            invalidate();
            ctx.telemetry.track('mcp_server_connected', {
              server_id: req.name,
              auth_type: 'oauth',
              source: 'user',
            });
          },
          () => {},
        );
      } else if (req.type === 'mcp.cancelSignIn') {
        // A cancel changes no tools, so sessions keep what they have.
        await mcp.handle(req, project);
      } else {
        await mcp.handle(req, project);

        if (req.type === 'mcp.save') {
          ctx.telemetry.track('mcp_server_connected', {
            server_id: req.name,
            auth_type: 'url' in req.config ? 'http' : 'stdio',
            source: 'user',
          });
        } else if (req.type === 'mcp.remove') {
          ctx.telemetry.track('mcp_server_removed', {
            server_id: req.name,
            source: 'user',
          });
        }

        if (req.type !== 'mcp.list') invalidate();
      }

      return mcp.view(project);
    },
  };
}
