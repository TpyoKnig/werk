import {readFile} from 'node:fs/promises';

import {imageType} from '@n8n-werk/core';
import type {Sharp} from 'sharp';

import type {ImageCodec} from '../env';

/**
 * How far below the edge an image still too heavy is shrunk: one step of 3/4 (1568 to 1176), as the desktop app's
 * codec does. Models still read 11px text at 1176 and lose it at 882.
 */
const SHRINK = 0.75;

/**
 * The most pixels an image is read with. A small file can hold a huge image, some kinds of which are unpacked whole:
 * up to 8 bytes for each pixel, so half a gigabyte at this size.
 */
const MAX_PIXELS = 64_000_000;

/** Longest one image is worked on, in seconds, so none holds up the others for good. */
const TIMEOUT_SECONDS = 30;

let last: Promise<unknown> = Promise.resolve();

/**
 * Runs `work` once the images before it are done. The memory each may take is bounded, but a server's accounts share
 * it, and one message can bring ten.
 */
function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const run = last.then(work);
  last = run.catch(() => undefined);

  return run;
}

interface OpenImage {
  image: Sharp;
  longest: number;
}

/**
 * An image of a type models read, turned upright as its camera's note says, which encoding it again drops. Null for
 * anything else: sharp also reads SVG, PDF and more, and none of that belongs in its hands. Throws when it's too large.
 */
async function open(bytes: Buffer): Promise<OpenImage | null> {
  if (!imageType(bytes)) return null;
  const {default: sharp} = await import('sharp');
  // Only the header is read here, so an image over the limit can be told from one that's broken.
  const {width, height} = await sharp(bytes, {limitInputPixels: false})
    .metadata()
    .catch(() => ({width: 0, height: 0}));

  if (!width || !height) return null;
  if (width * height > MAX_PIXELS)
    throw new Error(
      `The image is too large to open: ${width}x${height} pixels, over ${MAX_PIXELS / 1e6} megapixels.`,
    );

  return {
    image: sharp(bytes, {limitInputPixels: MAX_PIXELS})
      .timeout({seconds: TIMEOUT_SECONDS})
      .autoOrient(),
    longest: Math.max(width, height),
  };
}

/** The image fitted within `edge` on its longest side, never enlarged. */
const fit = (image: Sharp, edge: number) =>
  image.resize({
    width: edge,
    height: edge,
    fit: 'inside',
    withoutEnlargement: true,
  });

/**
 * Attachments' images resized with sharp, the way the desktop app does with Electron's `nativeImage`: fitted to the
 * edge in the same format (a GIF or WebP as a PNG), then as JPEGs of falling quality and one step smaller until light
 * enough. Data URLs are PNGs, as `nativeImage.toDataURL` makes them.
 */
export const sharpImages: ImageCodec = {
  downscale: (bytes, mediaType, {edge, maxBytes}) =>
    oneAtATime(async () => {
      if (!bytes.length) throw new Error(`Empty ${mediaType} image.`);
      const opened = await open(bytes);
      if (!opened) throw new Error(`Could not decode ${mediaType} image.`);
      const {image, longest} = opened;
      if (longest <= edge && bytes.length <= maxBytes)
        return {bytes, mediaType};

      // Decoded once, at the size it's kept at: each try below only encodes that.
      const {data, info} = await fit(image, edge)
        .raw()
        .toBuffer({resolveWithObject: true});

      const {default: sharp} = await import('sharp');
      const {width, height, channels} = info;
      const small = () => sharp(data, {raw: {width, height, channels}});
      const sameType = mediaType === 'image/jpeg' ? mediaType : 'image/png';
      const same =
        sameType === 'image/png'
          ? await small().png().toBuffer()
          : await small().jpeg({quality: 85}).toBuffer();

      if (same.length <= maxBytes) return {bytes: same, mediaType: sameType};

      // Too heavy in its own format: a photo or noise saved as PNG. As a JPEG, at lower quality, then one step smaller,
      // until it fits; the last try, the lightest, when nothing does. On white: a JPEG has no transparency, and dark
      // text would be lost on the black it'd get instead.
      let jpeg = same;
      const start = Math.min(edge, longest);
      const floor = Math.min(Math.round(edge * SHRINK), longest);

      for (let e = start; e >= floor; e = Math.round(e * SHRINK))
        for (const quality of [80, 65, 50]) {
          jpeg = await fit(small(), e)
            .flatten({background: '#fff'})
            .jpeg({quality})
            .toBuffer();

          if (jpeg.length <= maxBytes)
            return {bytes: jpeg, mediaType: 'image/jpeg'};
        }

      return {bytes: jpeg, mediaType: 'image/jpeg'};
    }),

  async dataUrl(file, edge) {
    const bytes = await readFile(file).catch(() => null);
    if (!bytes?.length) return null;

    try {
      const png = await oneAtATime(async () => {
        const opened = await open(bytes);

        return (
          opened &&
          (edge ? fit(opened.image, edge) : opened.image).png().toBuffer()
        );
      });

      return png && `data:image/png;base64,${png.toString('base64')}`;
    } catch {
      return null;
    }
  },
};
