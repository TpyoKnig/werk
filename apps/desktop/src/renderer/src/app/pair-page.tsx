import {API_ROUTES} from '@n8n-werk/protocol/constants';
import {type FormEvent, useCallback, useEffect, useRef, useState} from 'react';

import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';

function deviceName(): string {
  const ua = navigator.userAgent;
  const os = /iPhone|iPad/.test(ua)
    ? 'iOS'
    : /Android/.test(ua)
      ? 'Android'
      : /Mac/.test(ua)
        ? 'Mac'
        : /Windows/.test(ua)
          ? 'Windows'
          : 'Linux';

  return `Browser on ${os}`;
}

/**
 * The web client's sign-in on one person's host: trades a six-digit code, or the secret of the QR code that opened this
 * page, for this device's own token.
 */
export function PairPage({
  base,
  desktop,
  secret,
  onPaired,
}: {
  /** Where the host's API is. */
  base: string;
  /** The host is the desktop app, which shows its codes in Settings; a server prints one in its log. */
  desktop?: boolean;
  /** From the QR code; used at once. */
  secret?: string;
  onPaired: (token: string) => void;
}) {
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(Boolean(secret));

  const pair = useCallback(
    async (given: string) => {
      setBusy(true);
      setError(null);

      try {
        const res = await fetch(`${base}${API_ROUTES.pair}`, {
          method: 'POST',
          headers: {'content-type': 'application/json'},
          body: JSON.stringify({code: given, name: deviceName()}),
        });

        const body = (await res.json()) as {token?: string; error?: string};
        if (!res.ok || !body.token)
          throw new Error(body.error ?? 'Pairing failed.');
        onPaired(body.token);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        setBusy(false);
      }
    },
    [base, onPaired],
  );

  // It works once, and React may run an effect twice.
  const spent = useRef(false);

  useEffect(() => {
    if (!secret || spent.current) return;
    spent.current = true;
    void pair(secret);
  }, [secret, pair]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void pair(code);
  };

  return (
    <main className="flex h-full items-center justify-center p-6">
      <form onSubmit={submit} className="flex w-full max-w-sm flex-col gap-3">
        <h1 className="type-title text-ink">Pair this device</h1>
        <p className="type-small text-muted-ink">
          {desktop
            ? 'On your computer, open Settings → Mobile in n8n Werk and choose Pair a phone. Then enter the six-digit code it shows.'
            : 'Enter the six-digit code from the host’s log. Each device gets its own access, which you can revoke later.'}
        </p>
        <Input
          autoFocus={!secret}
          inputMode="numeric"
          autoComplete="one-time-code"
          placeholder="123456"
          value={code}
          onChange={e => setCode(e.target.value)}
        />
        {error && <p className="type-small text-error-ink">{error}</p>}
        <Button type="submit" disabled={busy || code.trim().length < 6}>
          {busy ? 'Pairing…' : 'Pair'}
        </Button>
      </form>
    </main>
  );
}
