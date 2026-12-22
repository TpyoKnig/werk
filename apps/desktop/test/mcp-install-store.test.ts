import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {McpInstallRequest} from '@n8n-werk/protocol/host-api/ipc';

import {
  clearPendingMcpInstall,
  getPendingMcpInstall,
  listenForMcpInstalls,
  resolveMcpServerDialog,
} from '../src/renderer/src/features/mcp/mcp-install-store.ts';

function flush(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0));
}

test('listenForMcpInstalls drains cold-start requests and handles warm push events', async () => {
  clearPendingMcpInstall();

  let pending: McpInstallRequest | null = {
    name: 'n8n',
    url: 'https://example.com/mcp-server/http',
  };

  const listeners = new Set<(payload: null) => void>();
  let openedCount = 0;

  const api = {
    takePendingMcpInstall: async () => {
      const next = pending;
      pending = null;

      return next;
    },
    onMcpInstallRequested: (listener: (payload: null) => void) => {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
  };

  const stop = listenForMcpInstalls(api, () => {
    openedCount += 1;
  });

  await flush();
  const first = getPendingMcpInstall();
  assert.ok(first);
  assert.equal(first.name, 'n8n');
  assert.equal(first.url, 'https://example.com/mcp-server/http');
  assert.equal(openedCount, 1);

  // Warm deep link replaces the pending prefill with a fresh id and opens MCP settings again.
  pending = {
    name: 'n8n-staging',
    url: 'https://staging.example.com/mcp-server/http',
  };

  for (const listener of listeners) listener(null);
  await flush();

  const second = getPendingMcpInstall();
  assert.ok(second);
  assert.notEqual(second.id, first.id);
  assert.equal(second.name, 'n8n-staging');
  assert.equal(second.url, 'https://staging.example.com/mcp-server/http');
  assert.equal(openedCount, 2);

  // Clearing an older id does not clear the newer pending install.
  clearPendingMcpInstall(first.id);
  assert.equal(getPendingMcpInstall()?.id, second.id);

  clearPendingMcpInstall(second.id);
  assert.equal(getPendingMcpInstall(), null);

  stop?.();
  assert.equal(listeners.size, 0);
});

test('listenForMcpInstalls returns undefined when api is absent and ignores null cold starts', async () => {
  clearPendingMcpInstall();

  let openedCount = 0;
  assert.equal(
    listenForMcpInstalls(undefined, () => {
      openedCount += 1;
    }),
    undefined,
  );

  assert.equal(openedCount, 0);

  const stop = listenForMcpInstalls(
    {
      takePendingMcpInstall: async () => null,
      onMcpInstallRequested: () => () => {},
    },
    () => {
      openedCount += 1;
    },
  );

  await flush();
  assert.equal(getPendingMcpInstall(), null);
  assert.equal(openedCount, 0);
  stop?.();
});

test('listenForMcpInstalls preserves a claimed cold-start request across StrictMode cleanup and remount', async () => {
  clearPendingMcpInstall();

  let resolveFirst: ((req: McpInstallRequest | null) => void) | undefined;
  let calls = 0;
  const api = {
    takePendingMcpInstall: () => {
      calls += 1;

      if (calls === 1) {
        return new Promise<McpInstallRequest | null>(resolve => {
          resolveFirst = resolve;
        });
      }

      return Promise.resolve(null);
    },
    onMcpInstallRequested: () => () => {},
  };

  let firstOpened = 0;
  let secondOpened = 0;

  // Simulate React StrictMode: mount -> cleanup while IPC is in flight -> remount.
  const stop1 = listenForMcpInstalls(api, () => {
    firstOpened += 1;
  });

  stop1?.();

  const stop2 = listenForMcpInstalls(api, () => {
    secondOpened += 1;
  });

  resolveFirst?.({name: 'cold-n8n', url: 'https://cold.example.com/mcp'});
  await flush();

  assert.equal(getPendingMcpInstall()?.name, 'cold-n8n');
  assert.equal(firstOpened, 0);
  assert.equal(secondOpened, 1);

  stop2?.();
  clearPendingMcpInstall();
});

test('listenForMcpInstalls keeps a request resolved after cleanup and opens settings on the next mount', async () => {
  clearPendingMcpInstall();

  let resolveFirst: ((req: McpInstallRequest | null) => void) | undefined;
  let calls = 0;
  const api = {
    takePendingMcpInstall: () => {
      calls += 1;

      if (calls === 1) {
        return new Promise<McpInstallRequest | null>(resolve => {
          resolveFirst = resolve;
        });
      }

      return Promise.resolve(null);
    },
    onMcpInstallRequested: () => () => {},
  };

  let firstOpened = 0;
  const stop1 = listenForMcpInstalls(api, () => {
    firstOpened += 1;
  });

  stop1?.();

  resolveFirst?.({name: 'late-n8n', url: 'https://late.example.com/mcp'});
  await flush();
  assert.equal(firstOpened, 0);
  assert.equal(getPendingMcpInstall()?.name, 'late-n8n');

  let secondOpened = 0;
  const stop2 = listenForMcpInstalls(api, () => {
    secondOpened += 1;
  });

  await flush();

  assert.equal(secondOpened, 1);
  assert.equal(getPendingMcpInstall()?.name, 'late-n8n');

  stop2?.();
  clearPendingMcpInstall();
});

test('listenForMcpInstalls recovers from a rejected cold-start promise and serializes overlapping pushes', async () => {
  clearPendingMcpInstall();

  const listeners = new Set<(payload: null) => void>();
  const queue: Array<() => Promise<McpInstallRequest | null>> = [
    () => Promise.reject(new Error('ipc unavailable')),
  ];

  let resolvePush1: ((req: McpInstallRequest | null) => void) | undefined;
  queue.push(
    () =>
      new Promise<McpInstallRequest | null>(resolve => {
        resolvePush1 = resolve;
      }),
  );

  queue.push(() =>
    Promise.resolve({name: 'latest', url: 'https://latest.example.com/mcp'}),
  );

  let openedCount = 0;
  const api = {
    takePendingMcpInstall: () => {
      const next = queue.shift();

      return next ? next() : Promise.resolve(null);
    },
    onMcpInstallRequested: (listener: (payload: null) => void) => {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
  };

  const stop = listenForMcpInstalls(api, () => {
    openedCount += 1;
  });

  // Cold-start rejection does not break the listener.
  await flush();
  assert.equal(getPendingMcpInstall(), null);
  assert.equal(openedCount, 0);

  // Two rapid overlapping pushes serialize so the second always wins.
  for (const listener of listeners) listener(null);
  for (const listener of listeners) listener(null);
  assert.equal(queue.length, 1);

  resolvePush1?.({name: 'earlier', url: 'https://earlier.example.com/mcp'});
  await flush();

  assert.equal(getPendingMcpInstall()?.name, 'latest');
  assert.equal(getPendingMcpInstall()?.url, 'https://latest.example.com/mcp');
  assert.equal(openedCount, 2);

  stop?.();
  clearPendingMcpInstall();
});

test('resolveMcpServerDialog keeps open dialogs until closed and uses disjoint dialog keys', () => {
  const existing = {name: 'install-7'};
  const pending = {
    id: 7,
    name: 'n8n',
    url: 'https://example.com/mcp-server/http',
  };

  assert.equal(resolveMcpServerDialog(null, null), null);

  // Edit dialog without a pending install preserves server and previousName with an edit: key prefix.
  assert.deepEqual(resolveMcpServerDialog(null, {server: existing}), {
    key: 'edit:install-7',
    server: existing,
    prefill: undefined,
    initialStep: undefined,
    previousName: 'install-7',
    closePendingInstallId: undefined,
  });

  // Manual custom add dialog opens on the form step with no previousName.
  assert.deepEqual(resolveMcpServerDialog(null, {custom: true}), {
    key: 'add:manual',
    server: undefined,
    prefill: undefined,
    initialStep: 'form',
    previousName: undefined,
    closePendingInstallId: undefined,
  });

  // Incoming deep link waits while an edit dialog is open so unsaved form state is preserved.
  assert.deepEqual(resolveMcpServerDialog(pending, {server: existing}), {
    key: 'edit:install-7',
    server: existing,
    prefill: undefined,
    initialStep: undefined,
    previousName: 'install-7',
    closePendingInstallId: undefined,
  });

  // Once the manual dialog closes, the pending deep link opens in Add mode with an install: key prefix.
  assert.deepEqual(resolveMcpServerDialog(pending, null), {
    key: 'install:7',
    server: undefined,
    prefill: pending,
    initialStep: 'form',
    previousName: undefined,
    closePendingInstallId: 7,
  });
});
