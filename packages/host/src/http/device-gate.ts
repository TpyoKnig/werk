import {API_ROUTES} from '@n8n-werk/protocol/constants';

import type {DeviceStore} from './devices';
import type {Gate, Reached} from './http-server';
import {
  assertSameOriginMutation,
  clearSessionCookieHeaders,
  HttpError,
  readJson,
  requestToken,
  send,
  sessionCookieHeader,
} from './respond';

export interface DeviceGateOptions {
  /** The host is the desktop app: devices are paired and removed there, never by another device. */
  desktop?: boolean;
  /** A device was just paired. */
  onPaired?: () => void;
}

/** One person's host: devices pair with a code shown where it runs, and all reach the same host. */
export function deviceGate(
  devices: DeviceStore,
  host: Reached,
  {desktop = false, onPaired}: DeviceGateOptions = {},
): Gate {
  return {
    refusal: 'Pair this device first.',
    reach: token => (devices.authenticate(token) ? host : undefined),
    capabilities: () => ({signIn: 'pairing', ...(desktop && {desktop})}),
    async routes(req, res, path) {
      const method = req.method ?? 'GET';

      const authed = () => {
        assertSameOriginMutation(req);
        const token = requestToken(req);

        if (!token || !devices.authenticate(token))
          throw new HttpError(401, 'Pair this device first.');

        return token;
      };

      if (method === 'GET' && path === API_ROUTES.me) {
        const token = authed();
        res.setHeader('set-cookie', sessionCookieHeader(req, token));
        send(res, 200, {paired: true});

        return true;
      }

      if (method === 'POST' && path === API_ROUTES.signOut) {
        authed();
        res.setHeader('set-cookie', clearSessionCookieHeaders(req));
        send(res, 200, {ok: true});

        return true;
      }

      if (method === 'POST' && path === API_ROUTES.pair) {
        const body = (await readJson(req)) as {code?: unknown; name?: unknown};
        const paired =
          typeof body.code === 'string' &&
          devices.pair(
            body.code,
            typeof body.name === 'string' ? body.name : 'Device',
          );

        if (!paired)
          throw new HttpError(
            403,
            'That code is wrong or no longer works. Get a new one and try again.',
          );
        res.setHeader('set-cookie', sessionCookieHeader(req, paired.token));
        send(res, 200, paired);
        onPaired?.();

        return true;
      }

      if (desktop) return false;

      if (method === 'GET' && path === API_ROUTES.devices) {
        authed();
        send(res, 200, devices.list());

        return true;
      }

      if (method === 'POST' && path === API_ROUTES.pairings) {
        authed();
        send(res, 200, devices.newPairingCode());

        return true;
      }

      const revoke = /^\/api\/devices\/([0-9a-f]+)$/.exec(path);

      if (method === 'DELETE' && revoke) {
        authed();
        if (!devices.revoke(revoke[1]!))
          throw new HttpError(404, 'No such device.');
        send(res, 200, {ok: true});

        return true;
      }

      return false;
    },
  };
}
