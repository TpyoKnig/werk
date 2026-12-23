import assert from 'node:assert/strict';
import {test} from 'node:test';

import {untrustedWebUrl} from '../src/renderer/src/components/untrusted-links.ts';

test("only an absolute web address in someone else's text opens or loads", () => {
  assert.equal(
    untrustedWebUrl('https://github.com/o/r/pull/1'),
    'https://github.com/o/r/pull/1',
  );

  assert.equal(
    untrustedWebUrl(' http://example.com/a.png '),
    'http://example.com/a.png',
  );

  for (const href of [
    // A thread of this app, opened on a click.
    'loop://thread/abc',
    // Files on this computer or in the checkout.
    'file:///etc/passwd',
    '/Users/me/.ssh/id_rsa',
    './src/secret.ts',
    'src/app.ts',
    '../README.md',
    '#section',
    // Script and other schemes.
    'javascript:alert(1)',
    'data:image/png;base64,AAAA',
    'mailto:a@b.c',
    'vscode://file/x',
    '',
    undefined,
    null,
  ])
    assert.equal(untrustedWebUrl(href), null, String(href));
});
