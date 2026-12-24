import {HttpHostTransport} from '@n8n-werk/protocol/host-api/http-transport';
import type {N8nWerkApi} from '@n8n-werk/protocol/host-api/ipc';
import {
  invokeChannels,
  pushChannels,
} from '@n8n-werk/protocol/host-api/ipc-channels';
import {ViewingTracker} from '@n8n-werk/protocol/host-api/open-thread';
import type {SessionInfo} from '@n8n-werk/protocol/host-api/types';
import {
  type WorkspaceChanges,
  type WorkspaceUpdate,
  workspaceClient,
} from '@n8n-werk/protocol/host-api/workspace-delta';

type Listener = (payload: unknown) => void;

export interface RemoteHostOptions {
  /** The host's address, e.g. `http://n8n-loop.tailnet:4317`; empty for the page's own origin. */
  base: string;
  /** Optional bearer token; omit in browser clients that authenticate via the HttpOnly session cookie. */
  token?: string;
  /** The host returned 401 (revoked session, or its data was reset). */
  onUnauthorized: () => void;
  /** The host no longer serves this version of the app; it has to be updated (or the page reloaded) first. */
  onOutdated?: (message: string) => void;
  /** The event stream reconnected after a drop, so callers can resync any active state. */
  onReconnect?: () => void;
  /** Whether the server disabled telemetry via process environment variables. */
  telemetryDisabled?: boolean;
  /** The host is the desktop app, serving this device over the user's own network. */
  desktop?: boolean;
  /** Reconnect when the page comes back to the front: phones drop a page's connections while it's away. */
  reconnectOnReturn?: boolean;
}

/** A page away for less than this most likely still has its connection. */
const AWAY_MS = 5_000;

/**
 * The host API over HTTP to a host on another machine: each call is a `POST /api/call`, and pushes arrive on one server-sent event
 * stream that reopens itself when it drops. Delegates HTTP/SSE transport to the shared `HttpHostTransport`.
 */
export function remoteHost({
  base,
  token,
  onUnauthorized,
  onOutdated,
  onReconnect,
  telemetryDisabled,
  desktop,
  reconnectOnReturn,
}: RemoteHostOptions): N8nWerkApi {
  const listeners = new Map<string, Set<Listener>>();
  const viewing = new ViewingTracker();

  const emit = (name: string, payload: unknown) => {
    for (const listener of listeners.get(name) ?? []) {
      try {
        listener(payload);
      } catch (err) {
        console.error(`A ${name} listener failed:`, err);
      }
    }
  };

  const transport = new HttpHostTransport({
    base,
    token,
    onUnauthorized,
    onOutdated,
    hangOnUnauthorized: true,
    viewing: () => viewing.current,
    onDisconnect: err => {
      console.warn('Lost the connection to the host; retrying.', err);
    },
    onReconnect: () => {
      void workspace
        .get()
        .then(ws => emit('workspaceChanged', ws))
        .catch(() => {});

      void transport
        .call('getSettings', [])
        .then(s => emit('settingsChanged', s))
        .catch(() => {});

      emit('mcpChanged', undefined);
      emit('botsChanged', undefined);
      emit('todosChanged', undefined);
      emit('scratchpadChanged', {});
      onReconnect?.();
    },
  });

  const workspace = workspaceClient(
    cursor =>
      transport.call('getWorkspaceChanges', [
        cursor,
      ]) as Promise<WorkspaceChanges>,
  );

  transport.startEvents((name, value) => {
    if (name === 'workspaceChanged') {
      void workspace
        .received(value as WorkspaceUpdate)
        .then(ws => emit(name, ws))
        .catch(() => {});
    } else {
      if (name === 'sessionChanged') viewing.pushed(value as SessionInfo);
      emit(name, value);
    }
  });

  if (reconnectOnReturn) {
    let leftAt = Date.now();

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) leftAt = Date.now();
      else if (Date.now() - leftAt > AWAY_MS) transport.reconnect();
    });
  }

  const api: Record<string, unknown> = {
    platform: 'web',
    // The host isn't on this machine: no dialogs, terminals or file paths.
    capabilities: {local: false, ...(desktop && {desktop})},
    pathForFile: () => '',
    ...(telemetryDisabled ? {telemetryDisabled: true} : {}),
  };

  for (const name of Object.keys(invokeChannels)) {
    api[name] = (...args: unknown[]) => transport.call(name, args);
  }

  api.getWorkspace = () => workspace.get();

  api.getSession = async () => {
    const session = (await transport.call('getSession', [])) as SessionInfo;
    viewing.fetched(session);

    return session;
  };

  api.openThread = async (id: string) => {
    viewing.opened(id);

    try {
      await transport.call('openThread', [id]);
    } catch (err) {
      viewing.openFailed(id);
      throw err;
    }
  };

  // Known before its session is pushed, as a message may follow at once.
  api.newThread = async (projectId: string, ...rest: unknown[]) => {
    const draftRevision = await transport.call<string>('newThread', [
      projectId,
      ...rest,
    ]);

    viewing.fetched({projectId, threadId: null, draftRevision});

    return draftRevision;
  };

  for (const name of Object.keys(pushChannels)) {
    api[`on${name[0]!.toUpperCase()}${name.slice(1)}`] = (
      listener: Listener,
    ) => {
      const set = listeners.get(name) ?? new Set();
      set.add(listener);
      listeners.set(name, set);

      return () => set.delete(listener);
    };
  }

  return api as unknown as N8nWerkApi;
}
