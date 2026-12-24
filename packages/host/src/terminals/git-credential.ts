import {randomBytes} from 'node:crypto';

/**
 * Git in a cloud terminal signs in to the workspace's git hosts without the token ever being stored on the machine.
 * Git asks a credential helper; the helper, which runs in the terminal, prints a request (an escape sequence the
 * terminal doesn't show) with the shell's own nonce, turns echo off and reads one line from the terminal. The host
 * sees the request in the shell's output, takes it out, and types the token back. So the token goes only to git, only
 * when it asks, only over the connection the host already holds, and nothing on the machine can reach the host to ask
 * for it otherwise.
 */
const OSC = '\x1b]7799;loop-git-credential=';
const BEL = '\x07';

/** The shell's nonce, so text that merely looks like a request (a file `cat` prints) is never answered. */
export const newNonce = () => randomBytes(18).toString('base64url');

/**
 * Git's credential helper, inline: for `get` only, it asks over the terminal and answers git with the token as the
 * password of `x-access-token`, which GitHub takes for both kinds of token (other git hosts take any name). With no
 * terminal (`git` run by a script with its output piped and no tty), it gives nothing and git fails as it would
 * without a login.
 */
const HELPER = [
  'f() {',
  '[ "$1" = get ] || exit 0;',
  'cat >/dev/null;',
  '[ -n "$LOOP_GIT_NONCE" ] || exit 0;',
  '{ exec 3<>/dev/tty; } 2>/dev/null || exit 0;',
  's=$(stty -g <&3 2>/dev/null);',
  'stty -echo <&3 2>/dev/null;',
  `printf '\\033]7799;loop-git-credential=%s\\007' "$LOOP_GIT_NONCE" >&3;`,
  'IFS= read -r t <&3;',
  '[ -n "$s" ] && stty "$s" <&3 2>/dev/null;',
  'exec 3>&-;',
  '[ -n "$t" ] || exit 0;',
  `printf 'username=x-access-token\\npassword=%s\\n' "$t";`,
  '}; f',
].join(' ');

/**
 * The environment that points git at the helper for `origins` only, those of the workspace's repositories. For each, the
 * first value empties the helper list, so a helper the machine already has (one that stores what it's given) never sees
 * the token. With no origins the shell gets no nonce, so it has nothing to ask for the token with.
 */
export function gitCredentialEnv(
  nonce: string,
  origins: readonly string[],
): Record<string, string> {
  if (origins.length === 0) return {};
  const env: Record<string, string> = {
    LOOP_GIT_NONCE: nonce,
    GIT_CONFIG_COUNT: String(origins.length * 2),
  };

  origins.forEach((origin, i) => {
    const key = `credential.${origin}.helper`;
    env[`GIT_CONFIG_KEY_${2 * i}`] = key;
    env[`GIT_CONFIG_VALUE_${2 * i}`] = '';
    env[`GIT_CONFIG_KEY_${2 * i + 1}`] = key;
    env[`GIT_CONFIG_VALUE_${2 * i + 1}`] = `!${HELPER}`;
  });

  return env;
}

/**
 * Takes the helper's requests out of a shell's output. Output comes in chunks that can end partway through a request,
 * so the start of one is held back until the rest arrives. Requests with another nonce pass through unanswered.
 */
export class CredentialRequests {
  private held = '';

  constructor(
    private readonly nonce: string,
    private readonly onRequest: () => void,
  ) {}

  /** The output to show, with this shell's requests removed. */
  filter(chunk: string): string {
    let text = this.held + chunk;
    this.held = '';
    const wanted = `${OSC}${this.nonce}${BEL}`;
    let out = '';

    for (;;) {
      const at = text.indexOf(OSC);

      if (at === -1) {
        // A request may be starting at the very end.
        const keep = partialStart(text, OSC);
        out += text.slice(0, text.length - keep);
        this.held = text.slice(text.length - keep);

        return out;
      }

      out += text.slice(0, at);
      const rest = text.slice(at);
      const end = rest.indexOf(BEL);

      if (end === -1) {
        // Not finished yet; a request is short, so anything longer isn't one.
        if (rest.length < wanted.length) {
          this.held = rest;

          return out;
        }

        out += rest;

        return out;
      }

      const request = rest.slice(0, end + 1);
      if (request === wanted) this.onRequest();
      else out += request;
      text = rest.slice(end + 1);
    }
  }
}

/** How many characters at the end of `text` begin `prefix`. */
function partialStart(text: string, prefix: string): number {
  for (let n = Math.min(prefix.length - 1, text.length); n > 0; n--)
    if (text.endsWith(prefix.slice(0, n))) return n;

  return 0;
}
