import {CircleAlertIcon, ExternalLinkIcon, Loader2Icon} from 'lucide-react';
import {useState} from 'react';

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
import {
  type ClaudeCodeSignIn,
  SIGN_IN_ANSWER_LOST,
  useClaudeCodeSignIn,
} from '@/lib/subscription-sign-in';

/**
 * Finishes a Claude subscription sign-in on a remote host, which has no browser to open: the user opens Claude Code's
 * sign-in page here and pastes back the code it shows.
 */
export function ClaudeCodeSignInDialog(): React.JSX.Element | null {
  const signIn = useClaudeCodeSignIn();

  // Keyed by sign-in, so the next one starts with an empty field.
  return signIn && <SignInForm key={signIn.sessionId} signIn={signIn} />;
}

function SignInForm({signIn}: {signIn: ClaudeCodeSignIn}) {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Why the host ended this sign-in: only closing is left.
  const [failure, setFailure] = useState<unknown>();
  const failed = failure !== undefined;

  const submit = async () => {
    setBusy(true);
    setError(null);

    try {
      await signIn.submit(code.trim());
    } catch (err) {
      const message = ipcErrorMessage(err);
      setError(message);
      if (message !== SIGN_IN_ANSWER_LOST) setFailure(err);
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      disablePointerDismissal
      onOpenChange={open => {
        if (!open) signIn.close(failure);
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
            <DialogTitle className="type-body-strong">
              Sign in with Claude
            </DialogTitle>
            <DialogDescription className="type-small leading-relaxed text-muted-ink">
              Allow access on Claude’s sign-in page. It then shows a code: copy
              it and paste it here.
            </DialogDescription>
          </DialogHeader>
          <a
            href={signIn.authorizeUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 justify-self-start rounded-md border border-hairline bg-surface px-2.5 py-1.5 type-caption font-medium text-ink transition-colors hover:bg-canvas"
          >
            Open sign-in page
            <ExternalLinkIcon className="size-3" />
          </a>
          <Field>
            <FieldLabel htmlFor="claude-sign-in-code">Code</FieldLabel>
            <Input
              id="claude-sign-in-code"
              className="h-8 font-mono type-small"
              value={code}
              onChange={e => setCode(e.target.value)}
              disabled={busy || failed}
              autoComplete="off"
              spellCheck={false}
              autoFocus
            />
          </Field>
          {error && (
            <Alert variant="destructive">
              <CircleAlertIcon />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => signIn.close(failure)}
            >
              {failed ? 'Close' : 'Cancel'}
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={busy || failed || !code.trim()}
            >
              {busy && <Loader2Icon className="size-3.5 animate-spin" />}
              {busy ? 'Connecting…' : 'Connect'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
