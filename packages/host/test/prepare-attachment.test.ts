import assert from 'node:assert/strict';
import {test} from 'node:test';

import sharp from 'sharp';

import {sharpImages} from '../src/node/index.ts';
import {prepareAttachment} from '../src/threads/attachments.ts';

const canvas = (width: number, height: number) =>
  sharp({create: {width, height, channels: 3, background: '#2878c8'}});

const prepare = (name: string, mediaType: string, data: Buffer) =>
  prepareAttachment({name, mediaType, data: new Uint8Array(data)}, sharpImages);

test('an oversized image of any format is fitted before it is stored', async () => {
  const large = () => canvas(2080, 3220);

  for (const [type, data] of [
    ['png', await large().png().toBuffer()],
    ['jpeg', await large().jpeg().toBuffer()],
    ['gif', await large().gif().toBuffer()],
    ['webp', await large().webp().toBuffer()],
  ] as const) {
    const out = await prepare(`shot.${type}`, `image/${type}`, data);
    const {width, height, format} = await sharp(out.bytes).metadata();
    assert.deepEqual([width, height], [1013, 1568], type);
    // A GIF or WebP becomes a PNG, and says so.
    assert.equal(format, type === 'jpeg' ? 'jpeg' : 'png');
    assert.equal(out.mediaType, `image/${format}`);
  }
});

test('a GIF or WebP within the edge is kept as it is, so it stays animated', async () => {
  for (const type of ['gif', 'webp'] as const) {
    const data = await canvas(400, 300)[type]().toBuffer();
    const out = await prepare(`a.${type}`, `image/${type}`, data);
    assert.deepEqual(out.bytes, data);
    assert.equal(out.mediaType, `image/${type}`);
  }
});

test('a GIF too heavy for any provider is fitted, though small enough in pixels', async () => {
  const small = await canvas(400, 300).gif().toBuffer();
  // Bytes after a GIF's end are ignored, so this is as heavy as an hour of animation.
  const data = Buffer.concat([small, Buffer.alloc(4_000_000)]);
  const out = await prepare('a.gif', 'image/gif', data);
  assert.equal(out.mediaType, 'image/png');
  assert.ok(out.bytes.length < 400 * 1024, `${out.bytes.length} bytes`);
});

test('a photo turned by its EXIF note stays upright once fitted', async () => {
  const data = await canvas(3000, 2000)
    .jpeg()
    .withMetadata({orientation: 6})
    .toBuffer();

  const out = await prepare('photo.jpg', 'image/jpeg', data);
  const {width, height} = await sharp(out.bytes).metadata();
  assert.deepEqual([width, height], [1045, 1568]);
});

test('an image too large to open is refused by name', async () => {
  const data = await canvas(9000, 9000).png().toBuffer();
  await assert.rejects(
    prepare('poster.png', 'image/png', data),
    /^Error: poster\.png: .*too large to open/,
  );
});
