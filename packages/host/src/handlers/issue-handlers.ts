import type {AppContext} from '../app-context';
import type {Handlers} from '../dispatcher';
import {issueService, type IssueService} from '../issues/issue-service';
import {requireProjects} from '../issues/projects-flag';

type IssueHandlers = Pick<
  Handlers,
  | 'getProjectIssues'
  | 'setThreadIssue'
  | 'listRecentIssues'
  | 'groupLinearIssues'
>;

/** The Linear issue calls, forwarded to the issue service, which keeps its Linear reads cached across calls. */
export function issueHandlers(
  ctx: AppContext,
  s: IssueService = issueService(ctx),
): IssueHandlers {
  return {
    // Polled in the background every 65s by use-project-issues.ts; don't spam telemetry.
    getProjectIssues: s.getProjectIssues,
    setThreadIssue: (threadId, issue) => {
      const res = s.setThreadIssue(threadId, issue);
      ctx.telemetry?.track('linear_issue_used', {
        action: issue ? 'linked' : 'unlinked',
      });

      return res;
    },
    listRecentIssues: async (...args) => {
      const res = await s.listRecentIssues(...args);
      ctx.telemetry?.track('linear_issue_used', {action: 'list_recent'});

      return res;
    },
    groupLinearIssues(...args) {
      requireProjects(ctx);

      return s.groupLinearIssues(...args);
    },
  };
}
