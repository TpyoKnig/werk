import assert from 'node:assert/strict';
import type {AddressInfo} from 'node:net';
import {describe, it} from 'node:test';

import {createHttpServer} from '@n8n-werk/host/http';
import {
  createTelemetryClient,
  type TelemetryAdapter,
} from '@n8n-werk/telemetry';

describe('HTTP server /healthz security gating', () => {
  it('returns minimal {ok: true} publicly and verbose diagnostics only when authenticated', async () => {
    const server = createHttpServer({
      gate: {
        refusal: 'Unauthorized',
        routes: async () => false,
        reach: token =>
          token === 'valid-token'
            ? {
                dispatcher: {handle: async () => null} as never,
                events: {subscribe: () => () => {}} as never,
              }
            : undefined,
      },
      healthCheck: () => ({
        pool: {totalCount: 2, idleCount: 1, waitingCount: 0, max: 15},
        memoryMb: {rss: 120, heapUsed: 64},
      }),
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const {port} = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    try {
      // Public request (even with ?verbose=1) gets minimal {ok: true}.
      const pubRes = await fetch(`${base}/healthz?verbose=1`);
      assert.equal(pubRes.status, 200);
      assert.deepEqual(await pubRes.json(), {ok: true});

      // Authenticated request with ?verbose=1 gets full diagnostics.
      const authRes = await fetch(`${base}/healthz?verbose=1`, {
        headers: {authorization: 'Bearer valid-token'},
      });

      assert.equal(authRes.status, 200);
      const body = (await authRes.json()) as {
        ok: boolean;
        pool?: {max: number};
        memoryMb?: {rss: number};
      };

      assert.equal(body.ok, true);
      assert.equal(body.pool?.max, 15);
      assert.equal(body.memoryMb?.rss, 120);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('returns 503 {ok: false} without leaking internal error details on health failure', async () => {
    const server = createHttpServer({
      gate: {
        refusal: 'Unauthorized',
        routes: async () => false,
        reach: () => undefined,
      },
      healthCheck: () => {
        throw new Error('password authentication failed for user postgres');
      },
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const {port} = server.address() as AddressInfo;

    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      assert.equal(res.status, 503);
      assert.deepEqual(await res.json(), {ok: false});
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('captures unexpected HTTP 500 errors via telemetry with error_source cloud_http', async () => {
    const captured: Array<{error: Error; properties: Record<string, unknown>}> =
      [];

    const adapter: TelemetryAdapter = {
      name: 'test-http-errors',
      capture() {},
      captureException(error, properties) {
        captured.push({error, properties});
      },
      identify() {},
      reset() {},
      setSuperProperties() {},
      setEnabled() {},
      async flush() {},
      async shutdown() {},
    };

    const telemetry = createTelemetryClient({
      adapter,
      enabled: true,
      defaultDistinctId: 'server-test',
    });

    const server = createHttpServer({
      telemetry,
      gate: {
        refusal: 'Unauthorized',
        routes: async () => {
          throw new Error('unexpected route crash');
        },
        reach: () => undefined,
      },
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const {port} = server.address() as AddressInfo;

    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/boom`);
      assert.equal(res.status, 500);
      assert.equal(captured.length, 1);
      assert.equal(captured[0]?.error.message, 'unexpected route crash');
      assert.equal(captured[0]?.properties.error_source, 'cloud_http');
      assert.equal(captured[0]?.properties.handled, true);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('redirects browser SPA GETs from legacy hosts to canonical publicUrl without redirecting API or healthz', async () => {
    const server = createHttpServer({
      publicUrl: 'https://n8n-werk.app',
      gate: {
        refusal: 'Unauthorized',
        routes: async () => false,
        reach: () => undefined,
      },
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const {port} = server.address() as AddressInfo;

    try {
      const spa = await fetch(`http://127.0.0.1:${port}/threads?foo=1`, {
        redirect: 'manual',
        headers: {'x-forwarded-host': 'loop.n8n.io'},
      });

      assert.equal(spa.status, 302);
      assert.equal(
        spa.headers.get('location'),
        'https://n8n-werk.app/threads?foo=1',
      );

      const health = await fetch(`http://127.0.0.1:${port}/healthz`, {
        redirect: 'manual',
        headers: {'x-forwarded-host': 'loop.n8n.io'},
      });

      assert.equal(health.status, 200);

      const caps = await fetch(`http://127.0.0.1:${port}/api/capabilities`, {
        redirect: 'manual',
        headers: {'x-forwarded-host': 'loop.n8n.io'},
      });

      assert.equal(caps.status, 200);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
