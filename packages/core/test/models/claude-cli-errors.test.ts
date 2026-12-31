import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {
  ClaudeCliError,
  claudeInstallHint,
  claudeInvocation,
  claudeSignIn,
  inspectClaudeCliSession,
  resolveClaudeCli,
} from '../../src/index.ts';

/** A fake `claude` whose answers are given per run. */
function fakeClaude(body: string): {path: string; done(): void} {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-errors-'));
  const path = join(dir, 'claude.mjs');
  writeFileSync(
    path,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
const version = process.env.FAKE_VERSION ?? '9.9.9';
if (args.includes('--version')) { console.log(version + ' (Claude Code)'); process.exit(0); }
${body}
`,
    'utf8',
  );

  chmodSync(path, 0o755);

  return {path, done: () => rmSync(dir, {recursive: true, force: true})};
}

async function failure(body: string, env: Record<string, string> = {}) {
  const fake = fakeClaude(body);
  const saved = {...process.env};
  Object.assign(process.env, env);

  try {
    await claudeSignIn({
      signal: new AbortController().signal,
      command: fake.path,
    });

    assert.fail('expected sign-in to fail');
  } catch (err) {
    assert.ok(err instanceof ClaudeCliError, String(err));

    return err;
  } finally {
    process.env = saved;
    fake.done();
  }
}

test('a failed browser login says so plainly and keeps Claude Code output as detail', async () => {
  const err = await failure(`
if (args[0] === 'auth' && args[1] === 'status') { console.log(JSON.stringify({loggedIn: false})); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'login') { console.log('Opening browser to sign in…'); console.error('OAuth error: access_denied'); process.exit(1); }
`);

  assert.equal(err.problem, 'login-failed');
  assert.equal(err.code, 'claude-cli.login-failed');
  assert.doesNotMatch(err.message, /OAuth error|Opening browser|exit 1/);
  assert.match(err.detail ?? '', /exited with code 1/);
  assert.match(err.detail ?? '', /access_denied/);
});

/** A sign-in on a host with no screen of its own, which keeps it in `configDir`: `answer` gets each page Claude Code prints. */
const remoteSignIn = (
  command: string,
  configDir: string,
  answer: (url: string, submit: (code: string) => void) => void,
) =>
  claudeSignIn({
    signal: new AbortController().signal,
    command,
    login: false,
    remote: {configDir, onPrompt: answer},
  });

test('a sign-in from another machine gets the page to open, and hands Claude Code the pasted code', async () => {
  const fake = fakeClaude(`
import {existsSync, mkdirSync, writeFileSync} from 'node:fs';
const dir = process.env.CLAUDE_CONFIG_DIR;
if (args[1] === 'status') {
  console.log(JSON.stringify(dir && existsSync(dir + '/login') ? {loggedIn: true, authMethod: 'claude.ai', email: 'me@example.com'} : {loggedIn: false}));
  process.exit(0);
}
if (args[0] === '-p') { console.log(JSON.stringify({type: 'result', is_error: false})); process.exit(0); }
process.stdout.write('If the browser didn\\'t open, visit:\\nhttps://claude.example/auth');
setTimeout(() => process.stdout.write('orize?state=1\\nPaste code here if prompted > '), 50);
process.stdin.once('data', code => {
  if (String(code) === 'offline\\n') console.log("Couldn't log in: connect ECONNREFUSED 127.0.0.1:443");
  if (String(code) === 'dropped\\n') console.log("Couldn't log in: socket hang up");
  if (String(code) === 'busy\\n') console.log("Couldn't log in: Request failed with status code 503");
  if (String(code) !== 'good#1\\n') process.exit(1);
  mkdirSync(dir, {recursive: true});
  writeFileSync(dir + '/login', '');
  process.exit(0);
});
`);

  const configDir = join(fake.path, '..', 'config');
  const pages: string[] = [];

  const signIn = (code: string | undefined) =>
    remoteSignIn(fake.path, configDir, (url, submit) => {
      pages.push(url);
      if (code) submit(code);
    });

  try {
    await assert.rejects(signIn('bad'), /didn’t accept that code/);
    for (const code of ['offline', 'dropped', 'busy'])
      await assert.rejects(signIn(code), /couldn’t reach Anthropic/);
    const auth = await signIn(' good#1\n');
    assert.equal(auth.email, 'me@example.com');
    assert.equal(auth.configDir, configDir);
    assert.deepEqual(
      pages,
      Array(5).fill('https://claude.example/authorize?state=1'),
    );

    // Asked again, as after a restart that lost the answer: the sign-in it kept is taken, with no new page.
    assert.equal((await signIn(undefined)).configDir, configDir);
    assert.equal(pages.length, 5);
  } finally {
    fake.done();
  }
});

test('a sign-in the host keeps itself never tells its user to run claude in a terminal', async () => {
  const fake = fakeClaude(`
if (args[1] === 'status') {
  console.log(process.env.FAKE_STATUS);
  process.exit(0);
}
if (args[1] === 'login') { console.log('visit: https://claude.example/authorize '); process.stdin.once('data', () => process.exit(0)); }
else {
  console.log(JSON.stringify({type: 'result', is_error: true, api_error_status: 401}));
  process.exit(1);
}
`);

  const saved = {...process.env};
  const configDir = join(fake.path, '..', 'config');

  const message = async (status: object, remote: boolean) => {
    process.env.FAKE_STATUS = JSON.stringify(status);

    const error = await (
      remote
        ? remoteSignIn(fake.path, configDir, (_url, submit) => submit('code'))
        : claudeSignIn({
            signal: new AbortController().signal,
            command: fake.path,
          })
    ).catch((err: unknown) => err);

    assert.ok(error instanceof ClaudeCliError, String(error));

    return error.message;
  };

  const signedOut = {loggedIn: false};
  const metered = {loggedIn: true, authMethod: 'api_key'};
  // Signed in to a plan but refused: tried before the login and again after it.
  const refused = {loggedIn: true, authMethod: 'claude.ai'};

  try {
    for (const status of [signedOut, metered, refused]) {
      assert.match(await message(status, false), /`claude auth login`/);
      const kept = await message(status, true);
      assert.doesNotMatch(kept, /claude auth/);
      assert.match(kept, /Settings → Models|Sign in again/);
    }
  } finally {
    process.env = saved;
    fake.done();
  }
});

test('Claude Code going away before a code was pasted is not blamed on the code', async () => {
  const fake = fakeClaude(`
if (args[1] === 'status') { console.log(JSON.stringify({loggedIn: false})); process.exit(0); }
console.log('visit: https://claude.example/authorize ');
setTimeout(() => process.exit(1), 100);
`);

  try {
    await assert.rejects(
      remoteSignIn(fake.path, join(fake.path, '..', 'config'), () => {}),
      /stopped before you finished signing in/,
    );
  } finally {
    fake.done();
  }
});

test('a login that exits cleanly without a readable status is "incomplete", not a contradiction', async () => {
  const err = await failure(`
if (args[0] === 'auth' && args[1] === 'status') { console.log('not json'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'login') { console.log('Login successful.'); process.exit(0); }
`);

  assert.equal(err.problem, 'login-incomplete');
  assert.doesNotMatch(err.message, /Login successful/);
  assert.match(err.detail ?? '', /Login successful/);
});

test('an API-key sign-in and an old version get their own problem codes', async () => {
  const apiKey = await failure(`
if (args[0] === 'auth' && args[1] === 'status') { console.log(JSON.stringify({loggedIn: true, authMethod: 'api_key'})); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'login') { process.exit(0); }
`);

  assert.equal(apiKey.problem, 'api-key');
  assert.match(apiKey.detail ?? '', /api_key/);

  const old = await failure('process.exit(0);', {FAKE_VERSION: '2.0.1'});
  assert.equal(old.problem, 'outdated');
  assert.match(old.message, /2\.0\.1 is too old/);
});

test('a login that closes without signing in is "signed-out"', async () => {
  const err = await failure(`
if (args[0] === 'auth' && args[1] === 'status') { console.log(JSON.stringify({loggedIn: false})); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'login') { process.exit(0); }
`);

  assert.equal(err.problem, 'signed-out');
});

test('inspectClaudeCliSession reports a logged-in Claude plan and returns null for signed-out or API-key sessions', async () => {
  const planCli = fakeClaude(`
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({loggedIn: true, authMethod: 'claude.ai', email: 'dev@example.com', subscriptionType: 'max'}));
  process.exit(0);
}
process.exit(2);
`);

  const signedOutCli = fakeClaude(`
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({loggedIn: false}));
  process.exit(0);
}
process.exit(2);
`);

  const apiKeyCli = fakeClaude(`
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({loggedIn: true, authMethod: 'api_key', email: 'dev@example.com'}));
  process.exit(0);
}
process.exit(2);
`);

  try {
    assert.deepEqual(await inspectClaudeCliSession({command: planCli.path}), {
      email: 'dev@example.com',
      plan: 'max',
    });

    assert.equal(
      await inspectClaudeCliSession({command: signedOutCli.path}),
      null,
    );

    assert.equal(
      await inspectClaudeCliSession({command: apiKeyCli.path}),
      null,
    );
  } finally {
    planCli.done();
    signedOutCli.done();
    apiKeyCli.done();
  }
});

test('claudeSignIn accepts a healthy existing session without running auth login', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-healthy-'));
  const logFile = join(dir, 'calls.log');
  const fake = fakeClaude(`
import {appendFileSync} from 'node:fs';
appendFileSync(${JSON.stringify(logFile)}, args.join(' ') + '\\n');
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({loggedIn: true, authMethod: 'claude.ai', email: 'ok@example.com', subscriptionType: 'max'}));
  process.exit(0);
}
if (args[0] === '-p') {
  console.log(JSON.stringify({type: 'result', subtype: 'success', is_error: false, result: 'OK'}));
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'login') {
  process.exit(99);
}
`);

  try {
    const auth = await claudeSignIn({
      signal: new AbortController().signal,
      command: fake.path,
    });

    assert.equal(auth.email, 'ok@example.com');
    assert.equal(auth.plan, 'max');
  } finally {
    fake.done();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('claudeSignIn falls through to auth login when an existing OAuth session is expired', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-expired-'));
  const stateFile = join(dir, 'logged-in');
  const fake = fakeClaude(`
import {existsSync, writeFileSync} from 'node:fs';
const refreshed = existsSync(${JSON.stringify(stateFile)});
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({
    loggedIn: true,
    authMethod: 'claude.ai',
    email: refreshed ? 'fresh@example.com' : 'stale@example.com',
    subscriptionType: 'pro',
  }));
  process.exit(0);
}
if (args[0] === '-p') {
  if (!refreshed) {
    console.log(JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: true,
      api_error_status: 401,
      api_error_type: 'authentication_error',
      result: 'Failed to authenticate: OAuth session expired and could not be refreshed',
    }));
    process.exit(1);
  }
  console.log(JSON.stringify({type: 'result', subtype: 'success', is_error: false, result: 'OK'}));
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'login') {
  writeFileSync(${JSON.stringify(stateFile)}, '1', 'utf8');
  process.exit(0);
}
`);

  try {
    const auth = await claudeSignIn({
      signal: new AbortController().signal,
      command: fake.path,
    });

    assert.equal(auth.email, 'fresh@example.com');
    assert.equal(auth.plan, 'pro');
  } finally {
    fake.done();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('claudeSignIn rejects with login-failed if the OAuth token is still invalid after auth login', async () => {
  const err = await failure(`
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({loggedIn: true, authMethod: 'claude.ai', email: 'bad@example.com', subscriptionType: 'pro'}));
  process.exit(0);
}
if (args[0] === '-p') {
  console.log(JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: true,
    api_error_status: 401,
    api_error_type: 'authentication_error',
    result: 'Failed to authenticate. API Error: 401 OAuth access token is invalid.',
  }));
  process.exit(1);
}
if (args[0] === 'auth' && args[1] === 'login') {
  process.exit(0);
}
`);

  assert.equal(err.problem, 'login-failed');
  assert.match(err.detail ?? '', /OAuth access token is invalid/);
});

test('claudeSignIn accepts an existing session when verification hits a transient 429 or 529', async () => {
  const fake = fakeClaude(`
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({loggedIn: true, authMethod: 'claude.ai', email: 'busy@example.com', subscriptionType: 'max'}));
  process.exit(0);
}
if (args[0] === '-p') {
  console.log(JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: true,
    api_error_status: 429,
    result: 'Rate limit exceeded',
  }));
  process.exit(1);
}
if (args[0] === 'auth' && args[1] === 'login') {
  process.exit(99);
}
`);

  try {
    const auth = await claudeSignIn({
      signal: new AbortController().signal,
      command: fake.path,
    });

    assert.equal(auth.email, 'busy@example.com');
  } finally {
    fake.done();
  }
});

test('claudeSignIn cancels cleanly if aborted during existing session verification', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-verify-abort-'));
  const marker = join(dir, 'verifying');
  const fake = fakeClaude(`
import {writeFileSync} from 'node:fs';
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({loggedIn: true, authMethod: 'claude.ai', email: 'slow@example.com', subscriptionType: 'pro'}));
  process.exit(0);
}
if (args[0] === '-p') {
  writeFileSync(${JSON.stringify(marker)}, '1', 'utf8');
  setInterval(() => {}, 1000);
}
if (args[0] === 'auth' && args[1] === 'login') {
  process.exit(99);
}
`);

  try {
    const controller = new AbortController();
    const pending = claudeSignIn({
      signal: controller.signal,
      command: fake.path,
    });

    const deadline = Date.now() + 5_000;

    while (Date.now() < deadline) {
      try {
        await import('node:fs/promises').then(fs => fs.access(marker));
        break;
      } catch {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }

    controller.abort();
    await assert.rejects(() => pending, /canceled/i);
  } finally {
    fake.done();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('claudeSignIn handles multi-line stdout and 404 model_not_found during verification', async () => {
  const multilineCli = fakeClaude(`
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({loggedIn: true, authMethod: 'claude.ai', email: 'multi@example.com', subscriptionType: 'pro'}));
  process.exit(0);
}
if (args[0] === '-p') {
  console.log('Warning: non-json preamble');
  console.log(JSON.stringify({type: 'result', subtype: 'success', is_error: false, result: 'OK'}));
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'login') {
  process.exit(99);
}
`);

  const modelNotFoundCli = fakeClaude(`
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({loggedIn: true, authMethod: 'claude.ai', email: 'alias@example.com', subscriptionType: 'max'}));
  process.exit(0);
}
if (args[0] === '-p') {
  console.log(JSON.stringify({type: 'result', subtype: 'success', is_error: true, api_error_status: 404, result: 'model_not_found'}));
  process.exit(1);
}
if (args[0] === 'auth' && args[1] === 'login') {
  process.exit(99);
}
`);

  try {
    const a = await claudeSignIn({
      signal: new AbortController().signal,
      command: multilineCli.path,
    });

    assert.equal(a.email, 'multi@example.com');

    const b = await claudeSignIn({
      signal: new AbortController().signal,
      command: modelNotFoundCli.path,
    });

    assert.equal(b.email, 'alias@example.com');
  } finally {
    multilineCli.done();
    modelNotFoundCli.done();
  }
});

test('claudeSignIn with previous (reconnect) skips pre-check, runs auth login, and verifies the new session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-reconnect-'));
  const loggedInFile = join(dir, 'reconnected');
  const fake = fakeClaude(`
import {existsSync, writeFileSync} from 'node:fs';
const reconnected = existsSync(${JSON.stringify(loggedInFile)});
if (args[0] === 'auth' && args[1] === 'status') {
  if (!reconnected) process.exit(99);
  console.log(JSON.stringify({loggedIn: true, authMethod: 'claude.ai', email: 'new@example.com', subscriptionType: 'max'}));
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'login') {
  writeFileSync(${JSON.stringify(loggedInFile)}, '1', 'utf8');
  process.exit(0);
}
if (args[0] === '-p') {
  if (!reconnected) process.exit(99);
  console.log(JSON.stringify({type: 'result', subtype: 'success', is_error: false, result: 'OK'}));
  process.exit(0);
}
`);

  try {
    const auth = await claudeSignIn({
      signal: new AbortController().signal,
      command: fake.path,
      previous: {
        type: 'claude_cli',
        accountId: 'old-account',
        email: 'old@example.com',
      },
    });

    assert.equal(auth.email, 'new@example.com');
    assert.equal(auth.plan, 'max');
  } finally {
    fake.done();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('claudeSignIn reports a retryable error instead of forcing login when pre-check verification is inconclusive', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-inconclusive-'));
  const loginCalledFile = join(dir, 'login-called');
  const fake = fakeClaude(`
import {writeFileSync} from 'node:fs';
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({loggedIn: true, authMethod: 'claude.ai', email: 'valid@example.com', subscriptionType: 'pro'}));
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'login') {
  writeFileSync(${JSON.stringify(loginCalledFile)}, '1', 'utf8');
  process.exit(0);
}
if (args[0] === '-p') {
  console.error('ETIMEDOUT: connect timed out');
  process.exit(1);
}
`);

  try {
    await assert.rejects(
      () =>
        claudeSignIn({
          signal: new AbortController().signal,
          command: fake.path,
        }),
      error => {
        assert.ok(error instanceof ClaudeCliError);
        assert.equal(error.code, 'claude-cli.login-failed');
        assert.match(error.message, /could not verify/i);

        return true;
      },
    );

    assert.equal(existsSync(loginCalledFile), false);
  } finally {
    fake.done();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('claudeSignIn reports a retryable error when post-login verification is inconclusive', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-post-inconclusive-'));
  const loggedInFile = join(dir, 'logged-in');
  const fake = fakeClaude(`
import {existsSync, writeFileSync} from 'node:fs';
const loggedIn = existsSync(${JSON.stringify(loggedInFile)});
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify(loggedIn ? {loggedIn: true, authMethod: 'claude.ai', email: 'fresh@example.com', subscriptionType: 'pro'} : {loggedIn: false}));
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'login') {
  writeFileSync(${JSON.stringify(loggedInFile)}, '1', 'utf8');
  process.exit(0);
}
if (args[0] === '-p') {
  console.error('ECONNRESET');
  process.exit(1);
}
`);

  try {
    await assert.rejects(
      () =>
        claudeSignIn({
          signal: new AbortController().signal,
          command: fake.path,
        }),
      error => {
        assert.ok(error instanceof ClaudeCliError);
        assert.equal(error.code, 'claude-cli.login-failed');
        assert.match(error.message, /could not verify/i);
        assert.doesNotMatch(error.message, /rejected/i);

        return true;
      },
    );
  } finally {
    fake.done();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('claudeSignIn closes child stdin during verification so CLIs waiting on EOF do not hang', async () => {
  const fake = fakeClaude(`
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({loggedIn: true, authMethod: 'claude.ai', email: 'eof@example.com', subscriptionType: 'pro'}));
  process.exit(0);
}
if (args[0] === '-p') {
  process.stdin.resume();
  process.stdin.on('end', () => {
    console.log(JSON.stringify({type: 'result', subtype: 'success', is_error: false, result: 'OK'}));
    process.exit(0);
  });
}
`);

  try {
    const auth = await claudeSignIn({
      signal: new AbortController().signal,
      command: fake.path,
    });

    assert.equal(auth.email, 'eof@example.com');
  } finally {
    fake.done();
  }
});

test('claudeInstallHint returns OS-appropriate installer command', () => {
  assert.ok(
    claudeInstallHint('win32').includes(
      'irm https://claude.ai/install.ps1 | iex',
    ),
  );

  assert.ok(
    claudeInstallHint('darwin').includes(
      'curl -fsSL https://claude.ai/install.sh | bash',
    ),
  );

  assert.ok(
    claudeInstallHint('linux').includes(
      'curl -fsSL https://claude.ai/install.sh | bash',
    ),
  );
});

test('resolveClaudeCli discovers pnpm/bin, WinGet, and Scoop shims on Windows and pnpm/bin on POSIX', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-discover-'));

  try {
    // 1. Windows pnpm/bin/claude.cmd
    const winHome = join(dir, 'win-pnpm');
    const winPnpmBin = join(winHome, 'AppData', 'Local', 'pnpm', 'bin');
    mkdirSync(winPnpmBin, {recursive: true});
    const winPnpmShim = join(winPnpmBin, 'claude.cmd');
    writeFileSync(winPnpmShim, '@echo off\r\n', 'utf8');

    assert.equal(
      resolveClaudeCli(
        {
          PATH: '',
          USERPROFILE: winHome,
          APPDATA: join(winHome, 'AppData', 'Roaming'),
          LOCALAPPDATA: join(winHome, 'AppData', 'Local'),
        },
        'win32',
      ),
      winPnpmShim,
    );

    // 2. Windows WinGet Links
    const wingetHome = join(dir, 'win-winget');
    const wingetLinks = join(
      wingetHome,
      'AppData',
      'Local',
      'Microsoft',
      'WinGet',
      'Links',
    );

    mkdirSync(wingetLinks, {recursive: true});
    const wingetExe = join(wingetLinks, 'claude.exe');
    writeFileSync(wingetExe, '', 'utf8');

    assert.equal(
      resolveClaudeCli(
        {
          PATH: '',
          USERPROFILE: wingetHome,
          LOCALAPPDATA: join(wingetHome, 'AppData', 'Local'),
        },
        'win32',
      ),
      wingetExe,
    );

    // 3. Windows Scoop shims
    const scoopHome = join(dir, 'win-scoop');
    const scoopShims = join(scoopHome, 'scoop', 'shims');
    mkdirSync(scoopShims, {recursive: true});
    const scoopExe = join(scoopShims, 'claude.exe');
    writeFileSync(scoopExe, '', 'utf8');

    assert.equal(
      resolveClaudeCli({PATH: '', USERPROFILE: scoopHome}, 'win32'),
      scoopExe,
    );

    // 4. POSIX pnpm/bin/claude
    const posixHome = join(dir, 'posix-pnpm');
    const posixPnpmBin = join(posixHome, '.local', 'share', 'pnpm', 'bin');
    mkdirSync(posixPnpmBin, {recursive: true});
    const posixBin = join(posixPnpmBin, 'claude');
    writeFileSync(posixBin, '#!/bin/sh\necho 2.1.358\n', 'utf8');
    chmodSync(posixBin, 0o755);

    assert.equal(
      resolveClaudeCli({PATH: '', HOME: posixHome}, 'linux'),
      posixBin,
    );
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('claudeInvocation quotes Windows .cmd fallback paths with spaces and complex arguments verbatim', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop claude space '));

  try {
    // 1. pnpm/npm %~dp0 shim unwraps directly without cmd.exe
    const pnpmShim = join(dir, 'pnpm-claude.cmd');
    writeFileSync(
      pnpmShim,
      '@SETLOCAL\r\n@"%~dp0\\..\\global\\claude.exe"  %*\r\n',
      'utf8',
    );

    const unwrapped = claudeInvocation(pnpmShim, 'win32', ['--version']);
    assert.equal(unwrapped.verbatim, undefined);
    assert.match(unwrapped.file, /global[\\/]claude\.exe$/);
    assert.deepEqual(unwrapped.args, ['--version']);

    // 2. Fallback .cmd shim (no %~dp0) in a path with spaces uses cmd.exe /d /s /c with outer quotes + verbatim
    const fallbackShim = join(dir, 'claude.cmd');
    writeFileSync(fallbackShim, '@echo off\r\n"C:\\claude.exe" %*\r\n', 'utf8');

    const inv = claudeInvocation(fallbackShim, 'win32', [
      '-p',
      '--tools',
      '',
      '--mcp-config',
      '{"mcpServers":{}}',
      'Reply with OK.',
    ]);

    assert.equal(inv.verbatim, true);
    assert.equal(inv.args[0], '/d');
    assert.equal(inv.args[1], '/s');
    assert.equal(inv.args[2], '/c');
    assert.equal(
      inv.args[3],
      `""${fallbackShim}" -p --tools "" --mcp-config "{\\"mcpServers\\":{}}" "Reply with OK.""`,
    );
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
