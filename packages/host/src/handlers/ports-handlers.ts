import {execFile} from 'node:child_process';
import {realpath} from 'node:fs/promises';
import {promisify} from 'node:util';

import type {Place} from '@n8n-werk/protocol/host-api/inputs';
import type {
  ListeningPort,
  StopPortInput,
} from '@n8n-werk/protocol/host-api/ports';

import type {AppContext} from '../app-context';
import type {Handlers} from '../dispatcher';
import {osPlatform} from '../platform';

const execFileAsync = promisify(execFile);

/** One row from `lsof -iTCP -sTCP:LISTEN -nP -F pcn`: a listening TCP port and its process. */
interface RawListener {
  pid: number;
  processName: string | null;
  port: number;
  /** The interface it's bound to (e.g. "127.0.0.1", "*" for all interfaces), from the same `n` line as the port. */
  address: string;
}

/**
 * Parses `lsof`'s `-F pcn` output for listening TCP sockets: a `p`id line starts each process, carrying its `c`ommand
 * name and one `n`ame (address) line per socket. Other field tags (e.g. `f`, the file descriptor) are ignored.
 */
export function parseLsofListeners(output: string): RawListener[] {
  const result: RawListener[] = [];
  let pid: number | undefined;
  let processName: string | null = null;

  for (const line of output.split('\n')) {
    const tag = line[0];
    const value = line.slice(1);

    if (tag === 'p') {
      pid = Number.parseInt(value, 10);
      processName = null;
    } else if (tag === 'c') {
      processName = value;
    } else if (tag === 'n' && pid !== undefined) {
      const parsed = parseListenAddress(value);
      if (parsed)
        result.push({
          pid,
          processName,
          port: parsed.port,
          address: parsed.address,
        });
    }
  }

  return dedupeByPidAndPort(result);
}

/** Splits an `lsof -F n` address line ("*:3000", "127.0.0.1:8000 (LISTEN)", "[::1]:3000") into its address and port. */
function parseListenAddress(
  value: string,
): {address: string; port: number} | null {
  const trimmed = value.trim().replace(/\s+\(LISTEN\)$/i, '');
  const at = trimmed.lastIndexOf(':');
  if (at < 0) return null;

  const port = Number.parseInt(trimmed.slice(at + 1), 10);

  return port >= 1 && port <= 65535
    ? {address: trimmed.slice(0, at) || '*', port}
    : null;
}

/** A process can bind the same port on both IPv4 and IPv6; keep one row per pid/port. */
function dedupeByPidAndPort(listeners: RawListener[]): RawListener[] {
  const seen = new Set<string>();

  return listeners.filter(l => {
    const key = `${l.pid}:${l.port}`;
    if (seen.has(key)) return false;
    seen.add(key);

    return true;
  });
}

/** Parses `lsof -a -p <pids> -d cwd -Fn`'s `p`id/`n`ame pairs into each pid's working directory. */
function parseLsofCwd(output: string): Map<number, string> {
  const result = new Map<number, string>();
  let pid: number | undefined;

  for (const line of output.split('\n')) {
    const tag = line[0];
    const value = line.slice(1);
    if (tag === 'p') pid = Number.parseInt(value, 10);
    else if (tag === 'n' && pid !== undefined) result.set(pid, value);
  }

  return result;
}

/** Parses `ps -p <pids> -o pid=,command=` into each pid's full command line. */
function parsePsCommands(output: string): Map<number, string> {
  const result = new Map<number, string>();

  for (const line of output.split('\n')) {
    const [, pid, command] = line.match(/^\s*(\d+)\s+(.+)$/) ?? [];
    if (pid && command) result.set(Number.parseInt(pid, 10), command.trim());
  }

  return result;
}

/**
 * Parses PowerShell `Get-NetTCPConnection` + `Win32_Process` JSON output into listening ports.
 * Accepts either a single object (PowerShell's `ConvertTo-Json` unwraps 1-element arrays) or an array.
 */
export function parseWindowsListeners(
  output: string,
  folders: readonly string[],
): ListeningPort[] {
  const trimmed = output.trim();
  if (!trimmed) return [];

  let parsed: unknown;

  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }

  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const seen = new Set<string>();
  const out: ListeningPort[] = [];

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    const pid = Number(r.pid);
    const port = Number(r.port);

    if (
      !Number.isInteger(pid) ||
      pid <= 0 ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535
    ) {
      continue;
    }

    const key = `${pid}:${port}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const address =
      typeof r.address === 'string' && r.address
        ? r.address === '0.0.0.0' || r.address === '::'
          ? '*'
          : r.address
        : '*';

    const processName =
      typeof r.name === 'string' && r.name
        ? r.name.replace(/\.exe$/i, '')
        : null;

    const command =
      typeof r.command === 'string' && r.command ? r.command : null;

    const ownedByPlace = isCommandOwnedByPlace(command, folders);

    out.push({
      port,
      pid,
      processName,
      command,
      ownedByPlace,
      bindAddress: address,
      protocol: 'TCP',
    });
  }

  return out;
}

function splitCommandLineArgs(command: string): string[] {
  const args: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;

    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }

    if (!inQuotes && /\s/.test(ch)) {
      if (current) {
        args.push(current);
        current = '';
      }

      continue;
    }

    current += ch;
  }

  if (current) args.push(current);

  return args;
}

const SCRIPT_RUNNERS = new Set([
  'node',
  'bun',
  'deno',
  'python',
  'python3',
  'py',
  'ruby',
  'php',
  'tsx',
  'ts-node',
  'pwsh',
  'powershell',
  'java',
  'dotnet',
]);

const FLAGS_WITH_VALUE = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '--env-file',
  '--env-file-if-exists',
  '--conditions',
  '-C',
  '--config',
  '-c',
  '-e',
  '--eval',
  '-p',
  '--print',
  '-m',
  '-I',
  '-f',
  '-file',
  '-command',
  '-cp',
  '-classpath',
  '-jar',
]);

function extractEntryScript(tokens: readonly string[]): string | null {
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === '--') return tokens[i + 1] ?? null;

    if (token.startsWith('-')) {
      if (!token.includes('=') && FLAGS_WITH_VALUE.has(token.toLowerCase())) {
        // -f / -file / -jar directly point at the executed script/jar.
        const lower = token.toLowerCase();

        if (lower === '-f' || lower === '-file' || lower === '-jar') {
          return tokens[i + 1] ?? null;
        }

        i++;
      }

      continue;
    }

    return token;
  }

  return null;
}

/** Matches a process command line against checkout folders (used on Windows where CWD isn't exposed by Win32_Process). */
export function isCommandOwnedByPlace(
  command: string | null,
  folders: readonly string[],
): boolean {
  if (!command) return false;

  const norm = (p: string) =>
    p.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();

  const roots = folders.map(norm).filter(Boolean);
  if (roots.length === 0) return false;

  const matchesRoot = (p: string | null): boolean => {
    if (!p) return false;
    const candidate = norm(p);

    return roots.some(
      root => candidate === root || candidate.startsWith(`${root}/`),
    );
  };

  const tokens = splitCommandLineArgs(command);
  const exe = tokens[0] ?? null;
  if (!exe) return false;

  if (matchesRoot(exe)) return true;

  const exeName = norm(exe)
    .split('/')
    .pop()
    ?.replace(/\.exe$/i, '');

  if (!exeName || !SCRIPT_RUNNERS.has(exeName)) return false;

  return matchesRoot(extractEntryScript(tokens));
}

/** Whether a process's working directory is one of the checkout's folders, or sits inside one of them. */
export function isOwnedByPlace(
  cwd: string | null,
  folders: readonly string[],
  caseInsensitive = process.platform === 'win32',
): boolean {
  if (!cwd) return false;

  const norm = (p: string) => {
    const s = p.replaceAll('\\', '/').replace(/\/+$/, '');

    return caseInsensitive ? s.toLowerCase() : s;
  };

  const dir = norm(cwd);

  return folders.some(folder => {
    const root = norm(folder);

    return dir === root || dir.startsWith(`${root}/`);
  });
}

/** Whether `pid`/`port` is still in `ports` and owned by the place: the only processes Stop may signal. */
export function authorizedToStop(
  ports: readonly ListeningPort[],
  pid: number,
  port: number,
): boolean {
  return ports.some(p => p.pid === pid && p.port === port && p.ownedByPlace);
}

async function run(cmd: string, args: string[]): Promise<string> {
  try {
    return (await execFileAsync(cmd, args, {timeout: 5000, windowsHide: true}))
      .stdout;
  } catch (error) {
    // lsof/ps exit non-zero when nothing matches their filter; that's an empty list, not a failure.
    if (error && typeof error === 'object' && 'stdout' in error)
      return String((error as {stdout?: string}).stdout ?? '');
    throw error;
  }
}

const WIN_PORTS_PS =
  '$procs = @{}; Get-CimInstance Win32_Process | ForEach-Object { $procs[$_.ProcessId] = $_ }; ' +
  'Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | ForEach-Object { ' +
  '$p = $procs[$_.OwningProcess]; ' +
  '[PSCustomObject]@{ pid = $_.OwningProcess; port = $_.LocalPort; address = $_.LocalAddress; name = if ($p) { $p.Name } else { $null }; command = if ($p) { $p.CommandLine } else { $null } } ' +
  '} | ConvertTo-Json -Compress';

async function scanWindows(roots: readonly string[]): Promise<ListeningPort[]> {
  const out = await run('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    WIN_PORTS_PS,
  ]);

  return parseWindowsListeners(out, roots);
}

type PortsHandlers = Pick<Handlers, 'listPorts' | 'stopPort'>;

export function portsHandlers(ctx: AppContext): PortsHandlers {
  const {store} = ctx;

  const folders = (place: Place) =>
    store.checkoutMounts(place).map(m => m.path);

  async function scan(place: Place): Promise<ListeningPort[]> {
    // lsof/Win32 paths: resolve symlinks so checkouts reached through symlinks/junctions still match.
    const roots = await Promise.all(
      folders(place).map(f => realpath(f).catch(() => f)),
    );

    if (process.platform === 'win32') return scanWindows(roots);

    const listeners = parseLsofListeners(
      await run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pcn']),
    );

    const pids = [...new Set(listeners.map(l => l.pid))];
    // shortcut: no caching across polls; fine at a few-second interval with a handful of listeners.
    const [cwdByPid, commandByPid] = pids.length
      ? await Promise.all([
          parseLsofCwd(
            await run('lsof', ['-a', '-p', pids.join(','), '-d', 'cwd', '-Fn']),
          ),
          parsePsCommands(
            await run('ps', ['-p', pids.join(','), '-o', 'pid=,command=']),
          ),
        ])
      : [new Map<number, string>(), new Map<number, string>()];

    return listeners.map(l => ({
      port: l.port,
      pid: l.pid,
      processName: l.processName,
      command: commandByPid.get(l.pid) ?? null,
      ownedByPlace: isOwnedByPlace(cwdByPid.get(l.pid) ?? null, roots),
      bindAddress: l.address,
      protocol: 'TCP' as const,
    }));
  }

  return {
    async listPorts(place) {
      return scan(place);
    },

    async stopPort(place, {pid, port}: StopPortInput) {
      if (pid === process.pid) return false;
      const ports = await scan(place);
      if (!authorizedToStop(ports, pid, port)) return false;

      try {
        osPlatform.killProcessTree(pid, 'SIGTERM');
      } catch (error) {
        // Already gone: Stop succeeded.
        if ((error as NodeJS.ErrnoException)?.code !== 'ESRCH') throw error;
      }

      return true;
    },
  };
}
