import type {AppContext} from '../app-context';
import {asRecord, asString, parseJsonLoose} from '../mcp-results';
import {mcpConnectionState} from '../todos/adapters';
import {parseIssueRef} from './issue-link';
import {parseIssue, parseStatuses} from './issue-service';
import {ticketDetail} from './ticket-plan';

/** Best-effort: only advance an unchanged issue through its team's explicit workflow. */
export async function advanceLinearIssue(
  ctx: Pick<AppContext, 'mcpService' | 'todos'>,
  id: string,
  target: 'started' | 'review',
): Promise<boolean> {
  const mcp = ctx.mcpService;
  // Same server the cache and issue service read through, so the write reaches the account that was read.
  const server = ctx.todos?.linearServer() ?? 'linear';
  if (
    !mcp ||
    parseIssueRef(id) !== id ||
    mcpConnectionState(mcp, server) !== 'connected'
  )
    return false;

  const read = async (tool: string, args: Record<string, unknown>) => {
    const result = await mcp.callToolRaw(server, tool, args);

    return result.ok && !result.needsAuth
      ? parseJsonLoose(result.text, result.structuredContent)
      : null;
  };

  const team = id.split('-')[0];

  const current = async () => {
    const raw = asRecord(await read('get_issue', {id, includeRelations: true}));
    const issue = parseIssue(raw, '');
    if (!raw || !issue || issue.id !== id || issue.team.key !== team) return;

    // The display parser defaults missing types to unstarted. Never use that fallback to authorize a write.
    const state = asRecord(raw.state) ?? asRecord(raw.status);
    const type = asString(state?.type) ?? asString(raw.statusType);
    const name = issue.status.name.toLowerCase();
    const detail = ticketDetail(issue, raw);
    if (
      (raw.statusType != null && raw.statusType !== type) ||
      (typeof raw.status === 'string' &&
        raw.status.trim().toLowerCase() !== name) ||
      detail.archived ||
      detail.completed ||
      detail.canceled ||
      !detail.blockers ||
      raw.archived ||
      raw.blocked ||
      ['blocked', 'unknown'].includes(name)
    )
      return;
    if (target === 'started') {
      if (detail.started || (type !== 'backlog' && type !== 'unstarted'))
        return;
    } else if (type !== 'started' || name !== 'in progress') return;

    return {
      name,
      type,
      blockers: detail.blockers,
      fingerprint: detail.fingerprint,
    };
  };

  try {
    const before = await current();
    if (!before || before.blockers.length > 25) return false;
    const statuses = parseStatuses(await read('list_issue_statuses', {team}));
    const named = (name: string) =>
      statuses.filter(s => s.name.toLowerCase() === name);

    const source = named(before.name);
    const destination = named(
      target === 'started' ? 'in progress' : 'in review',
    );

    if (
      source.length !== 1 ||
      source[0]?.type !== before.type ||
      destination.length !== 1 ||
      destination[0]?.type !== 'started'
    )
      return false;

    // Linear retains dependency links after the blocker closes.
    for (const blocker of before.blockers) {
      const issue = parseIssue(await read('get_issue', {id: blocker}), '');
      if (
        issue?.id !== blocker ||
        !['completed', 'canceled'].includes(issue.status.type)
      )
        return false;
    }

    // save_issue lacks a conditional write. Recheck after all other MCP calls, without retrying on conflict.
    const latest = await current();
    if (
      !latest ||
      latest.name !== before.name ||
      latest.type !== before.type ||
      latest.fingerprint !== before.fingerprint
    )
      return false;
    const saved = await mcp.callToolRaw(server, 'save_issue', {
      id,
      state: destination[0].name,
    });

    return saved.ok && !saved.needsAuth;
  } catch {
    return false;
  }
}
