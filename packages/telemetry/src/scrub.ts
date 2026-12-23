/**
 * Central privacy scrubbing applied before any telemetry provider sees an event
 * or error. Strips local home directories, redacts secret-looking tokens, and
 * drops forbidden property keys as defense-in-depth.
 */

const FORBIDDEN_KEYS = new Set([
  'prompt',
  'prompts',
  'message',
  'messages',
  'content',
  'code',
  'diff',
  'patch',
  'apikey',
  'api_key',
  'token',
  'access_token',
  'refresh_token',
  'secret',
  'password',
  'authorization',
  'cookie',
  'filepath',
  'file_path',
  'path',
  'cwd',
  'repopath',
  'repo_path',
  'stdout',
  'stderr',
  'args',
  'arguments',
  'body',
  'email',
  'name',
  'username',
  'user_name',
  'fullname',
  'full_name',
  'displayname',
  'display_name',
  'phone',
  'phone_number',
  'ip',
  'ip_address',
  '$ip',
  '$set',
  '$set_once',
]);

function isForbiddenKey(key: string): boolean {
  const lower = key.toLowerCase();

  return (
    FORBIDDEN_KEYS.has(lower) ||
    (lower.startsWith('$geoip_') && lower !== '$geoip_disable')
  );
}

const HOME_PATH_PATTERNS: Array<[RegExp, string]> = [
  [/\/Users\/[^/\s:'"]+/g, '<home>'],
  [/\/home\/[^/\s:'"]+/g, '<home>'],
  [/[A-Za-z]:\\Users\\[^\\\s:'"]+/g, '<home>'],
];

const PII_PATTERNS: Array<[RegExp, string]> = [
  [/\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '<email>'],
];

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [
    /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----(?:[\s\S]*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|(?:[ \t]*\r?\n(?:[A-Za-z0-9+/=]{16,}|(?:Proc-Type|DEK-Info):[^\r\n]*)[ \t]*)+)?/g,
    '<redacted>',
  ],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, 'Bearer <redacted>'],
  [/\bsk-ant-[A-Za-z0-9_-]{12,}/g, '<redacted>'],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, '<redacted>'],
  [/\bph[cx]_[A-Za-z0-9_-]{16,}/g, '<redacted>'],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}/g, '<redacted>'],
  [/\bgithub_pat_[A-Za-z0-9_]{16,}/g, '<redacted>'],
  [/\bxox[baprs]-[A-Za-z0-9-]{12,}/g, '<redacted>'],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, '<redacted>'],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, '<redacted>'],
  [/\b[rs]k_(?:live|test)_[A-Za-z0-9]{20,}/g, '<redacted>'],
  [/\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}/g, '<redacted>'],
  [
    /(?<![A-Za-z0-9])([a-z][a-z0-9+.-]{0,20}:\/\/)[^\s/:@]*:[^\s/@]{3,}@/gi,
    '$1<redacted>@',
  ],
  [
    /(?<![A-Za-z0-9])((?:[A-Za-z0-9]{1,32}[_-]){0,4}[A-Za-z0-9]{0,32}(?:(?:api|access|auth|client|refresh|session|secret|private|signing)[_-]?key|secret|token|password|passwd|passphrase)\b["']?[ \t]*[:=][ \t]*)(?:(")[^"\r\n]{12,}"|(')[^'\r\n]{12,}'|[^\s"',}]{12,})/gi,
    '$1$2$3<redacted>$2$3',
  ],
];

export function scrubString(value: string): string {
  let out = value;

  for (const [pattern, replacement] of HOME_PATH_PATTERNS) {
    out = out.replace(pattern, replacement);
  }

  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }

  for (const [pattern, replacement] of PII_PATTERNS) {
    out = out.replace(pattern, replacement);
  }

  return out;
}

const MAX_SCRUB_DEPTH = 10;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }

  const proto = Object.getPrototypeOf(value) as unknown;

  return proto === Object.prototype || proto === null;
}

function scrubValue(
  value: unknown,
  seen: WeakSet<object>,
  depth: number,
): unknown {
  if (typeof value === 'string') return scrubString(value);

  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    value === null
  ) {
    return value;
  }

  if (value === undefined || depth >= MAX_SCRUB_DEPTH) return undefined;

  if (Array.isArray(value)) {
    if (seen.has(value)) return undefined;
    seen.add(value);
    const out: unknown[] = [];

    for (const item of value) {
      const scrubbed = scrubValue(item, seen, depth + 1);
      if (scrubbed !== undefined) out.push(scrubbed);
    }

    return out;
  }

  if (isPlainObject(value)) {
    if (seen.has(value)) return undefined;
    seen.add(value);
    const out: Record<string, unknown> = {};

    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      if (isForbiddenKey(k)) continue;
      const scrubbed = scrubValue(v, seen, depth + 1);
      if (scrubbed !== undefined) out[k] = scrubbed;
    }

    return out;
  }

  return undefined;
}

export function scrubProperties(
  properties: Record<string, unknown>,
): Record<string, unknown> {
  const seen = new WeakSet<object>();
  seen.add(properties);
  const clean: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(properties)) {
    if (value === undefined) continue;
    if (isForbiddenKey(key)) continue;
    const scrubbed = scrubValue(value, seen, 1);

    if (scrubbed !== undefined) {
      clean[key] = scrubbed;
    }
  }

  return clean;
}

/**
 * All an unlinked event may carry: its own properties, with only these values so nothing typed gets in, and the kind
 * of build. Never an install, account or session.
 */
const UNLINKED_VALUES = new Map<string, readonly unknown[]>([
  ['how', ['no_thanks', 'closed']],
  ['source', ['prompt', 'feedback']],
  ['submit_failed', [true, false]],
]);

const BUILD_PROPERTIES = new Set(['app_version', 'env', 'platform', 'runtime']);

export function unlinkProperties(
  properties: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(properties).filter(
      ([key, value]) =>
        BUILD_PROPERTIES.has(key) || UNLINKED_VALUES.get(key)?.includes(value),
    ),
  );
}

export function scrubError(error: unknown): Error {
  if (error instanceof Error) {
    const safe = new Error(scrubString(error.message));
    safe.name = error.name || 'Error';

    if (error.stack) {
      safe.stack = scrubString(error.stack);
    }

    return safe;
  }

  const message =
    typeof error === 'string'
      ? scrubString(error)
      : scrubString(String(error ?? 'Unknown error'));

  const safe = new Error(message);
  safe.name = 'Error';

  return safe;
}
