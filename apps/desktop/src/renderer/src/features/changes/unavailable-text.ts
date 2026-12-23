import type {ChecksUnavailable} from '@n8n-werk/protocol/host-api/checks';

/** What the PR and checks views say when they can't ask GitHub, by why. */
export const UNAVAILABLE_TEXT: Record<
  ChecksUnavailable,
  {title: string; detail: string}
> = {
  'no-repo': {
    title: 'No repository',
    detail: "None of this checkout's folders is a git repository.",
  },
  cloud: {
    title: 'Not on this computer',
    detail:
      "Pull request details aren't available for a checkout on the workspace's cloud machine yet.",
  },
  'no-gh': {
    title: 'GitHub CLI not found',
    detail:
      'Install the `gh` command to see this branch’s pull request, checks, and review threads.',
  },
  'no-auth': {
    title: 'Not signed in',
    detail: 'Run `gh auth login` in a terminal, then come back to this tab.',
  },
  'not-github': {
    title: 'Not a GitHub repository',
    detail: "This repository's remote isn't on github.com.",
  },
  'default-branch': {
    title: 'On the default branch',
    detail: 'Switch to a feature branch before creating a pull request.',
  },
  'detached-head': {
    title: 'Detached HEAD',
    detail: 'Check out a branch to view or create a pull request.',
  },
};
