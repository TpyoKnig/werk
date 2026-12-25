import {CircleAlertIcon, ExternalLinkIcon, Loader2Icon} from 'lucide-react';
import {useEffect, useRef, useState} from 'react';

import {Field, FieldLabel} from '@/components/field';
import {Alert, AlertDescription} from '@/components/ui/alert';
import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {Input} from '@/components/ui/input';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {type RemoteSignIn, useRemoteSignIn} from '@/lib/subscription-sign-in';

const COPY = {
  anthropic: {
    title: 'Sign in with Claude',
    help: 'Allow access on the sign-in page. Claude then shows a code: copy it and paste it here.',
    field: 'Code',
  },
  openai: {
    title: 'Sign in with ChatGPT',
    help: 'Allow access on the sign-in page. Your browser then ends on a 127.0.0.1 page that doesn’t load: copy its full address and paste it here.',
    field: 'Callback URL',
  },
};

/** How often the host is asked where the sign-in stands. */
const CHECK_MS = 2000;

/** Finishes a subscription sign-in on a remote host, which can't open the user's browser or be reached by its redirect. */
export function RemoteSignInDialog() {
  const signIn = useRemoteSignIn();

  // Keyed by page, so a second pass starts with an empty field.
  return signIn && <SignInForm key={signIn.url} signIn={signIn} />;
}

function SignInForm({signIn}: {signIn: RemoteSignIn}) {
  const [response, setResponse] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unreachable, setUnreachable] = useState(false);
  // The host ended this sign-in: only Cancel is left.
  const [failed, setFailed] = useState(false);
  const copy = COPY[signIn.provider];

  // False once this form is gone or the sign-in has failed: what is still on its way then is no longer for it.
  const live = useRef(true);

  // Checks go on while a submit is out: if its answer is lost, they are what ends the wait. One at a time.
  useEffect(() => {
    live.current = true;
    let checking = false;

    const timer = setInterval(() => {
      if (checking) return;
      checking = true;
      signIn
        .check()
        .then(
          failure => {
            if (!live.current) return;
            setUnreachable(false);
            if (!failure) return;
            live.current = false;
            clearInterval(timer);
            setError(failure);
            setBusy(false);
            setFailed(true);
          },
          () => {
            if (live.current) setUnreachable(true);
          },
        )
        .finally(() => (checking = false));
    }, CHECK_MS);

    return () => {
      live.current = false;
      clearInterval(timer);
    };
  }, [signIn]);

  const submit = async () => {
    setBusy(true);
    setError(null);

    try {
      await signIn.submit(response.trim());
    } catch (err) {
      if (!live.current) return;
      // `fetch` rejects with a TypeError when it can't connect. The code may have arrived all the same: the checks tell.
      if (err instanceof TypeError) setUnreachable(true);
      else setError(ipcErrorMessage(err));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      disablePointerDismissal
      onOpenChange={open => {
        if (!open) signIn.cancel();
      }}
    >
      <DialogContent className="sm:max-w-md">
        <form
          className="contents"
          onSubmit={e => {
            e.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle className="type-body-strong">{copy.title}</DialogTitle>
            <DialogDescription className="type-small leading-relaxed text-muted-ink">
              {copy.help}
            </DialogDescription>
          </DialogHeader>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="self-start"
            onClick={() => window.open(signIn.url, '_blank', 'noreferrer')}
          >
            Open sign-in page
            <ExternalLinkIcon className="size-3.5" />
          </Button>
          <Field>
            <FieldLabel htmlFor="remote-sign-in-response">
              {copy.field}
            </FieldLabel>
            <Input
              id="remote-sign-in-response"
              className="h-8 font-mono type-small"
              value={response}
              onChange={e => setResponse(e.target.value)}
              disabled={busy || failed}
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
          {(error || unreachable || signIn.again) && (
            <Alert variant="destructive">
              <CircleAlertIcon />
              <AlertDescription>
                {error ??
                  (unreachable
                    ? 'Can’t reach the server. Still trying…'
                    : 'That wasn’t accepted. Open the sign-in page again and paste the new address.')}
              </AlertDescription>
            </Alert>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={signIn.cancel}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={busy || failed || !response.trim()}
            >
              {busy && <Loader2Icon className="size-3.5 animate-spin" />}
              Complete sign-in
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
