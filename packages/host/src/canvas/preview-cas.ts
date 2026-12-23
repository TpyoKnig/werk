import {createHash} from 'node:crypto';
import {existsSync, readFileSync, statSync} from 'node:fs';
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import {dirname, join, normalize, posix} from 'node:path';
import {gunzipSync, gzipSync} from 'node:zlib';

import type {BlobStore} from '../data/blob-store';
import {isInside} from './preview-files';

/** Shared content-addressed preview asset store under `<dataDir>/preview-assets/<sha256>.gz`. */
export const PREVIEW_ASSETS_DIR = 'preview-assets';
/** Tiny per-preview manifest pointing each relative path to its SHA-256 asset hash. */
export const PREVIEW_MANIFEST_NAME = 'manifest.json';

interface PreviewManifestEntry {
  sha256: string;
  size: number;
}

export interface PreviewManifest {
  version: 1;
  files: Record<string, PreviewManifestEntry>;
}

const SHA256_RE = /^[0-9a-f]{64}$/;

/** Normalises a relative preview path to a safe POSIX key (`assets/index.js`). */
function normalizePreviewRelPath(rel: string): string | null {
  const cleaned = normalize(rel).replace(/\\/g, '/').replace(/^\/+/, '');

  if (
    !cleaned ||
    cleaned === '.' ||
    cleaned.startsWith('../') ||
    cleaned.includes('/../')
  ) {
    return null;
  }

  return cleaned;
}

/** Derives `<dataDir>` from a preview folder `<dataDir>/threads/<threadId>/previews/<key>`. */
function dataDirFromPreviewRoot(previewRoot: string): string {
  return dirname(dirname(dirname(dirname(previewRoot))));
}

/** Reads `<previewRoot>/manifest.json` synchronously when present, or returns `null` for legacy previews. */
function readPreviewManifestSync(previewRoot: string): PreviewManifest | null {
  const manifestPath = join(previewRoot, PREVIEW_MANIFEST_NAME);
  if (!existsSync(manifestPath)) return null;

  try {
    const parsed = JSON.parse(
      readFileSync(manifestPath, 'utf8'),
    ) as PreviewManifest;

    if (
      parsed &&
      parsed.version === 1 &&
      typeof parsed.files === 'object' &&
      parsed.files !== null
    ) {
      return parsed;
    }
  } catch {
    // Malformed manifest: treat as absent.
  }

  return null;
}

/** Reads `<previewRoot>/manifest.json` asynchronously when present, or returns `null` for legacy previews. */
export async function readPreviewManifest(
  previewRoot: string,
): Promise<PreviewManifest | null> {
  const manifestPath = join(previewRoot, PREVIEW_MANIFEST_NAME);

  try {
    const raw = await readFile(manifestPath, 'utf8');
    const parsed = JSON.parse(raw) as PreviewManifest;

    if (
      parsed &&
      parsed.version === 1 &&
      typeof parsed.files === 'object' &&
      parsed.files !== null
    ) {
      return parsed;
    }
  } catch {
    // Absent or unreadable: legacy preview.
  }

  return null;
}

/** Checks whether `relPath` exists inside `previewRoot` (supports both CAS manifest and legacy raw directories). */
export function previewHasFile(previewRoot: string, relPath: string): boolean {
  const norm = normalizePreviewRelPath(relPath);
  if (!norm) return false;

  const manifest = readPreviewManifestSync(previewRoot);

  if (manifest) {
    return Object.prototype.hasOwnProperty.call(manifest.files, norm);
  }

  const abs = join(previewRoot, normalize(relPath));

  return (
    isInside(previewRoot, abs) &&
    Boolean(statSync(abs, {throwIfNoEntry: false})?.isFile())
  );
}

/**
 * A preview's page as a file a browser can open as it is: its path in a legacy folder that keeps its files as written,
 * or null when it isn't one. A content-addressed preview keeps only `manifest.json` on disk, so its page has to be
 * rebuilt (see `standalonePage`) before it opens outside the app; a missing page or one outside the folder is null too.
 */
export function previewFileOnDisk(
  previewRoot: string,
  relPath: string,
): string | null {
  if (readPreviewManifestSync(previewRoot)) return null;
  const abs = join(previewRoot, normalize(relPath));
  if (!isInside(previewRoot, abs)) return null;

  return statSync(abs, {throwIfNoEntry: false})?.isFile() ? abs : null;
}

/**
 * Deduplicates a freshly snapshotted preview folder `destDir` into `<dataDir>/preview-assets/<sha256>.gz`
 * (pre-gzipped, written once per unique content hash) and replaces the folder's contents with a tiny `manifest.json`.
 */
export async function deduplicatePreviewDir(
  destDir: string,
  dataDir: string,
): Promise<PreviewManifest> {
  const assetsDir = join(dataDir, PREVIEW_ASSETS_DIR);
  await mkdir(assetsDir, {recursive: true});

  const files: Record<string, PreviewManifestEntry> = {};
  const subdirs: string[] = [];

  const walk = async (dir: string, relBase: string): Promise<void> => {
    const entries = await readdir(dir, {withFileTypes: true});

    for (const entry of entries) {
      const rel = relBase ? posix.join(relBase, entry.name) : entry.name;
      const full = join(dir, entry.name);

      if (entry.isDirectory()) {
        await walk(full, rel);
        subdirs.push(full);
      } else if (entry.isFile()) {
        const bytes = await readFile(full);
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const assetPath = join(assetsDir, `${sha256}.gz`);

        if (!existsSync(assetPath)) {
          const tmp = `${assetPath}.${process.pid}.${Date.now()}.tmp`;
          await writeFile(tmp, gzipSync(bytes));
          await rename(tmp, assetPath).catch(async () => {
            await rm(tmp, {force: true}).catch(() => {});
          });
        }

        files[rel] = {sha256, size: bytes.byteLength};
        await rm(full, {force: true});
      }
    }
  };

  await walk(destDir, '');

  for (const dir of subdirs) {
    await rm(dir, {recursive: true, force: true}).catch(() => {});
  }

  const manifest: PreviewManifest = {version: 1, files};
  await writeFile(
    join(destDir, PREVIEW_MANIFEST_NAME),
    JSON.stringify(manifest),
  );

  return manifest;
}

/** Reads a pre-gzipped CAS asset by its SHA-256 hash, optionally hydrating it from a remote `BlobStore` on miss. */
async function readCasAssetByHash(
  sha256: string,
  dataDir: string,
  ensureBlob?: (key: string) => Promise<boolean>,
): Promise<Buffer | null> {
  if (!SHA256_RE.test(sha256)) return null;
  const key = `${PREVIEW_ASSETS_DIR}/${sha256}.gz`;
  const assetPath = join(dataDir, PREVIEW_ASSETS_DIR, `${sha256}.gz`);

  let gzipped = await readFile(assetPath).catch(() => null);

  if (!gzipped && ensureBlob) {
    const hydrated = await ensureBlob(key).catch(() => false);

    if (hydrated) {
      gzipped = await readFile(assetPath).catch(() => null);
    }
  }

  return gzipped;
}

/**
 * Looks up `relPath` in `previewRoot`'s CAS manifest and returns its pre-gzipped bytes and SHA-256 hash.
 * Returns `null` when `previewRoot` has no manifest (legacy preview) or the entry is missing.
 */
export async function readPreviewCasAsset(
  previewRoot: string,
  relPath: string,
  options: {
    dataDir?: string;
    ensureBlob?: (key: string) => Promise<boolean>;
  } = {},
): Promise<{gzipped: Buffer; sha256: string; size: number} | null> {
  const norm = normalizePreviewRelPath(relPath);
  if (!norm) return null;

  const manifest = await readPreviewManifest(previewRoot);
  if (!manifest) return null;

  const entry = manifest.files[norm];
  if (!entry || !SHA256_RE.test(entry.sha256)) return null;

  const dataDir = options.dataDir ?? dataDirFromPreviewRoot(previewRoot);
  const gzipped = await readCasAssetByHash(
    entry.sha256,
    dataDir,
    options.ensureBlob,
  );

  if (!gzipped) return null;

  return {gzipped, sha256: entry.sha256, size: entry.size};
}

/** Reads uncompressed bytes of a file in `previewRoot`, transparently supporting both CAS manifests and legacy folders. */
export async function readPreviewFileBytes(
  previewRoot: string,
  relPath: string,
  options: {
    dataDir?: string;
    ensureBlob?: (key: string) => Promise<boolean>;
  } = {},
): Promise<Buffer | null> {
  const cas = await readPreviewCasAsset(previewRoot, relPath, options);
  if (cas) return gunzipSync(cas.gzipped);

  const abs = join(previewRoot, normalize(relPath));
  if (!isInside(previewRoot, abs)) return null;

  return readFile(abs).catch(() => null);
}

/**
 * Uploads a deduplicated preview's `manifest.json` and referenced CAS assets (`preview-assets/<sha256>.gz`)
 * to `blobs`, so cloud-sandbox previews are readable from the cloud server and other devices.
 */
export async function uploadPreviewToBlobs(
  previewRoot: string,
  threadId: string,
  key: string,
  blobs: BlobStore,
  dataDir = dataDirFromPreviewRoot(previewRoot),
): Promise<void> {
  const manifestPath = join(previewRoot, PREVIEW_MANIFEST_NAME);
  const manifestBytes = await readFile(manifestPath).catch(() => null);
  if (!manifestBytes) return;

  const manifest = JSON.parse(
    manifestBytes.toString('utf8'),
  ) as PreviewManifest;

  const hashes = new Set<string>();

  for (const entry of Object.values(manifest.files ?? {})) {
    if (entry && SHA256_RE.test(entry.sha256)) hashes.add(entry.sha256);
  }

  const assetsDir = join(dataDir, PREVIEW_ASSETS_DIR);
  const hashList = [...hashes];
  const BATCH = 16;

  for (let i = 0; i < hashList.length; i += BATCH) {
    await Promise.all(
      hashList.slice(i, i + BATCH).map(async sha256 => {
        const bytes = await readFile(join(assetsDir, `${sha256}.gz`)).catch(
          () => null,
        );

        if (bytes) {
          await blobs.put(`${PREVIEW_ASSETS_DIR}/${sha256}.gz`, bytes);
        }
      }),
    );
  }

  await blobs.put(
    `threads/${threadId}/previews/${key}/${PREVIEW_MANIFEST_NAME}`,
    manifestBytes,
  );
}
