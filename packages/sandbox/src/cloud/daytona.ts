import {randomUUID} from 'node:crypto';

import {openDaytonaPty, type PtySocketFactory} from './daytona-pty.ts';
import {
  type BoxExecOptions,
  type BoxExecResult,
  type BoxLifecycleOptions,
  type CloudProgress,
  type CloudProvider,
  notFound,
  SandboxError,
  shq,
  STREAMED_OUTPUT_KEPT,
} from './provider.ts';
import type {CloudProviderDescriptor} from './registry.ts';

export interface DaytonaOptions {
  apiKey: string;
  /** https://app.daytona.io/api by default. */
  apiUrl?: string;
  /** Daytona snapshot to create boxes from; `daytona-medium` (2 vCPU, 4 GiB RAM, 8 GiB disk) by default. */
  snapshot?: string;
  /** Minutes without activity before Daytona stops a box (15 by default). */
  autoStopMinutes?: number;
  /** Minutes stopped before Daytona archives a box (1 day by default). */
  autoArchiveMinutes?: number;
  /** Minutes archived before Daytona deletes a box (5 days by default). */
  autoDeleteMinutes?: number;
  fetch?: typeof fetch;
  /** Opens the sockets terminals talk over; Node's WebSocket by default. */
  socket?: PtySocketFactory;
  /** Override poll interval (ms) for waiting on state & toolbox readiness (primarily for tests). */
  pollIntervalMs?: number;
  /** Override readiness timeout (ms) when waiting for the toolbox proxy to become reachable (primarily for tests). */
  toolboxReadyTimeoutMs?: number;
}

/**
 * Recognises Daytona-specific "box is stopped / still booting / container IP not yet assigned" errors,
 * which Daytona's toolbox proxy returns as HTTP 400 (`SANDBOX_NOT_RUNNING`, `failed to resolve container IP`, etc.).
 */
export function isDaytonaBoxStoppedError(err: unknown): boolean {
  if (!(err instanceof SandboxError)) return false;
  if (err.unauthorized || err.status === 404) return false;
  if (err.status === 502 || err.status === 503 || err.status === 504)
    return true;

  if (err.status === 400) {
    return /SANDBOX_NOT_RUNNING|not[_ ]running|failed to resolve container ip|is the sandbox started|sandbox is (stopped|stopping|archived|archiving|starting)/i.test(
      err.message,
    );
  }

  return false;
}

/** Provider descriptor for registering Daytona in a `CloudProviderRegistry`. */
export const daytonaProvider: CloudProviderDescriptor<DaytonaOptions> = {
  kind: 'daytona',
  label: 'Daytona',
  create: opts => daytona(opts),
};

interface SandboxDto {
  id: string;
  state?: string;
  toolboxProxyUrl?: string;
  errorReason?: string;
}

const DEFAULT_URL = 'https://app.daytona.io/api';
const SNAPSHOT_BY_SIZE = {
  small: 'daytona-small',
  medium: 'daytona-medium',
  large: 'daytona-large',
} as const;

const DEFAULT_SNAPSHOT = SNAPSHOT_BY_SIZE.medium;
const WORKDIR = '/home/daytona/workspace';

/** Shared package-manager caches outside worktrees so multiple worktrees share one store instead of exhausting disk. */
const SHARED_CACHE_SETUP = [
  'mkdir -p "$HOME/.cache/pnpm-store" "$HOME/.cache/npm" "$HOME/.cache/uv"',
  'for rc in "$HOME/.zshenv" "$HOME/.profile"; do grep -q "PNPM_STORE_DIR" "$rc" 2>/dev/null || printf \'\\nexport PNPM_STORE_DIR="$HOME/.cache/pnpm-store"\\nexport npm_config_cache="$HOME/.cache/npm"\\nexport UV_CACHE_DIR="$HOME/.cache/uv"\\n\' >> "$rc"; done',
].join(' && ');

const ZSH_SETUP_SCRIPT = [
  'SUDO=""; if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then SUDO=sudo; fi',
  'if ! command -v zsh >/dev/null 2>&1; then $SUDO apt-get update -qq && $SUDO apt-get install -y -qq --no-install-recommends zsh && $SUDO rm -rf /var/lib/apt/lists/*; fi',
  'if [ ! -d "$HOME/.oh-my-zsh" ]; then git clone --depth=1 https://github.com/ohmyzsh/ohmyzsh.git "$HOME/.oh-my-zsh"; fi',
  'if [ -d "$HOME/.oh-my-zsh" ] && ! grep -q "oh-my-zsh.sh" "$HOME/.zshrc" 2>/dev/null; then printf \'\\nexport ZSH="$HOME/.oh-my-zsh"\\nDISABLE_AUTO_UPDATE=true\\nZSH_THEME="robbyrussell"\\nplugins=(git)\\nsource "$ZSH/oh-my-zsh.sh"\\n\' >> "$HOME/.zshrc"; fi',
  'ZSH_BIN="$(command -v zsh)"',
  '($SUDO chsh -s "$ZSH_BIN" "$(whoami)" 2>/dev/null || chsh -s "$ZSH_BIN" 2>/dev/null || true)',
  'printf \'%s\\n\' "$ZSH_BIN"',
].join(' && ');

/**
 * Daytona as a cloud sandbox provider, over its REST API (the SDK pulls in far more than these few calls need). The
 * control plane makes, starts and stops boxes; each box's toolbox runs commands and moves files.
 */
export function daytona(opts: DaytonaOptions): CloudProvider {
  const api = (opts.apiUrl || DEFAULT_URL).replace(/\/+$/, '');
  const doFetch = opts.fetch ?? fetch;
  const pollIntervalMs = opts.pollIntervalMs ?? 1000;
  const toolboxReadyTimeoutMs = opts.toolboxReadyTimeoutMs ?? 30_000;
  const toolboxes = new Map<string, string>();
  const headers = {
    Authorization: `Bearer ${opts.apiKey}`,
    'X-Daytona-Source': 'rokura',
  };

  async function call(
    url: string,
    init: RequestInit & {timeoutMs?: number} = {},
  ): Promise<Response> {
    const res = await doFetch(url, {
      ...init,
      headers: {...headers, ...init.headers},
      signal: AbortSignal.timeout(init.timeoutMs ?? 60_000),
    });

    if (!res.ok && res.status !== 404) {
      const body = await res.text().catch(() => '');
      if (res.status === 401 || res.status === 403)
        throw new SandboxError(
          "Daytona didn't accept the saved API key. Check it in Settings → Cloud.",
          res.status,
        );

      throw new SandboxError(
        `Cloud sandbox request failed (${res.status}): ${body.slice(0, 300) || res.statusText}`,
        res.status,
      );
    }

    return res;
  }

  async function json<T>(url: string, init?: RequestInit): Promise<T> {
    const res = await call(url, init);
    if (res.status === 404) throw notFound(url);

    return (await res.json()) as T;
  }

  async function waitFor(
    id: string,
    state: string,
    onProgress?: (progress: CloudProgress) => void,
    stage: 'waking' | 'creating' = 'waking',
  ): Promise<SandboxDto> {
    const deadline = Date.now() + 180_000;

    for (;;) {
      const dto = await json<SandboxDto>(`${api}/sandbox/${id}`);
      if (dto.state === state) return dto;
      if (dto.state === 'error' || dto.state === 'build_failed')
        throw new Error(
          `Cloud sandbox failed to start: ${dto.errorReason ?? dto.state}`,
        );
      if (Date.now() > deadline)
        throw new Error(`Cloud sandbox didn't reach "${state}" in time.`);

      if (dto.state) {
        onProgress?.({
          stage,
          message:
            stage === 'creating'
              ? 'Starting cloud sandbox…'
              : 'Waking cloud sandbox…',
          detail: `Sandbox state: ${dto.state}`,
        });
      }

      await new Promise(r => setTimeout(r, pollIntervalMs));
    }
  }

  /**
   * Waits until Daytona's toolbox proxy can actually resolve the container IP and answer requests.
   * Daytona's control plane reports `state: 'started'` before the container's network/toolbox is routable,
   * which otherwise surfaces as HTTP 400 `SANDBOX_NOT_RUNNING` / `failed to resolve container IP`.
   */
  async function waitForToolbox(
    id: string,
    onProgress?: (progress: CloudProgress) => void,
  ): Promise<void> {
    const deadline = Date.now() + toolboxReadyTimeoutMs;
    let attempt = 0;

    for (;;) {
      attempt += 1;

      try {
        const res = await toolboxCall(id, `/files/info${q('/')}`, {
          timeoutMs: 10_000,
        });

        // 200 or 404 both prove the toolbox daemon is reachable and answering.
        if (res.ok || res.status === 404) return;
      } catch (err) {
        if (!isDaytonaBoxStoppedError(err)) throw err;
        if (Date.now() >= deadline) throw err;
        onProgress?.({
          stage: 'connecting',
          message: 'Connecting to cloud sandbox…',
          detail:
            attempt === 1
              ? 'Waiting for sandbox network'
              : `Waiting for sandbox network (attempt ${attempt})`,
        });

        await new Promise(r => setTimeout(r, pollIntervalMs));
      }
    }
  }

  async function toolbox(id: string): Promise<string> {
    const known = toolboxes.get(id);
    if (known) return known;
    const dto = await json<SandboxDto>(`${api}/sandbox/${id}`);
    const proxy =
      dto.toolboxProxyUrl ??
      (await json<{url: string}>(`${api}/sandbox/${id}/toolbox-proxy-url`)).url;

    const base = `${proxy.replace(/\/+$/, '')}/${id}`;
    toolboxes.set(id, base);

    return base;
  }

  async function toolboxCall(
    id: string,
    path: string,
    init: RequestInit & {timeoutMs?: number} = {},
  ): Promise<Response> {
    const base = await toolbox(id);

    try {
      return await call(`${base}${path}`, init);
    } catch (err) {
      if (
        !(err instanceof SandboxError) ||
        (!err.unauthorized && err.status !== 404)
      ) {
        toolboxes.delete(id);
      }

      throw err;
    }
  }

  async function toolboxJson<T>(
    id: string,
    path: string,
    init?: RequestInit & {timeoutMs?: number},
  ): Promise<T> {
    const res = await toolboxCall(id, path, init);
    if (res.status === 404) throw notFound(path);

    return (await res.json()) as T;
  }

  const q = (abs: string) => `?path=${encodeURIComponent(abs)}`;

  async function execRaw(
    id: string,
    command: string,
    cwd?: string,
    env?: Record<string, string>,
    timeoutMs = 120_000,
  ) {
    return toolboxJson<{exitCode?: number; code?: number; result?: string}>(
      id,
      '/process/execute',
      {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          command,
          cwd,
          envs: env && Object.keys(env).length ? env : undefined,
          timeout: Math.ceil(timeoutMs / 1000),
        }),
        timeoutMs: timeoutMs + 15_000,
      },
    );
  }

  const zshPaths = new Map<string, string>();

  async function ensureZsh(id: string): Promise<string | undefined> {
    const cached = zshPaths.get(id);
    if (cached) return cached;

    try {
      const res = await execRaw(id, `sh -c ${shq(ZSH_SETUP_SCRIPT)}`);
      const code = res.exitCode ?? res.code ?? 0;

      if (code !== 0) {
        console.warn(
          `Couldn't set up zsh in cloud sandbox ${id} (exit ${code}):`,
          res.result?.slice(-300) ?? '',
        );

        return undefined;
      }

      const lastLine = res.result?.trim().split(/\r?\n/).pop()?.trim();
      const zsh = lastLine?.startsWith('/') ? lastLine : '/bin/zsh';
      zshPaths.set(id, zsh);

      return zsh;
    } catch (err) {
      console.warn(
        `Couldn't set up zsh in cloud sandbox ${id}:`,
        (err as Error).message,
      );

      return undefined;
    }
  }

  const MAX_POLL_ERRORS = 5;

  async function execStreaming(
    id: string,
    command: string,
    o: BoxExecOptions,
  ): Promise<BoxExecResult> {
    const sessionId = `loop-job-${randomUUID()}`;
    await toolboxCall(id, '/process/session', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({sessionId}),
    });

    const sessionPath = `/process/session/${encodeURIComponent(sessionId)}`;
    const cleanup = () =>
      toolboxCall(id, sessionPath, {
        method: 'DELETE',
      }).catch(() => undefined);

    const run = o.shell
      ? `if command -v ${shq(o.shell)} >/dev/null 2>&1; then ${shq(o.shell)} -c ${shq(command)}; else sh -c ${shq(command)}; fi`
      : command;

    const parts: string[] = [];
    if (o.cwd) parts.push(`cd ${shq(o.cwd)}`);
    const envEntries = o.env ? Object.entries(o.env) : [];

    if (envEntries.length > 0) {
      parts.push(
        `export ${envEntries.map(([k, v]) => `${k}=${shq(v)}`).join(' ')}`,
      );
    }

    const fullCommand =
      parts.length > 0 ? `${parts.join(' && ')} && ${run}` : run;

    let cmdId: string;

    try {
      const started = await toolboxJson<{cmdId: string}>(
        id,
        `${sessionPath}/exec`,
        {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            command: fullCommand,
            runAsync: true,
          }),
        },
      );

      cmdId = started.cmdId;
    } catch (err) {
      await cleanup();
      throw err;
    }

    const maxOutput = o.maxOutputBytes ?? STREAMED_OUTPUT_KEPT;
    let stdout = '';
    let seen = 0;
    let timedOut = false;
    let aborted = false;
    let consecutiveErrors = 0;
    let lastError: unknown;
    const deadline =
      o.timeoutMs && o.timeoutMs > 0 ? Date.now() + o.timeoutMs : 0;

    const cmdPath = `${sessionPath}/command/${encodeURIComponent(cmdId)}`;

    const appendStdout = (delta: string) => {
      if (!delta) return;
      stdout += delta;

      if (maxOutput > 0 && stdout.length > maxOutput) {
        stdout = stdout.slice(stdout.length - maxOutput);
      }

      o.onChunk?.(delta);
    };

    const readLogs = async (): Promise<boolean> => {
      try {
        const logRes = await toolboxCall(id, `${cmdPath}/logs`);

        if (logRes.ok) {
          const text = await logRes.text();

          if (text.length > seen) {
            const delta = text.slice(seen);
            seen = text.length;
            appendStdout(delta);
          }

          return true;
        }

        return false;
      } catch (err) {
        lastError = err;

        return false;
      }
    };

    try {
      while (true) {
        if (o.signal?.aborted) {
          aborted = true;
          break;
        }

        if (deadline && Date.now() >= deadline) {
          timedOut = true;
          break;
        }

        const logsOk = await readLogs();

        let status: {exitCode?: number} | undefined;

        try {
          status = await toolboxJson<{exitCode?: number}>(id, cmdPath);
        } catch (err) {
          lastError = err;
        }

        if (status) {
          if (typeof status.exitCode === 'number') {
            await readLogs();

            return {exitCode: status.exitCode, stdout, stderr: ''};
          }

          if (logsOk) {
            consecutiveErrors = 0;
          } else {
            consecutiveErrors += 1;

            if (consecutiveErrors >= MAX_POLL_ERRORS) {
              throw lastError instanceof Error
                ? lastError
                : new Error('Cloud sandbox command log polling failed.');
            }
          }
        } else {
          consecutiveErrors += 1;

          if (consecutiveErrors >= MAX_POLL_ERRORS) {
            throw lastError instanceof Error
              ? lastError
              : new Error('Cloud sandbox command polling failed repeatedly.');
          }
        }

        await new Promise(r => setTimeout(r, 250));
      }

      return {
        exitCode: 137,
        stdout,
        stderr: '',
        timedOut: timedOut && !aborted,
      };
    } finally {
      await cleanup();
    }
  }

  return {
    name: 'daytona',
    longRunning: true,
    workdir: WORKDIR,
    isBoxStoppedError: isDaytonaBoxStoppedError,

    async create({labels, size, onProgress}) {
      onProgress?.({
        stage: 'creating',
        message: 'Creating cloud sandbox…',
      });

      const snapshot =
        (size ? SNAPSHOT_BY_SIZE[size] : undefined) ??
        opts.snapshot ??
        DEFAULT_SNAPSHOT;

      const dto = await json<SandboxDto>(`${api}/sandbox`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          snapshot,
          labels: {...labels, app: 'rokura'},
          autoStopInterval: opts.autoStopMinutes ?? 15,
          autoArchiveInterval: opts.autoArchiveMinutes ?? 24 * 60,
          autoDeleteInterval: opts.autoDeleteMinutes ?? 5 * 24 * 60,
        }),
      });

      const started = await waitFor(dto.id, 'started', onProgress, 'creating');

      if (started.toolboxProxyUrl) {
        toolboxes.set(
          dto.id,
          `${started.toolboxProxyUrl.replace(/\/+$/, '')}/${dto.id}`,
        );
      }

      onProgress?.({
        stage: 'connecting',
        message: 'Connecting to cloud sandbox…',
      });

      await waitForToolbox(dto.id, onProgress);

      onProgress?.({
        stage: 'configuring',
        message: 'Preparing sandbox environment…',
      });

      await execRaw(
        dto.id,
        `mkdir -p ${shq(WORKDIR)} && sh -c ${shq(SHARED_CACHE_SETUP)}`,
      );

      await ensureZsh(dto.id);

      return dto.id;
    },

    async start(id, lifecycle?: BoxLifecycleOptions) {
      const onProgress = lifecycle?.onProgress;
      const dto = await json<SandboxDto>(`${api}/sandbox/${id}`);

      if (dto.state === 'started') {
        if (dto.toolboxProxyUrl) {
          const nextBase = `${dto.toolboxProxyUrl.replace(/\/+$/, '')}/${id}`;
          if (toolboxes.get(id) !== nextBase) toolboxes.set(id, nextBase);
        } else {
          toolboxes.delete(id);
        }

        // Control plane may say 'started' while the container IP / toolbox is still coming up or stale.
        try {
          await waitForToolbox(id, onProgress);

          return;
        } catch (err) {
          if (!isDaytonaBoxStoppedError(err)) throw err;
          // If the toolbox still says SANDBOX_NOT_RUNNING after waiting, fall through to POST /start.
        }
      }

      onProgress?.({
        stage: 'waking',
        message: 'Waking cloud sandbox…',
      });

      await call(`${api}/sandbox/${id}/start`, {method: 'POST'});
      toolboxes.delete(id);
      const started = await waitFor(id, 'started', onProgress, 'waking');

      if (started.toolboxProxyUrl) {
        toolboxes.set(
          id,
          `${started.toolboxProxyUrl.replace(/\/+$/, '')}/${id}`,
        );
      }

      onProgress?.({
        stage: 'connecting',
        message: 'Connecting to cloud sandbox…',
      });

      await waitForToolbox(id, onProgress);
    },

    async stop(id) {
      toolboxes.delete(id);
      await call(`${api}/sandbox/${id}/stop`, {method: 'POST'});
    },

    async previewUrl(id, port) {
      const link = await json<{url: string; token?: string}>(
        `${api}/sandbox/${id}/ports/${port}/preview-url`,
      );

      // A private sandbox's link needs its token; Daytona takes it as a query parameter too.
      return link.token
        ? `${link.url}${link.url.includes('?') ? '&' : '?'}DAYTONA_SANDBOX_AUTH_KEY=${encodeURIComponent(link.token)}`
        : link.url;
    },

    async delete(id) {
      toolboxes.delete(id);
      zshPaths.delete(id);
      await call(`${api}/sandbox/${id}`, {method: 'DELETE'});
    },

    async exec(id, command, o = {}): Promise<BoxExecResult> {
      if (o.timeoutMs === 0 || o.onChunk || o.signal) {
        return execStreaming(id, command, o);
      }

      // The toolbox gives stdout and stderr as one; stderr goes to a file and comes back after a marker.
      const marker = `__loop_stderr_${randomUUID()}__`;
      const err = `/tmp/${marker}`;
      const run = o.shell
        ? `if command -v ${shq(o.shell)} >/dev/null 2>&1; then ${shq(o.shell)} -c ${shq(command)}; else sh -c ${shq(command)}; fi`
        : command;

      const script = `{ ${run}\n} 2>${err}; c=$?; printf '\\n${marker}\\n'; cat ${err}; rm -f ${err}; exit $c`;
      let res: Awaited<ReturnType<typeof execRaw>>;

      try {
        res = await execRaw(
          id,
          `sh -c ${shq(script)}`,
          o.cwd,
          o.env,
          o.timeoutMs,
        );
      } catch (e) {
        if (/time(d)?out|\((408|504)\)/i.test((e as Error).message))
          return {exitCode: 137, stdout: '', stderr: '', timedOut: true};
        throw e;
      }

      const out = res.result ?? '';
      const cut = out.lastIndexOf(`\n${marker}\n`);

      return {
        exitCode: res.exitCode ?? res.code ?? 0,
        stdout: cut === -1 ? out : out.slice(0, cut),
        stderr: cut === -1 ? '' : out.slice(cut + marker.length + 2),
      };
    },

    async readFile(id, abs) {
      const res = await toolboxCall(id, `/files/download${q(abs)}`);
      if (res.status === 404) throw notFound(abs);

      return res.text();
    },

    async readBytes(id, abs) {
      const res = await toolboxCall(id, `/files/download${q(abs)}`);
      if (res.status === 404) throw notFound(abs);

      return new Uint8Array(await res.arrayBuffer());
    },

    async writeFile(id, abs, data) {
      const dir = abs.slice(0, abs.lastIndexOf('/')) || '/';
      await execRaw(id, `mkdir -p ${shq(dir)}`);
      const form = new FormData();
      form.append('file', new Blob([data]), abs.split('/').pop());
      await toolboxCall(id, `/files/upload-v2${q(abs)}`, {
        method: 'POST',
        body: form,
      });
    },

    async list(id, abs) {
      const res = await toolboxCall(id, `/files${q(abs)}`);
      if (res.status === 404) throw notFound(abs);
      const entries = (await res.json()) as {name: string; isDir: boolean}[];

      return entries.map(e => ({name: e.name, dir: e.isDir}));
    },

    async stat(id, abs) {
      // A missing path is a 404 on some toolbox versions and a 400 on others,
      // but never swallow a stopped/unreachable sandbox 400 (e.g. SANDBOX_NOT_RUNNING).
      const res = await toolboxCall(id, `/files/info${q(abs)}`).catch(
        (err: Error) => {
          if (isDaytonaBoxStoppedError(err)) throw err;
          if (/\(400\)/.test(err.message)) return undefined;
          throw err;
        },
      );

      if (!res || res.status === 404) return undefined;
      const info = (await res.json()) as {size: number; modTime?: string};

      return {size: info.size, mtimeMs: Date.parse(info.modTime ?? '') || 0};
    },

    async openPty(id, o) {
      const zsh = await ensureZsh(id);
      const base = await toolbox(id);
      const env = zsh ? {SHELL: zsh, ...o.env} : o.env;

      return openDaytonaPty(
        base,
        headers,
        env ? {...o, env} : o,
        (path, init) => toolboxCall(id, path, init),
        opts.socket,
      );
    },
  };
}
