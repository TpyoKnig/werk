import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, test} from 'node:test';

import {localBoxes} from '@n8n-werk/sandbox';

import {
  CredentialRequests,
  gitCredentialEnv,
  newNonce,
} from '../src/terminals/git-credential';
import {HostTerminals, type ShellTarget} from '../src/terminals/host-terminals';

const root = mkdtempSync(join(tmpdir(), 'loop-terminals-'));
after(() => rmSync(root, {recursive: true, force: true}));

const place = {workspaceId: 'p1', worktreeId: null};
const request = (nonce: string) => `\x1b]7799;loop-git-credential=${nonce}\x07`;

test("a shell's credential requests are taken out of its output, even split across chunks", () => {
  const nonce = newNonce();
  let asked = 0;
  const r = new CredentialRequests(nonce, () => asked++);
  const whole = `before${request(nonce)}after`;
  const cut = whole.indexOf('7799') + 3;

  assert.equal(
    r.filter(whole.slice(0, cut)) + r.filter(whole.slice(cut)),
    'beforeafter',
  );

  assert.equal(asked, 1);
});

test('a request with another nonce is shown, not answered', () => {
  let asked = 0;
  const r = new CredentialRequests(newNonce(), () => asked++);
  const other = `x${request('someone-else')}y`;

  assert.equal(r.filter(other), other);
  assert.equal(asked, 0);
});

/** Opens a tab on a local stand-in machine and collects what its shell prints, as a client would. */
async function openShell(
  gitToken: string | undefined,
  origins = ['https://github.com'],
  tokenHost = () => 'github.com',
) {
  const boxes = localBoxes(root);
  const box = await boxes.create({labels: {}});
  const openPty = boxes.openPty;
  assert.ok(openPty, 'local boxes open terminals');
  let out = '';
  const exits: number[] = [];
  const tabs: unknown[] = [];
  const terminals = new HostTerminals({
    onData: (_id, data) => (out += data),
    onExit: (_id, code) => exits.push(code),
    onTabs: t => tabs.push(t),
  });

  const target: ShellTarget = {
    folder: {name: 'repo', path: root},
    open: spec => openPty(box, spec),
    gitToken: host => (host === tokenHost() ? gitToken : undefined),
    gitTokenHost: tokenHost,
    gitOrigins: async () => origins,
  };

  const tab = terminals.openTerminal(place, target, 'thread-1');
  if (tab.kind !== 'terminal') throw new Error('not a terminal');
  terminals.resize(tab.terminalId, 100, 30);

  const until = async (seen: () => boolean, what: string) => {
    // A busy machine can take over 10 seconds to start a shell and git.
    const deadline = Date.now() + 60_000;
    while (!seen() && Date.now() < deadline)
      await new Promise(r => setTimeout(r, 50));
    assert.ok(seen(), `${what}; got: ${JSON.stringify(out)}`);
  };

  /** Input typed before the shell is there is dropped: its first output says it is. */
  const started = () =>
    until(() => /\$|%|#/.test(out), 'the shell printed its prompt');

  return {
    started,
    terminals,
    tab,
    id: tab.terminalId,
    tabs,
    exits,
    until,
    output: () => out,
  };
}

/** What `git credential fill` gets for a host, asked exactly as `git push` asks. */
const fill = (host: string) =>
  `printf "protocol=https\\nhost=${host}\\n\\n" | GIT_TERMINAL_PROMPT=0 git credential fill | sed s/password=/PW:/; echo DONE-$((40+2))\n`;

test("the token is offered only to its own host, among the workspace's repositories", async () => {
  const token = 'other_host_token_456';
  let tokenHost = 'git.example.test';
  const s = await openShell(
    token,
    ['https://git.example.test', 'https://github.com'],
    () => tokenHost,
  );

  try {
    await s.started();
    s.terminals.write(s.id, fill('git.example.test'));
    await s.until(() => s.output().includes('DONE-42'), 'the command finished');
    assert.match(s.output(), new RegExp(`PW:${token}`));

    const getsNothing = async (other: string) => {
      const from = s.output().length;
      s.terminals.write(s.id, fill(other));
      await s.until(
        () => s.output().slice(from).includes('DONE-42'),
        `${other} was asked`,
      );
      assert.doesNotMatch(s.output().slice(from), new RegExp(token));
    };

    // Not GitHub, where the workspace also has a repository, nor a name that only starts like the token's host.
    await getsNothing('github.com');
    await getsNothing('git.example.test.evil.test');

    // The token is moved to another host while the shell runs: the hosts it was set up for get nothing.
    tokenHost = 'github.com';
    await getsNothing('git.example.test');
  } finally {
    s.terminals.shutdown();
  }
});

test('a workspace with no repository to clone gets no credential helper', () => {
  assert.deepEqual(gitCredentialEnv(newNonce(), []), {});
});

test('git in a host terminal gets the GitHub token from the host, which the shell never shows or keeps', async () => {
  const token = 'ghp_test_token_123';
  const s = await openShell(token);

  try {
    await s.started();
    // `git credential fill` asks the helpers exactly as `git push` does, and prints what they answered.
    s.terminals.write(
      s.id,
      'printf "protocol=https\\nhost=github.com\\n\\n" | git credential fill | sed s/password=/PW:/; echo DONE-$((40+2))\n',
    );

    await s.until(() => s.output().includes('DONE-42'), 'the command finished');

    assert.match(s.output(), new RegExp(`PW:${token}`));
    assert.match(s.output(), /username=x-access-token/);
    // The request itself never reaches the screen, and the token is printed only where git printed it.
    // The prompt can contain 7799 in its hostname (e.g. Mac-1797799355063).
    assert.doesNotMatch(s.output(), /7799;loop-git-credential=/);
    assert.equal(s.output().split(token).length - 1, 1);

    // Nothing in the shell's environment holds it.
    s.terminals.write(
      s.id,
      'echo "GHP_COUNT=$(env | grep -c ghp_) ENV-$((1+1))"\n',
    );

    await s.until(() => s.output().includes('ENV-2'), 'env listed');
    assert.match(s.output(), /GHP_COUNT=0 ENV-2/);

    s.terminals.write(s.id, 'exit 5\n');
    await s.until(() => s.exits.length > 0, 'the shell ended');
    assert.deepEqual(s.exits, [5]);
    const last = s.tabs.at(-1) as {
      tabs: {exited: boolean}[];
      placement: string;
    };

    assert.equal(last.placement, 'cloud');
    assert.equal(last.tabs[0]?.exited, true);
  } finally {
    s.terminals.shutdown();
  }
});

test('a window resized while the shell is still connecting gets its new size', async () => {
  const s = await openShell(undefined);

  try {
    // The first size (100×30) started the shell; this one arrives before it has connected.
    s.terminals.resize(s.id, 140, 45);

    for (let i = 0; i < 60 && !/SIZE=45 140/.test(s.output()); i++) {
      s.terminals.write(s.id, 'echo SIZE=$(stty size)\n');
      await new Promise(r => setTimeout(r, 250));
    }

    assert.match(s.output(), /SIZE=45 140/);
  } finally {
    s.terminals.shutdown();
  }
});

test('without a token, git is told nothing and the terminal says where to add one', async () => {
  const s = await openShell(undefined);

  try {
    await s.started();
    s.terminals.write(
      s.id,
      'printf "protocol=https\\nhost=github.com\\n\\n" | GIT_TERMINAL_PROMPT=0 git credential fill; echo DONE-$((40+2))\n',
    );

    await s.until(() => s.output().includes('DONE-42'), 'the command finished');

    assert.match(
      s.output(),
      /No git token for github\.com: add one in Settings/,
    );
    assert.doesNotMatch(s.output(), /password=/);

    // A snapshot lines up with what was pushed: the same text, ending at the same place.
    const snap = s.terminals.snapshot(s.id);
    assert.equal(snap?.data, s.output());
    assert.equal(snap?.end, s.output().length);
    s.terminals.closeTab(place, s.tab.id);
    assert.deepEqual(s.terminals.list(place), []);
    assert.equal(s.terminals.snapshot(s.id), null);
  } finally {
    s.terminals.shutdown();
  }
});
