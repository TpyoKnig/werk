import assert from 'node:assert/strict';
import test from 'node:test';

import * as fc from 'fast-check';

import {ToolTextGuard} from '../../src/control/loop/tool-text.ts';

function checkStream(chunks: string[], expected: string, leaked: boolean) {
  const guard = new ToolTextGuard();
  const visible =
    chunks.map(chunk => guard.push(chunk)).join('') + guard.finish();

  assert.equal(visible, expected);
  assert.equal(guard.leaked, leaked);
}

// Every two-chunk partition (including inside surrogate pairs), plus a stream
// of individual UTF-16 units, must make the same decision as a single delta.
function checkChunks(text: string, expected = text) {
  const check = (chunks: string[]) =>
    checkStream(chunks, expected, expected !== text);

  for (let i = 0; i <= text.length; i++)
    check([text.slice(0, i), text.slice(i)]);
  check(text.split(''));
}

test('chunking cannot expose a leaked header, stray token or trailing payload', () => {
  const prefix = 'Here is the comparison:\n\n';

  for (const leak of [
    '까ണ്ട to=functions.show_view commentary  เว็บพนันjson spec?',
    'Qqqfunction to=functions.show_view:commentary éasáin   simplejson {}',
    'to=functions.run_script commentary',
    'to=functions.echo commentary ' + 'x'.repeat(200) + 'commentary',
    '   ' +
      '𐐀'.repeat(32) +
      '    to=functions.' +
      'x'.repeat(64) +
      '    commentary',
    '  to=functions.some-tool:commentary {}',
    '𐐀 to=functions.echo commentary {}',
    'to=functions.echo commentary\r\n{}',
  ]) {
    checkChunks(prefix + leak, prefix);
    checkChunks(leak, '');
  }
});

test('chunking catches a bare header, or another channel word, before a payload', () => {
  const prefix = 'Here is the comparison:\n\n';

  for (const leak of [
    'to=functions.show_view {"view":"table"}',
    'to=functions.show_view{}',
    '  to=functions.show_view \t {}',
    'to=functions.show_view json {}',
    'to=functions.show_view:json{}',
    'to=functions.show_view\tanalysis\t{}',
    'Qqqfunction to=functions.show_view {}',
    '   ' +
      '𐐀'.repeat(32) +
      '    to=functions.' +
      'x'.repeat(64) +
      '    ' +
      '𐐀'.repeat(32) +
      '    {}',
  ]) {
    checkChunks(prefix + leak, prefix);
    checkChunks(leak, '');
  }
});

test('bare header near misses stay visible', () => {
  for (const ordinary of [
    'to=functions.show_view\n{}',
    'to=functions.show_view: {}',
    'to=functions.show_view json  text {}',
    'to=functions.show_view json-ld {}',
    'to=functions.show_view     {}',
    'to=functions.show_view (see {})',
    'The model printed to=functions.show_view {} here.',
    '    to=functions.show_view {}',
    '- to=functions.show_view {}',
    '`to=functions.show_view {}`',
    '```json\nto=functions.show_view {"view":"table"}\n```\nDone.',
  ])
    checkChunks(ordinary);
});

test('a fence after a list marker keeps its example visible until its closer', () => {
  for (const ordinary of [
    'Steps:\n\n- ```json\n  to=functions.show_view {"view":"table"}\n  ```\n- Done.',
    '1. ```json\n   to=functions.show_view {"view":"table"}\n   ```\n2. Done.',
    '* ~~~\nto=functions.echo commentary {}\n~~~\nDone.',
    '  + ```\n  to=functions.show_view {}\n    ```\nDone.',
    '10) ````\n    ```\n  to=functions.show_view {}\n    ````\nDone.',
  ])
    checkChunks(ordinary);

  const leak = 'to=functions.show_view {"view":"table"}';
  for (const example of [
    '- ```\n  {}\n  ```\n',
    '10. ```\n    {}\n    ```\n',
    '- ```\n  {}\n     ```\n',
  ])
    checkChunks(example + leak, example);

  // Four spaces past the item's content is fence content, not a closer.
  checkChunks('- ```\n  {}\n      ```\n' + leak);

  // A tab after the marker does not open a fence, so its closer can't stay open.
  const tabbed = '-\t```\n\t{}\n\t```\n';
  checkChunks(tabbed + leak, tabbed);
});

test('a backtick run with more backticks after it on the line is not a fence', () => {
  const leak = 'to=functions.show_view {"view":"table"}';
  for (const inline of [
    '```js`\n',
    '```code``` and more prose\n',
    '``` see `x` here\n',
    '- ```a``` b\n',
  ])
    checkChunks(inline + leak, inline);

  // A tilde fence may carry backticks after it.
  checkChunks('~~~js `x`\n' + leak + '\n~~~\nDone.');

  // The backtick can arrive after the opener line has already streamed.
  const guard = new ToolTextGuard();
  assert.equal(guard.push('```js and more'), '```js and more');
  assert.equal(guard.push(' `x`\n'), ' `x`\n');
  assert.equal(guard.push(leak), '');
  assert.equal(guard.leaked, true);
});

test('chunking leaves prose, near misses and code examples untouched', () => {
  const header = 'to=functions.echo commentary';
  const example = '~~~text\n' + header + '\n   ~~~\n';
  checkChunks(example + header, example);
  const spacedClose = '```text\n' + header + '\n```   \n';
  checkChunks(spacedClose + header + ' {}', spacedClose);
  for (const ordinary of [
    '안녕하세요 👋\nമലയാളം ไทย\nQqqfunction',
    'The model printed ' + header + ' here.',
    '`' + header + '`',
    '```text\n' + header + ' {}\n```\nDone.',
    '~~~\n' + header + '\n~~~',
    '````markdown\n```text\n' + header + ' {}\n```\n````\nDone.',
    '```markdown\n```text\n' + header + ' {}\n```\nDone.',
    '    ' + header + ' {}',
    '- ' + header + ' {}',
    '> ' + header + ' {}',
    '1. ' + header + ' {}',
    'to=functions.echo',
    header + '2',
    'word '.repeat(60) + header,
  ])
    checkChunks(ordinary);
});

test('streams ordinary prose and code without waiting for the whole line', () => {
  const guard = new ToolTextGuard();
  assert.equal(guard.push('Here is'), 'Here is');
  assert.equal(guard.push(' the answer.\n~~~\n'), ' the answer.\n~~~\n');
  assert.equal(guard.push('to=functions.echo'), 'to=functions.echo');
});

const prose = fc.string({unit: 'grapheme', maxLength: 80});
const gap = fc.stringMatching(/^[ \t]{1,4}$/);
const header = fc
  .record({
    indent: fc.integer({min: 0, max: 3}),
    stray: fc.option(
      fc.tuple(
        fc.string({
          unit: fc.constantFrom('a', '까', '𐐀', 'ण', '്', '_', '8'),
          minLength: 1,
          maxLength: 32,
        }),
        gap,
      ),
    ),
    tool: fc.stringMatching(/^[a-zA-Z0-9_.-]{1,64}$/),
    separator: fc.oneof(gap, fc.constant(':')),
  })
  .map(
    ({indent, stray, tool, separator}) =>
      ' '.repeat(indent) +
      (stray?.join('') ?? '') +
      'to=functions.' +
      tool +
      separator +
      'commentary',
  );

const bareHeader = fc
  .record({
    indent: fc.integer({min: 0, max: 3}),
    tool: fc.stringMatching(/^[a-zA-Z0-9_.-]{1,64}$/),
    channel: fc.option(
      fc.tuple(
        fc.oneof(gap, fc.constant(':')),
        fc.string({
          unit: fc.constantFrom('a', '까', '𐐀', 'ण', '്', '_', '8'),
          minLength: 1,
          maxLength: 32,
        }),
      ),
    ),
    space: fc.stringMatching(/^[ \t]{0,4}$/),
  })
  .map(
    ({indent, tool, channel, space}) =>
      ' '.repeat(indent) +
      'to=functions.' +
      tool +
      (channel?.join('') ?? '') +
      space +
      '{',
  );

// Cut anywhere, including inside a surrogate pair. Let fast-check shrink both
// the reply and the set of cuts if a chunking changes what gets through.
function chunked(replies: fc.Arbitrary<{text: string; expected: string}>) {
  return replies.chain(({text, expected}) =>
    fc
      .subarray(Array.from({length: text.length + 1}, (_, i) => i))
      .map(cuts => ({
        chunks: [...cuts, text.length].map((end, i) =>
          text.slice(cuts[i - 1] ?? 0, end),
        ),
        expected,
      })),
  );
}

test('arbitrary partitions discard the entire leaked line and everything after it', () => {
  const replies = fc
    .tuple(prose, fc.oneof(header, bareHeader), fc.string({unit: 'binary'}))
    .map(([intro, call, payload]) => {
      const expected = intro ? 'Intro: ' + intro + '\n\n' : '';

      return {text: expected + call + ' ' + payload, expected};
    });

  fc.assert(
    fc.property(chunked(replies), ({chunks, expected}) =>
      checkStream(chunks, expected, true),
    ),
    {numRuns: 1000},
  );
});

test('arbitrary partitions preserve Unicode prose, near misses and fenced examples', () => {
  const replies = fc
    .oneof(
      prose,
      header.map(call => call + '2'),
      header.map(call => '~~~text\n' + call + ' {}\n~~~'),
      bareHeader.map(call => '1. ```json\n' + call + '}\n   ```\n2. Done.'),
    )
    .map(text => ({text, expected: text}));

  fc.assert(
    fc.property(chunked(replies), ({chunks, expected}) =>
      checkStream(chunks, expected, false),
    ),
    {numRuns: 1000},
  );
});

test('seeding prior text restores open fence and mid-line state without re-emitting it', () => {
  const inFence = new ToolTextGuard('```ts\n');
  const continued =
    inFence.push('to=functions.echo commentary {"content":"example"}\n```\n') +
    inFence.finish();

  assert.equal(inFence.leaked, false);
  assert.equal(
    continued,
    'to=functions.echo commentary {"content":"example"}\n```\n',
  );

  // Incomplete opener line before a drop still keeps the fence open on the next line.
  const splitOpener = new ToolTextGuard('```ts');
  const afterOpener =
    splitOpener.push('\nto=functions.echo commentary {}\n```\n') +
    splitOpener.push('to=functions.echo commentary {"leaked":true}\n') +
    splitOpener.finish();

  assert.equal(splitOpener.leaked, true);
  assert.equal(afterOpener, '\nto=functions.echo commentary {}\n```\n');

  // A fence opened after a list marker stays open across a retry.
  const inListFence = new ToolTextGuard('Steps:\n\n- ```json\n');
  const listExample = '  to=functions.show_view {"view":"table"}\n  ```\n';
  assert.equal(
    inListFence.push(listExample) + inListFence.finish(),
    listExample,
  );

  assert.equal(inListFence.leaked, false);

  // A backtick after the seeded opener line means it never opened a fence.
  const inlineOpener = new ToolTextGuard('```js and more');
  assert.equal(
    inlineOpener.push(' `x`\nto=functions.show_view {"view":"table"}'),
    ' `x`\n',
  );

  assert.equal(inlineOpener.leaked, true);

  // An ambiguous seeded line prefix still catches a tool header completed on retry.
  const splitLeak = new ToolTextGuard('Qqqfunction ');
  assert.equal(splitLeak.push('to'), '');
  assert.equal(
    splitLeak.push('=functions.echo commentary {"content":"oops"}'),
    '',
  );

  assert.equal(splitLeak.leaked, true);

  // If the continuation turns out to be safe prose, emit only the new text.
  const splitSafe = new ToolTextGuard('Qqqfunction ');
  assert.equal(splitSafe.push('to'), '');
  assert.equal(splitSafe.finish(), 'to');
  assert.equal(splitSafe.leaked, false);
});

test('long trailing spaces after closing backticks inside a fence stream in linear time', () => {
  const guard = new ToolTextGuard();
  assert.equal(guard.push('```\n'), '```\n');
  assert.equal(guard.push('```'), '```');

  const start = Date.now();
  let emitted = 0;

  for (let i = 0; i < 20_000; i++) {
    emitted += guard.push(' ').length;
  }

  assert.equal(emitted, 20_000);
  assert.ok(Date.now() - start < 500);

  // The closing newline ends the fence, so a leaked header on the next line is caught.
  assert.equal(
    guard.push('\nto=functions.echo commentary {"bad":true}\n'),
    '\n',
  );

  assert.equal(guard.leaked, true);
});
