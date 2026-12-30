import {existsSync, statSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {basename, extname} from 'node:path';

import {
  MAX_WORKSPACE_IMAGE_CHARS,
  WORKSPACE_ICON_RASTER_SIZE,
  WORKSPACE_IMAGE_DATA_URL_RE,
} from '@n8n-werk/protocol/host-api/types';

import type {ImageCodec} from '../env';

const ICON_IMAGE_EXT_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
};

/** Sniff an image file's MIME type from its bytes or extension, for the formats workspace icons accept. */
function sniffIconImageType(bytes: Buffer, file: string): string | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  )
    return 'image/png';
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  )
    return 'image/jpeg';
  if (
    bytes.length >= 6 &&
    bytes.subarray(0, 6).toString('ascii').startsWith('GIF8')
  )
    return 'image/gif';
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  )
    return 'image/webp';

  const byExt = ICON_IMAGE_EXT_TYPES[extname(file).toLowerCase()];

  if (byExt === 'image/svg+xml') {
    const head = bytes.subarray(0, 2048).toString('utf8').trimStart();
    if (head.includes('<svg')) return 'image/svg+xml';

    return null;
  }

  return byExt ?? null;
}

/** Max raw file size we'll read for a workspace icon (10 MB) before downscaling/checking. */
const MAX_ICON_SOURCE_BYTES = 10 * 1024 * 1024;

interface IconFileOptions {
  /** Largest file to read; 10 MB when left out. */
  maxBytes?: number;
  /** Looks at the file before it's decoded; throwing turns it down. */
  check?: (bytes: Buffer, mime: string) => void;
}

/**
 * An image file as the data URL a workspace icon is saved as: SVGs as they are, other images scaled down to
 * `WORKSPACE_ICON_RASTER_SIZE`. Throws, saying why in words for the user, when it can't be one.
 */
export async function iconImageFromFile(
  images: ImageCodec | undefined,
  file: string,
  {maxBytes = MAX_ICON_SOURCE_BYTES, check}: IconFileOptions = {},
): Promise<string> {
  if (!existsSync(file))
    throw new Error(`Icon image file does not exist: "${file}".`);

  let st;

  try {
    st = statSync(file);
  } catch {
    throw new Error(`Couldn't read icon image file: "${file}".`);
  }

  if (!st.isFile())
    throw new Error(`Icon image path is not a file: "${file}".`);
  if (st.size === 0) throw new Error(`Icon image file is empty: "${file}".`);
  if (st.size > maxBytes)
    throw new Error(
      `Icon image file is too large (${Math.round(st.size / (1024 * 1024))} MB): "${file}".`,
    );

  const bytes = await readFile(file);
  const mime = sniffIconImageType(bytes, file);

  if (!mime)
    throw new Error(
      `Unsupported image format for "${basename(file)}". Use a PNG, JPEG, WebP, GIF, or SVG.`,
    );

  if (mime === 'image/svg+xml') {
    const dataUrl = `data:image/svg+xml;base64,${bytes.toString('base64')}`;
    if (dataUrl.length > MAX_WORKSPACE_IMAGE_CHARS)
      throw new Error(
        `That SVG is too large to save as a workspace icon; keep it under 150 KB ("${basename(file)}").`,
      );

    check?.(bytes, mime);

    return dataUrl;
  }

  check?.(bytes, mime);

  // Scale raster images down to WORKSPACE_ICON_RASTER_SIZE (128px) via the host's image codec when available
  // (Electron nativeImage on desktop), falling back to the raw bytes in headless/test hosts.
  const scaled = await images
    ?.dataUrl(file, WORKSPACE_ICON_RASTER_SIZE)
    .catch(() => null);

  const dataUrl =
    scaled && WORKSPACE_IMAGE_DATA_URL_RE.test(scaled)
      ? scaled
      : `data:${mime};base64,${bytes.toString('base64')}`;

  if (dataUrl.length > MAX_WORKSPACE_IMAGE_CHARS)
    throw new Error(
      `That image is too large to save as a workspace icon; keep it under 150 KB ("${basename(file)}").`,
    );

  return dataUrl;
}
