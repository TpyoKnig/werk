/** Whether `path` begins with a Windows drive letter (e.g. `C:\\foo` or `C:/foo`). */
export function isWindowsDrivePath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path);
}

/** Whether `path` is an absolute local filesystem path (POSIX, Windows drive, or UNC/WSL share). */
export function isAbsoluteLocalPath(path: string): boolean {
  return (
    path.startsWith('/') || isWindowsDrivePath(path) || path.startsWith('\\\\')
  );
}

/** Splits a POSIX or Windows path into non-empty segments. */
export function splitPath(path: string): string[] {
  return path.split(/[\\/]+/).filter(Boolean);
}

/** Returns the last non-empty segment of a POSIX or Windows path, or `fallback` if empty. */
export function pathBaseName(path: string, fallback = ''): string {
  const parts = splitPath(path);

  return parts.at(-1) ?? fallback;
}

/**
 * Decodes a `file://` URL into a local path, stripping the leading `/` that URL parsers put
 * before Windows drive letters (`file:///C:/Users/me` -> `C:/Users/me`).
 */
export function fileUrlToPath(href: string): string | null {
  if (!href.startsWith('file://')) return null;

  try {
    const decoded = decodeURIComponent(new URL(href).pathname);
    if (!decoded) return null;

    return decoded.replace(/^\/([A-Za-z]:[\\/])/, '$1');
  } catch {
    return null;
  }
}
