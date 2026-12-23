import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

import {withGitSlot} from '../git/git-host';

const run = promisify(execFile);

type GitCommand = (...args: string[]) => Promise<string>;

export function projectGit(
  cwd: string,
  location:
    | {GIT_DIR: string; GIT_WORK_TREE: string}
    | {GIT_CEILING_DIRECTORIES?: string},
  timeout: number,
  maxBuffer = 1024 * 1024,
): GitCommand {
  return async (...args: string[]) =>
    withGitSlot(async () => {
      const {stdout} = await run(
        'git',
        [
          '--no-pager',
          '--literal-pathspecs',
          '-c',
          'core.fsmonitor=false',
          '-c',
          'log.showSignature=false',
          ...args,
        ],
        {
          cwd,
          timeout,
          maxBuffer,
          env: {
            PATH: process.env.PATH,
            ...location,
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_OPTIONAL_LOCKS: '0',
            GIT_NO_LAZY_FETCH: '1',
            GIT_ALLOW_PROTOCOL: '',
            GIT_NO_REPLACE_OBJECTS: '1',
          },
        },
      );

      return stdout;
    });
}

// Both status and working-tree diffs can invoke filters even with --no-ext-diff.
export async function checkGitFilters(cmd: GitCommand): Promise<void> {
  const keys = await cmd('config', '--null', '--name-only', '--list');
  if (keys.split('\0').some(key => /^filter\..*\.(clean|process)$/is.test(key)))
    throw new Error();
}
