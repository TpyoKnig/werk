import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {posix} from 'node:path';
import {promisify} from 'node:util';

import {type GitHost, withGitSlot} from '../git/git-host';

const execFileAsync = promisify(execFile);

export interface WslExecResult {
  stdout: string;
  stderr: string;
}

export type WslRunner = (
  distro: string,
  args: readonly string[],
  opts?: {timeout?: number; maxBuffer?: number; env?: Record<string, string>},
) => Promise<WslExecResult>;

const defaultWslRunner: WslRunner = async (distro, args, opts = {}) => {
  const envPrefix =
    opts.env && Object.keys(opts.env).length > 0
      ? ['env', ...Object.entries(opts.env).map(([k, v]) => `${k}=${v}`)]
      : [];

  const {stdout, stderr} = await execFileAsync(
    'wsl.exe',
    ['-d', distro, '--', ...envPrefix, ...args],
    {
      encoding: 'utf8',
      timeout: opts.timeout,
      maxBuffer: opts.maxBuffer ?? 20 * 1024 * 1024,
      windowsHide: true,
    },
  );

  return {stdout, stderr};
};

/**
 * A `GitHost` that executes git and filesystem operations natively inside a WSL 2 distro via `wsl.exe`.
 * Keeps all git worktree metadata, file modes, and line endings inside Linux `ext4` with zero `\\wsl.localhost` overhead.
 */
export function wslGitHost(
  distro: string,
  run: WslRunner = defaultWslRunner,
): GitHost {
  const gitEnv = (
    args: readonly string[],
    env?: Record<string, string>,
  ): Record<string, string> | undefined => {
    const base = args.includes('core.untrackedCache=true')
      ? {...env}
      : {GIT_OPTIONAL_LOCKS: '0', ...env};

    return Object.keys(base).length > 0 ? base : undefined;
  };

  return {
    async git(cwd, args, env) {
      return withGitSlot(async () => {
        const {stdout} = await run(distro, ['git', '-C', cwd, ...args], {
          env: gitEnv(args, env),
          maxBuffer: 256 * 1024 * 1024,
        });

        return stdout.trim();
      });
    },

    async gitRaw(cwd, args, env) {
      return withGitSlot(async () => {
        try {
          const {stdout} = await run(distro, ['git', '-C', cwd, ...args], {
            env: gitEnv(args, env),
            maxBuffer: 20 * 1024 * 1024,
          });

          return stdout;
        } catch (err) {
          const e = err as {
            stderr?: string;
            stdout?: string;
            code?: number | string;
          };

          throw new Error(
            e.stderr?.trim() ||
              e.stdout?.trim() ||
              `wsl(${distro}) git ${args.slice(0, 2).join(' ')} failed (exit ${e.code ?? 'unknown'}).`,
          );
        }
      });
    },

    async exists(abs) {
      try {
        await run(distro, ['test', '-e', abs]);

        return true;
      } catch {
        return false;
      }
    },

    async realpath(abs) {
      try {
        const {stdout} = await run(distro, ['realpath', abs]);

        return stdout.trim() || abs;
      } catch {
        return abs;
      }
    },

    async mkdir(abs) {
      await run(distro, ['mkdir', '-p', abs]);
    },

    async readFile(abs) {
      const {stdout} = await run(distro, ['cat', abs]);

      return stdout;
    },

    async size(abs) {
      try {
        const {stdout} = await run(distro, ['stat', '-c', '%s', abs]);
        const n = Number(stdout.trim());

        return Number.isFinite(n) ? n : undefined;
      } catch {
        return undefined;
      }
    },

    tempPath: () => posix.join('/tmp', `n8n-werk-${randomUUID()}`),

    async writeFile(abs, data) {
      const b64 = Buffer.from(data, 'utf8').toString('base64');
      await run(distro, [
        'sh',
        '-c',
        'mkdir -p "$(dirname "$1")" && printf %s "$2" | base64 -d > "$1"',
        '--',
        abs,
        b64,
      ]);
    },

    async copyFile(from, to) {
      await run(distro, [
        'sh',
        '-c',
        'mkdir -p "$(dirname "$2")" && [ -e "$2" ] || cp -- "$1" "$2"',
        '--',
        from,
        to,
      ]);
    },

    async remove(abs) {
      await run(distro, ['rm', '-rf', '--', abs]);
    },
  };
}
