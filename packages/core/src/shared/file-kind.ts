/** How many leading bytes are looked at to tell binary files from text, as git and grep do. */
const SNIFF_BYTES = 8192;

/** The image types models read. */
export type ImageType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

/** The image type of `bytes` from their first bytes, for the types models read; undefined for anything else. */
export function imageType(bytes: Uint8Array): ImageType | undefined {
  const at = (i: number, ...expected: number[]) =>
    expected.every((b, j) => bytes[i + j] === b);

  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  // RIFF....WEBP
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50))
    return 'image/webp';

  return undefined;
}

/** Whether `bytes` look like a binary file rather than text: a zero byte near the start, which text files don't have. */
export function looksBinary(bytes: Uint8Array): boolean {
  return bytes.subarray(0, SNIFF_BYTES).includes(0);
}

/** `looksBinary` for a file already decoded as UTF-8, where only the text could be read. */
export function looksBinaryText(text: string): boolean {
  return text.slice(0, SNIFF_BYTES).includes('\u0000');
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;

  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
