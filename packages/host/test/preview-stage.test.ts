import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {previewHandler, PreviewStage, stagedDir} from '../src/index.ts';

function setup() {
  const data = mkdtempSync(join(tmpdir(), 'loop-stage-'));
  const stage = new PreviewStage(stagedDir(data));
  // Served by a handler that shares nothing with the stage but the folder, as Electron's main will once the host runs
  // in a process of its own.
  const serve = previewHandler(
    () => data,
    undefined,
    undefined,
    () => stagedDir(data),
  );

  return {
    data,
    stage,
    get: (url: string, headers?: Record<string, string>) =>
      serve(new Request(url, {headers})),
  };
}

test('a staged page is served from the folder, sandboxed like an attachment', async () => {
  const {stage, get} = setup();
  const url = stage.page('<p>hello</p>');
  const res = await get(url);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /<p>hello<\/p>/);
  assert.ok(res.headers.get('content-security-policy'));
});

test('a staged file and a project file are served with their type, with byte ranges', async () => {
  const {data, stage, get} = setup();
  const sent = stage.file('clip.mp4', new Uint8Array([1, 2, 3, 4]))!;
  const res = await get(sent);
  assert.equal(res.headers.get('content-type'), 'video/mp4');
  assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [1, 2, 3, 4]);

  const pdf = join(data, 'doc.pdf');
  writeFileSync(pdf, '%PDF-1.4 tiny');
  const local = stage.localFile(pdf)!;
  const part = await get(local, {range: 'bytes=0-3'});
  assert.equal(part.status, 206);
  assert.equal(await part.text(), '%PDF');
});

test('other kinds of file are not staged', () => {
  const {stage} = setup();
  assert.equal(stage.file('notes.txt', new Uint8Array([1])), null);
  assert.equal(stage.localFile('/x/notes.txt'), null);
});

test('only the last 30 are kept, and a new host starts with none', async () => {
  const {data, stage, get} = setup();
  const first = stage.page('first');
  for (let i = 0; i < 30; i++) stage.page(`page ${i}`);
  assert.equal(
    readdirSync(stagedDir(data)).filter(n => n.endsWith('.json')).length,
    30,
  );

  assert.equal((await get(first)).status, 404);

  const last = stage.page('last');
  new PreviewStage(stagedDir(data));
  assert.equal(existsSync(stagedDir(data)), false);
  assert.equal((await get(last)).status, 404);
});

test('the oldest are dropped first, even when every file has the same time', async () => {
  const {data, stage, get} = setup();
  const dir = stagedDir(data);
  const at = new Date('2026-01-01T00:00:00Z');
  const urls: string[] = [];

  for (let i = 0; i < 35; i++) {
    urls.push(stage.page(`page ${i}`));
    for (const name of readdirSync(dir)) utimesSync(join(dir, name), at, at);
  }

  const statuses = await Promise.all(
    urls.map(async url => (await get(url)).status),
  );

  assert.deepEqual(statuses, [
    ...Array<number>(5).fill(404),
    ...Array<number>(30).fill(200),
  ]);

  // Each page is a body and its description; both go.
  assert.equal(readdirSync(dir).length, 60);
});

test('a file that could not be dropped is dropped the next time', async () => {
  const {data, stage, get} = setup();
  const urls: string[] = [];
  for (let i = 0; i < 30; i++) urls.push(stage.page(`page ${i}`));

  // A folder in the place of the oldest page's description can't be removed as a file.
  const meta = join(stagedDir(data), `${urls[0]!.split('/').at(-1)}.json`);
  rmSync(meta);
  mkdirSync(meta);
  assert.throws(() => stage.page('page 30'));

  rmdirSync(meta);
  writeFileSync(meta, JSON.stringify({html: true}));
  assert.equal((await get(urls[0]!)).status, 200);

  stage.page('page 31');
  assert.equal((await get(urls[0]!)).status, 404);
  assert.equal((await get(urls[1]!)).status, 404);
  assert.equal((await get(urls[2]!)).status, 200);
});

test('a key that is not a staged name is refused', async () => {
  const {get} = setup();
  const res = await get(
    'rokura-preview://pending.attachments/..%2F..%2Fsettings',
  );

  assert.equal(res.status, 404);
});

test('video assets inside a saved show_page preview folder support byte-range seeking', async () => {
  const {data, get} = setup();
  const threadId = '11111111-1111-4111-8111-111111111111';
  const key = '0123456789abcdef';
  const dir = join(data, 'previews', key);
  mkdirSync(dir, {recursive: true});
  writeFileSync(
    join(dir, 'before.mp4'),
    new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]),
  );

  const full = await get(`rokura-preview://${threadId}.${key}/before.mp4`);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-type'), 'video/mp4');
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.equal(full.headers.get('access-control-allow-origin'), '*');

  const part = await get(`rokura-preview://${threadId}.${key}/before.mp4`, {
    range: 'bytes=2-5',
  });

  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), 'bytes 2-5/8');
  assert.deepEqual([...new Uint8Array(await part.arrayBuffer())], [2, 3, 4, 5]);
});
