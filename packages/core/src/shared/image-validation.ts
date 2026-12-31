import {inflateSync} from 'node:zlib';

import {type ImageType, imageType} from './file-kind.ts';

const MAX_IMAGE_DIMENSION = 32_768;
const MAX_PNG_INFLATE_BYTES = 128 * 1024 * 1024;

export type ImageValidationResult =
  | {ok: true; mediaType: ImageType; width: number; height: number}
  | {ok: false; reason: string; mediaType?: string};

/**
 * Structurally validates image bytes (PNG, JPEG, GIF, WebP) using pure JS + Node's built-in zlib.
 * Runs identically across macOS, Linux, Windows, Electron, CLI, and Cloud runtimes without native dependencies.
 */
export function validateImage(
  bytes: Uint8Array,
  declaredMediaType?: string,
): ImageValidationResult {
  if (!bytes || bytes.byteLength === 0) {
    return {ok: false, reason: 'image is empty (0 bytes)'};
  }

  const detected = imageType(bytes);

  if (!detected) {
    return {
      ok: false,
      reason: declaredMediaType
        ? `not a valid ${declaredMediaType} image (unrecognized file signature)`
        : 'unrecognized image format (expected PNG, JPEG, GIF, or WebP)',
    };
  }

  switch (detected) {
    case 'image/png':
      return validatePng(bytes);
    case 'image/jpeg':
      return validateJpeg(bytes);
    case 'image/gif':
      return validateGif(bytes);
    case 'image/webp':
      return validateWebp(bytes);
    default:
      return {ok: false, reason: `unsupported image type: ${detected}`};
  }
}

// --- PNG ---

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);

  for (let n = 0; n < 256; n++) {
    let c = n;

    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }

    table[n] = c >>> 0;
  }

  return table;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;

  for (let i = start; i < end; i++) {
    c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }

  return (c ^ 0xffffffff) >>> 0;
}

const PNG_BIT_DEPTHS: Record<number, readonly number[]> = {
  0: [1, 2, 4, 8, 16], // grayscale
  2: [8, 16], // RGB
  3: [1, 2, 4, 8], // indexed
  4: [8, 16], // grayscale + alpha
  6: [8, 16], // RGBA
};

const PNG_CHANNELS: Record<number, number> = {
  0: 1,
  2: 3,
  3: 1,
  4: 2,
  6: 4,
};

function validatePng(bytes: Uint8Array): ImageValidationResult {
  const mediaType = 'image/png';

  if (bytes.byteLength < 8 + 12 + 13 + 12) {
    return {ok: false, mediaType, reason: 'PNG file is truncated'};
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let sawIhdr = false;
  let sawIend = false;
  const idatChunks: Uint8Array[] = [];

  while (offset < bytes.byteLength) {
    if (offset + 12 > bytes.byteLength) {
      return {
        ok: false,
        mediaType,
        reason: 'PNG chunk header is truncated',
      };
    }

    const length = view.getUint32(offset, false);
    const t0 = bytes[offset + 4]!;
    const t1 = bytes[offset + 5]!;
    const t2 = bytes[offset + 6]!;
    const t3 = bytes[offset + 7]!;

    const isAlpha = (b: number) =>
      (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a);

    if (!isAlpha(t0) || !isAlpha(t1) || !isAlpha(t2) || !isAlpha(t3)) {
      return {
        ok: false,
        mediaType,
        reason: 'PNG contains an invalid chunk type',
      };
    }

    const type = String.fromCharCode(t0, t1, t2, t3);

    if (length > 0x7fffffff || offset + 12 + length > bytes.byteLength) {
      return {
        ok: false,
        mediaType,
        reason: `PNG chunk ${type} length (${length}) exceeds file size`,
      };
    }

    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const expectedCrc = view.getUint32(dataEnd, false);

    if (!sawIhdr) {
      if (type !== 'IHDR') {
        return {
          ok: false,
          mediaType,
          reason: `PNG must start with IHDR chunk, found ${type}`,
        };
      }

      if (length !== 13) {
        return {
          ok: false,
          mediaType,
          reason: `PNG IHDR chunk has invalid length ${length} (expected 13)`,
        };
      }

      const actualCrc = crc32(bytes, offset + 4, dataEnd);

      if (actualCrc !== expectedCrc) {
        return {
          ok: false,
          mediaType,
          reason: 'PNG IHDR chunk has a corrupt CRC checksum',
        };
      }

      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      bitDepth = bytes[dataStart + 8]!;
      colorType = bytes[dataStart + 9]!;
      const compression = bytes[dataStart + 10]!;
      const filter = bytes[dataStart + 11]!;
      interlace = bytes[dataStart + 12]!;

      if (
        width < 1 ||
        height < 1 ||
        width > MAX_IMAGE_DIMENSION ||
        height > MAX_IMAGE_DIMENSION
      ) {
        return {
          ok: false,
          mediaType,
          reason: `PNG has invalid dimensions (${width}x${height})`,
        };
      }

      const allowedDepths = PNG_BIT_DEPTHS[colorType];

      if (!allowedDepths || !allowedDepths.includes(bitDepth)) {
        return {
          ok: false,
          mediaType,
          reason: `PNG has invalid color type (${colorType}) or bit depth (${bitDepth})`,
        };
      }

      if (
        compression !== 0 ||
        filter !== 0 ||
        (interlace !== 0 && interlace !== 1)
      ) {
        return {
          ok: false,
          mediaType,
          reason:
            'PNG IHDR has invalid compression, filter, or interlace method',
        };
      }

      sawIhdr = true;
    } else if (type === 'IDAT') {
      const actualCrc = crc32(bytes, offset + 4, dataEnd);

      if (actualCrc !== expectedCrc) {
        return {
          ok: false,
          mediaType,
          reason: 'PNG IDAT chunk has a corrupt CRC checksum',
        };
      }

      idatChunks.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === 'PLTE') {
      const actualCrc = crc32(bytes, offset + 4, dataEnd);

      if (actualCrc !== expectedCrc) {
        return {
          ok: false,
          mediaType,
          reason: 'PNG PLTE chunk has a corrupt CRC checksum',
        };
      }
    } else if (type === 'IEND') {
      if (length !== 0) {
        return {
          ok: false,
          mediaType,
          reason: `PNG IEND chunk has invalid length ${length} (expected 0)`,
        };
      }

      const actualCrc = crc32(bytes, offset + 4, dataEnd);

      if (actualCrc !== expectedCrc) {
        return {
          ok: false,
          mediaType,
          reason: 'PNG IEND chunk has a corrupt CRC checksum',
        };
      }

      sawIend = true;
      break;
    }

    offset = dataEnd + 4;
  }

  if (!sawIhdr) {
    return {ok: false, mediaType, reason: 'PNG is missing IHDR chunk'};
  }

  if (idatChunks.length === 0) {
    return {ok: false, mediaType, reason: 'PNG is missing IDAT image data'};
  }

  if (!sawIend) {
    return {ok: false, mediaType, reason: 'PNG is missing IEND terminator'};
  }

  const totalIdat = idatChunks.reduce((sum, c) => sum + c.byteLength, 0);
  const idat =
    idatChunks.length === 1
      ? idatChunks[0]!
      : Buffer.concat(idatChunks, totalIdat);

  try {
    const inflated = inflateSync(idat, {
      maxOutputLength: MAX_PNG_INFLATE_BYTES,
    });

    if (interlace === 0) {
      const channels = PNG_CHANNELS[colorType]!;
      const rowBytes = 1 + Math.ceil((width * channels * bitDepth) / 8);
      const expectedBytes = height * rowBytes;

      if (inflated.byteLength < expectedBytes) {
        return {
          ok: false,
          mediaType,
          reason: `PNG image data is truncated (${inflated.byteLength} bytes, expected ${expectedBytes})`,
        };
      }
    }
  } catch (err) {
    const code = (err as {code?: string})?.code;

    if (code !== 'ERR_BUFFER_TOO_LARGE') {
      return {
        ok: false,
        mediaType,
        reason: `PNG IDAT zlib stream is corrupt (${err instanceof Error ? err.message : String(err)})`,
      };
    }
  }

  return {ok: true, mediaType, width, height};
}

// --- JPEG ---

function isJpegSofMarker(marker: number): boolean {
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  );
}

function validateJpeg(bytes: Uint8Array): ImageValidationResult {
  const mediaType = 'image/jpeg';

  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return {ok: false, mediaType, reason: 'JPEG is missing SOI header'};
  }

  let offset = 2;
  let width = 0;
  let height = 0;
  let sawSos = false;
  let sawEoi = false;

  while (offset < bytes.byteLength) {
    if (bytes[offset] !== 0xff) {
      return {
        ok: false,
        mediaType,
        reason: `JPEG has unexpected byte 0x${bytes[offset]!.toString(16)} where marker was expected`,
      };
    }

    while (offset < bytes.byteLength && bytes[offset] === 0xff) {
      offset++;
    }

    if (offset >= bytes.byteLength) {
      return {ok: false, mediaType, reason: 'JPEG is truncated at marker'};
    }

    const marker = bytes[offset]!;
    offset++;

    if (marker === 0xd9) {
      sawEoi = true;
      break;
    }

    // Standalone markers without length
    if (
      marker === 0x00 ||
      marker === 0x01 ||
      (marker >= 0xd0 && marker <= 0xd8)
    ) {
      continue;
    }

    if (offset + 2 > bytes.byteLength) {
      return {
        ok: false,
        mediaType,
        reason: 'JPEG segment length is truncated',
      };
    }

    const segLen = (bytes[offset]! << 8) | bytes[offset + 1]!;

    if (segLen < 2 || offset + segLen > bytes.byteLength) {
      return {
        ok: false,
        mediaType,
        reason: `JPEG segment 0xFF${marker.toString(16)} length (${segLen}) is invalid`,
      };
    }

    if (isJpegSofMarker(marker)) {
      if (segLen < 8) {
        return {
          ok: false,
          mediaType,
          reason: 'JPEG SOF header is truncated',
        };
      }

      const h = (bytes[offset + 3]! << 8) | bytes[offset + 4]!;
      const w = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;

      if (
        w < 1 ||
        h < 1 ||
        w > MAX_IMAGE_DIMENSION ||
        h > MAX_IMAGE_DIMENSION
      ) {
        return {
          ok: false,
          mediaType,
          reason: `JPEG has invalid dimensions (${w}x${h})`,
        };
      }

      width = w;
      height = h;
    }

    offset += segLen;

    if (marker === 0xda) {
      sawSos = true;

      // Scan entropy-coded data until the next non-stuffed, non-RST marker.
      while (offset < bytes.byteLength) {
        if (bytes[offset] !== 0xff) {
          offset++;
          continue;
        }

        let next = offset + 1;

        while (next < bytes.byteLength && bytes[next] === 0xff) {
          next++;
        }

        if (next >= bytes.byteLength) {
          return {
            ok: false,
            mediaType,
            reason: 'JPEG scan data is truncated before EOI',
          };
        }

        const m = bytes[next]!;

        if (m === 0x00 || (m >= 0xd0 && m <= 0xd7)) {
          offset = next + 1;
          continue;
        }

        // Found next real marker: leave offset pointing at its leading 0xFF.
        offset = next - 1;
        break;
      }
    }
  }

  if (width < 1 || height < 1) {
    return {
      ok: false,
      mediaType,
      reason: 'JPEG is missing SOF frame dimensions',
    };
  }

  if (!sawSos) {
    return {ok: false, mediaType, reason: 'JPEG is missing SOS scan data'};
  }

  if (!sawEoi) {
    return {ok: false, mediaType, reason: 'JPEG is truncated (missing EOI)'};
  }

  return {ok: true, mediaType, width, height};
}

// --- GIF ---

function validateGif(bytes: Uint8Array): ImageValidationResult {
  const mediaType = 'image/gif';

  if (bytes.byteLength < 14) {
    return {ok: false, mediaType, reason: 'GIF file is truncated'};
  }

  const version = String.fromCharCode(
    bytes[0]!,
    bytes[1]!,
    bytes[2]!,
    bytes[3]!,
    bytes[4]!,
    bytes[5]!,
  );

  if (version !== 'GIF87a' && version !== 'GIF89a') {
    return {
      ok: false,
      mediaType,
      reason: `GIF has invalid header "${version}"`,
    };
  }

  const width = bytes[6]! | (bytes[7]! << 8);
  const height = bytes[8]! | (bytes[9]! << 8);

  if (
    width < 1 ||
    height < 1 ||
    width > MAX_IMAGE_DIMENSION ||
    height > MAX_IMAGE_DIMENSION
  ) {
    return {
      ok: false,
      mediaType,
      reason: `GIF has invalid dimensions (${width}x${height})`,
    };
  }

  let offset = 13;
  const packed = bytes[10]!;

  if ((packed & 0x80) !== 0) {
    const gctSize = 3 * (1 << ((packed & 0x07) + 1));

    if (offset + gctSize > bytes.byteLength) {
      return {
        ok: false,
        mediaType,
        reason: 'GIF global color table is truncated',
      };
    }

    offset += gctSize;
  }

  const skipSubBlocks = (): boolean => {
    while (offset < bytes.byteLength) {
      const size = bytes[offset]!;
      offset++;
      if (size === 0) return true;
      if (offset + size > bytes.byteLength) return false;
      offset += size;
    }

    return false;
  };

  let sawImage = false;
  let sawTrailer = false;

  while (offset < bytes.byteLength) {
    const introducer = bytes[offset]!;
    offset++;

    if (introducer === 0x3b) {
      sawTrailer = true;
      break;
    }

    if (introducer === 0x00) {
      continue;
    }

    if (introducer === 0x21) {
      // Extension block: 1-byte label + sub-blocks
      if (offset >= bytes.byteLength) {
        return {
          ok: false,
          mediaType,
          reason: 'GIF extension block is truncated',
        };
      }

      offset++;

      if (!skipSubBlocks()) {
        return {
          ok: false,
          mediaType,
          reason: 'GIF extension sub-block is truncated',
        };
      }

      continue;
    }

    if (introducer === 0x2c) {
      // Image descriptor: 9 bytes
      if (offset + 9 > bytes.byteLength) {
        return {
          ok: false,
          mediaType,
          reason: 'GIF image descriptor is truncated',
        };
      }

      const imgPacked = bytes[offset + 8]!;
      offset += 9;

      if ((imgPacked & 0x80) !== 0) {
        const lctSize = 3 * (1 << ((imgPacked & 0x07) + 1));

        if (offset + lctSize > bytes.byteLength) {
          return {
            ok: false,
            mediaType,
            reason: 'GIF local color table is truncated',
          };
        }

        offset += lctSize;
      }

      if (offset >= bytes.byteLength) {
        return {ok: false, mediaType, reason: 'GIF image data is truncated'};
      }

      const lzwMin = bytes[offset]!;
      offset++;

      if (lzwMin < 2 || lzwMin > 12) {
        return {
          ok: false,
          mediaType,
          reason: `GIF has invalid LZW minimum code size (${lzwMin})`,
        };
      }

      if (!skipSubBlocks()) {
        return {
          ok: false,
          mediaType,
          reason: 'GIF image sub-block is truncated',
        };
      }

      sawImage = true;
      continue;
    }

    return {
      ok: false,
      mediaType,
      reason: `GIF contains unknown block introducer 0x${introducer.toString(16)}`,
    };
  }

  if (!sawImage) {
    return {ok: false, mediaType, reason: 'GIF contains no image frames'};
  }

  if (!sawTrailer) {
    return {ok: false, mediaType, reason: 'GIF is truncated (missing trailer)'};
  }

  return {ok: true, mediaType, width, height};
}

// --- WebP ---

function validateWebp(bytes: Uint8Array): ImageValidationResult {
  const mediaType = 'image/webp';

  if (bytes.byteLength < 20) {
    return {ok: false, mediaType, reason: 'WebP file is truncated'};
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const riffSize = view.getUint32(4, true);

  if (riffSize < 12 || 8 + riffSize > bytes.byteLength) {
    return {
      ok: false,
      mediaType,
      reason: `WebP RIFF size (${riffSize}) does not fit in file (${bytes.byteLength} bytes)`,
    };
  }

  const riffEnd = 8 + riffSize;
  let offset = 12;
  let width = 0;
  let height = 0;

  while (offset + 8 <= riffEnd) {
    const fourcc = String.fromCharCode(
      bytes[offset]!,
      bytes[offset + 1]!,
      bytes[offset + 2]!,
      bytes[offset + 3]!,
    );

    const chunkSize = view.getUint32(offset + 4, true);
    const dataStart = offset + 8;

    if (dataStart + chunkSize > riffEnd) {
      return {
        ok: false,
        mediaType,
        reason: `WebP chunk ${fourcc} length (${chunkSize}) exceeds RIFF container`,
      };
    }

    if (fourcc === 'VP8 ' && width === 0) {
      if (chunkSize < 10) {
        return {ok: false, mediaType, reason: 'WebP VP8 chunk is truncated'};
      }

      // Keyframe check (bit 0 of frame tag === 0) + start code 9D 01 2A
      if (
        (bytes[dataStart]! & 1) !== 0 ||
        bytes[dataStart + 3] !== 0x9d ||
        bytes[dataStart + 4] !== 0x01 ||
        bytes[dataStart + 5] !== 0x2a
      ) {
        return {
          ok: false,
          mediaType,
          reason: 'WebP VP8 chunk has invalid keyframe header',
        };
      }

      width = view.getUint16(dataStart + 6, true) & 0x3fff;
      height = view.getUint16(dataStart + 8, true) & 0x3fff;
    } else if (fourcc === 'VP8L' && width === 0) {
      if (chunkSize < 5 || bytes[dataStart] !== 0x2f) {
        return {
          ok: false,
          mediaType,
          reason: 'WebP VP8L chunk has invalid header',
        };
      }

      const bits = view.getUint32(dataStart + 1, true);
      width = (bits & 0x3fff) + 1;
      height = ((bits >>> 14) & 0x3fff) + 1;
    } else if (fourcc === 'VP8X' && width === 0) {
      if (chunkSize < 10) {
        return {ok: false, mediaType, reason: 'WebP VP8X chunk is truncated'};
      }

      width =
        1 +
        (bytes[dataStart + 4]! |
          (bytes[dataStart + 5]! << 8) |
          (bytes[dataStart + 6]! << 16));

      height =
        1 +
        (bytes[dataStart + 7]! |
          (bytes[dataStart + 8]! << 8) |
          (bytes[dataStart + 9]! << 16));
    }

    offset = dataStart + chunkSize + (chunkSize & 1);
  }

  if (
    width < 1 ||
    height < 1 ||
    width > MAX_IMAGE_DIMENSION ||
    height > MAX_IMAGE_DIMENSION
  ) {
    return {
      ok: false,
      mediaType,
      reason: `WebP has invalid or missing dimensions (${width}x${height})`,
    };
  }

  return {ok: true, mediaType, width, height};
}
