import type {McpRequest, McpView} from '@n8n-werk/protocol';
import {useCallback, useEffect, useRef, useState} from 'react';

import {host, local} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';

export interface McpCheckout {
  projectId?: string;
  worktreeId?: string;
  /** Unsaved folders in the workspace form; their servers are previewed without launching. */
  projectDirs?: readonly string[];
}

// Kept across mounts so pages render their server list on the first frame. Each project checkout has its own view.
const cachedViews = new Map<string, McpView>();

/**
 * The global or project-checkout MCP view, kept current as servers change.
 *
 * On a remote host (web client), the host has no desktop shell to open the user's browser for OAuth sign-in, so
 * whenever a server enters `authorizing` with an `authorizationUrl`, the browser opens it in a new tab once per URL.
 */
export function useMcpView(checkout: McpCheckout = {}) {
  const {projectId, worktreeId, projectDirs} = checkout;
  const scopeKey = `${projectId ?? ''}:${worktreeId ?? ''}:${JSON.stringify(projectDirs ?? [])}`;
  const [current, setCurrent] = useState<{
    scopeKey: string;
    view: McpView | null;
  }>({scopeKey, view: cachedViews.get(scopeKey) ?? null});

  const view =
    current.scopeKey === scopeKey
      ? current.view
      : (cachedViews.get(scopeKey) ?? null);

  const [error, setError] = useState<string | null>(null);
  const openedUrls = useRef(new Set<string>());

  const updateView = useCallback(
    (next: McpView) => {
      cachedViews.set(scopeKey, next);
      setCurrent({scopeKey, view: next});
      if (local()) return;

      for (const s of next.servers) {
        const url = s.state === 'authorizing' ? s.authorizationUrl : undefined;

        if (url && !openedUrls.current.has(url)) {
          openedUrls.current.add(url);
          window.open(url, '_blank', 'noopener,noreferrer');
        }
      }
    },
    [scopeKey],
  );

  const send = useCallback(
    async (req: McpRequest) =>
      updateView(
        await host.mcp({
          ...req,
          ...(projectId ? {projectId} : {}),
          ...(worktreeId ? {worktreeId} : {}),
          ...((req.type === 'mcp.list' || req.type === 'mcp.trust') &&
          projectDirs
            ? {projectDirs}
            : {}),
        } as McpRequest),
      ),
    [projectId, worktreeId, projectDirs, updateView],
  );

  /** Sends a request, showing its error instead of throwing; resolves whether it worked. */
  const run = useCallback(
    async (req: McpRequest) => {
      try {
        await send(req);
        setError(null);

        return true;
      } catch (err) {
        setError(ipcErrorMessage(err));

        return false;
      }
    },
    [send],
  );

  useEffect(() => {
    const refresh = () => void send({type: 'mcp.list'}).catch(() => {});

    refresh();

    return host.onMcpChanged(refresh);
  }, [scopeKey, send]);

  return {view, error, send, run};
}
