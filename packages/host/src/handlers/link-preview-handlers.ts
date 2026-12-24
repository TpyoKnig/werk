import type {AppContext} from '../app-context';
import type {Handlers} from '../dispatcher';
import {ghCliToken, githubResolverWith} from '../link-previews/github';
import {linearResolver} from '../link-previews/linear';
import {LinkPreviewService} from '../link-previews/link-preview-service';

export function linkPreviewHandlers(
  ctx: AppContext,
): Pick<Handlers, 'linkPreview'> {
  // Without the managed MCP service (MCP overridden or off) only GitHub's own sign-in can fill a card.
  const service = ctx.mcpService;

  const previews = new LinkPreviewService(() => service, {
    linear: linearResolver,
    // The GitHub CLI's sign-in on this machine, else the one the account synced from it, as on a cloud server where
    // there's no `gh`; the PR panel signs in the same ways.
    github: githubResolverWith({
      token: async () =>
        (await ghCliToken()) ?? ctx.cloud.gitToken('github.com'),
    }),
  });

  return {
    linkPreview: url => previews.get(url),
  };
}
