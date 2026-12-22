import type {
  LocalApi,
  McpInstallRequest,
} from '@n8n-werk/protocol/host-api/ipc';
import {useEffect, useRef, useSyncExternalStore} from 'react';

export interface PendingMcpInstall extends McpInstallRequest {
  id: number;
}

export interface McpPanelDialogState<TServer extends {name: string}> {
  server?: TServer;
  custom?: boolean;
}

export interface ResolvedMcpServerDialog<TServer extends {name: string}> {
  key: string;
  server: TServer | undefined;
  prefill: PendingMcpInstall | undefined;
  initialStep: 'form' | undefined;
  previousName: string | undefined;
  closePendingInstallId: number | undefined;
}

type McpInstallApi = Pick<
  LocalApi,
  'onMcpInstallRequested' | 'takePendingMcpInstall'
>;

let nextId = 0;
let pending: PendingMcpInstall | null = null;
let checking = false;
let queued = false;
let activeOpenHandler: (() => void) | null = null;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) listener();
}

export function getPendingMcpInstall(): PendingMcpInstall | null {
  return pending;
}

function setPendingMcpInstall(request: McpInstallRequest): PendingMcpInstall {
  pending = {id: ++nextId, name: request.name, url: request.url};
  notifyListeners();

  return pending;
}

export function clearPendingMcpInstall(id?: number): void {
  if (!pending) return;
  if (id !== undefined && pending.id !== id) return;
  pending = null;
  notifyListeners();
}

export function usePendingMcpInstall(): PendingMcpInstall | null {
  return useSyncExternalStore(
    listener => {
      listeners.add(listener);

      return () => listeners.delete(listener);
    },
    () => pending,
  );
}

/** Precedence between a manually opened Add/Edit dialog and an incoming deep-link prefill. */
export function resolveMcpServerDialog<TServer extends {name: string}>(
  pendingInstall: PendingMcpInstall | null,
  dialog: McpPanelDialogState<TServer> | null,
): ResolvedMcpServerDialog<TServer> | null {
  if (dialog) {
    return {
      key: dialog.server ? `edit:${dialog.server.name}` : 'add:manual',
      server: dialog.server,
      prefill: undefined,
      initialStep: dialog.custom ? 'form' : undefined,
      previousName: dialog.server?.name,
      closePendingInstallId: undefined,
    };
  }

  if (!pendingInstall) return null;

  return {
    key: `install:${pendingInstall.id}`,
    server: undefined,
    prefill: pendingInstall,
    initialStep: 'form',
    previousName: undefined,
    closePendingInstallId: pendingInstall.id,
  };
}

function drainPendingMcpInstall(api: McpInstallApi): void {
  if (checking) {
    queued = true;

    return;
  }

  checking = true;
  queued = false;

  void api
    .takePendingMcpInstall()
    .then(request => {
      if (!request) return;
      // Always commit a destructively claimed request so StrictMode cleanup cannot drop it.
      setPendingMcpInstall(request);
      activeOpenHandler?.();
    })
    .catch(() => {})
    .finally(() => {
      checking = false;
      if (queued) drainPendingMcpInstall(api);
    });
}

/** Subscribe before checking for a cold-start deep link so no install request is missed. */
export function listenForMcpInstalls(
  api: McpInstallApi | undefined,
  onOpenMcpSettings: () => void,
): (() => void) | undefined {
  if (!api) return;

  activeOpenHandler = onOpenMcpSettings;
  if (pending) onOpenMcpSettings();

  const check = () => drainPendingMcpInstall(api);
  const unsubscribe = api.onMcpInstallRequested(check);
  check();

  return () => {
    if (activeOpenHandler === onOpenMcpSettings) activeOpenHandler = null;
    unsubscribe();
  };
}

export function useMcpInstallListener(
  api: LocalApi | undefined,
  onOpenMcpSettings: () => void,
): void {
  const openSettings = useRef(onOpenMcpSettings);

  useEffect(() => {
    openSettings.current = onOpenMcpSettings;
  }, [onOpenMcpSettings]);

  useEffect(
    () => listenForMcpInstalls(api, () => openSettings.current()),
    [api],
  );
}
