import {API_ROUTES} from '@n8n-werk/protocol/constants';
import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';

import {ConnectionErrorPage} from '@/app/connection-error-page';
import {PairPage} from '@/app/pair-page';
import {finishSignIn} from '@/app/sign-in';
import {SignInPage} from '@/app/sign-in-page';
import {applyAccessibility} from '@/lib/accessibility';
import {HOST_RECONNECTED_EVENT, installHost} from '@/lib/host';
import {remoteHost} from '@/lib/remote-host';
import {applyTheme} from '@/lib/theme';
import {
  emitUnexpectedWebSignOut,
  isExplicitWebSignOut,
} from '@/lib/web-session';

import './styles/index.css';

/** The web client's entry: the desktop renderer, talking to the host that serves this page: a cloud one, or the desktop app. */

const LEGACY_TOKEN_KEY = 'rokura.deviceToken';
const RELOADED_KEY = 'n8n-werk.reloadedForHost';
const PRELOAD_RELOAD_KEY = 'n8n-werk.reloadedForAssets';
// The host serves this page, so its API is on the same origin.
const BASE = '';

type SignInMode = 'pairing' | 'google' | 'local';

// After a server rebuild, an already-open tab can request a retired hashed chunk (e.g. Monaco or xterm loaded via
// React.lazy). Reload once so the browser fetches the new HTML and chunk manifest instead of crashing into a blank screen.
const reloadKey = `${PRELOAD_RELOAD_KEY}:${location.pathname}`;
window.addEventListener('vite:preloadError', event => {
  if (sessionStorage.getItem(reloadKey)) return;
  event.preventDefault();
  sessionStorage.setItem(reloadKey, '1');
  location.reload();
});

// Clear the guard only after the page has settled so a persistent broken chunk cannot cause a reload loop.
window.setTimeout(() => sessionStorage.removeItem(reloadKey), 10_000);

/** The secret of a pairing QR code (`#pair=…`), taken out of the address so it isn't kept, shared or bookmarked. */
function takePairingSecret(): string | undefined {
  const secret = /^#pair=([\w-]+)$/.exec(location.hash)?.[1];
  if (secret)
    history.replaceState(null, '', `${location.pathname}${location.search}`);

  return secret;
}

function readLegacyToken(): string | null {
  try {
    return localStorage.getItem(LEGACY_TOKEN_KEY);
  } catch {
    return null;
  }
}

function clearLegacyToken(): void {
  try {
    localStorage.removeItem(LEGACY_TOKEN_KEY);
  } catch {
    // Storage unavailable; nothing to clear.
  }
}

interface Capabilities {
  signIn: SignInMode;
  telemetryDisabled: boolean;
  /** The desktop app serves this page, to the user's phone. */
  desktop: boolean;
}

async function readCapabilities(): Promise<Capabilities> {
  const caps = (await fetch(`${BASE}${API_ROUTES.capabilities}`)
    .then(r => (r.ok ? r.json() : {}))
    .catch(() => ({}))) as Partial<Capabilities>;

  return {
    signIn:
      caps.signIn === 'google' || caps.signIn === 'local'
        ? caps.signIn
        : 'pairing',
    telemetryDisabled: caps.telemetryDisabled === true,
    desktop: caps.desktop === true,
  };
}

function start(
  {telemetryDisabled, desktop}: Capabilities,
  signedInEmail?: string,
): void {
  let unauthorizedCheck: Promise<void> | null = null;
  let notified = false;

  const confirmUnauthorized = () => {
    if (notified || unauthorizedCheck || isExplicitWebSignOut()) return;

    unauthorizedCheck = (async () => {
      try {
        const res = await fetch(`${BASE}${API_ROUTES.me}`, {
          credentials: 'same-origin',
        });

        if (res.status !== 401) return;
      } catch {
        // Network or transient server outage: keep the session alive.
        return;
      }

      if (isExplicitWebSignOut() || notified) return;
      notified = true;
      clearLegacyToken();
      const {signIn: provider} = await readCapabilities();

      emitUnexpectedWebSignOut({
        reason: desktop
          ? 'This device is no longer paired with your computer. Pair it again in Settings → Mobile there.'
          : 'Your session is no longer active. It may have been ended from another device or reset on the server.',
        ...(signedInEmail && {email: signedInEmail}),
        provider,
      });
    })().finally(() => {
      unauthorizedCheck = null;
    });
  };

  installHost(
    remoteHost({
      base: BASE,
      onUnauthorized: confirmUnauthorized,
      // The host serves this page, so a newer host means a newer page: load it once, and don't loop if it's still old.
      onOutdated: message => {
        if (sessionStorage.getItem(RELOADED_KEY)) return console.error(message);
        sessionStorage.setItem(RELOADED_KEY, '1');
        location.reload();
      },
      onReconnect: () => {
        window.dispatchEvent(new Event(HOST_RECONNECTED_EVENT));
      },
      telemetryDisabled,
      desktop,
      reconnectOnReturn: window.matchMedia('(pointer: coarse)').matches,
    }),
  );

  // The app reads the host as its modules load, so it's imported only once the host is in place.
  void import('./main');
}

function reloadPaired(): void {
  // POST /api/pair already set the HttpOnly session cookie.
  clearLegacyToken();
  location.reload();
}

/** No valid session yet: pair with a code (one person's server) or sign in (an accounts' server). */
async function showFrontDoor(
  root: ReturnType<typeof createRoot>,
  {error, secret}: {error?: string; secret?: string} = {},
): Promise<void> {
  const {signIn: mode, desktop} = await readCapabilities();

  root.render(
    <StrictMode>
      {mode === 'google' || mode === 'local' ? (
        <SignInPage base={BASE} provider={mode} error={error} />
      ) : (
        <PairPage
          base={BASE}
          desktop={desktop}
          secret={secret}
          onPaired={reloadPaired}
        />
      )}
    </StrictMode>,
  );
}

async function boot(secret?: string): Promise<void> {
  const root = createRoot(document.getElementById('root')!);
  const capsPromise = readCapabilities();

  try {
    const signedIn = await finishSignIn(BASE);

    if (signedIn) {
      // POST /auth/token already set the HttpOnly session cookie; remove any legacy localStorage token.
      clearLegacyToken();
      const caps = await capsPromise;
      root.unmount();

      return start(caps);
    }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);

    return showFrontDoor(root, {error});
  }

  // Check session via HttpOnly cookie; if a legacy localStorage token exists, send it once so the server promotes it.
  const legacy = readLegacyToken();

  try {
    const res = await fetch(`${BASE}${API_ROUTES.me}`, {
      credentials: 'same-origin',
      ...(legacy ? {headers: {authorization: `Bearer ${legacy}`}} : {}),
    });

    if (res.ok) {
      if (legacy) clearLegacyToken();
      const body = (await res.json().catch(() => ({}))) as {
        account?: {email?: string};
      };

      const caps = await capsPromise;
      root.unmount();

      return start(caps, body.account?.email);
    }

    if (res.status === 401) {
      if (legacy) clearLegacyToken();

      return showFrontDoor(root, {secret});
    }

    root.render(
      <StrictMode>
        <ConnectionErrorPage
          message={`The server returned ${res.status}. Your session is still saved. Try again in a moment.`}
          onRetry={() => {
            root.unmount();
            void boot(secret);
          }}
        />
      </StrictMode>,
    );
  } catch {
    root.render(
      <StrictMode>
        <ConnectionErrorPage
          message="Check your internet connection and try again. Your session is still saved."
          onRetry={() => {
            root.unmount();
            void boot(secret);
          }}
        />
      </StrictMode>,
    );
  }
}

applyAccessibility();
applyTheme();
void boot(takePairingSecret());
