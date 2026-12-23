import {type CoreEvent, parseMcpToolName} from '@n8n-werk/protocol';
import {
  type BotActivity,
  type BotPace,
  MESSAGE_BOT,
} from '@n8n-werk/protocol/host-api/bots';

/** Looking around rather than doing: left out of what a bot did. */
const QUIET = new Set([
  'find_tools',
  'read_file',
  'list_files',
  'search',
  'read_history',
  'load_skill',
  'memory',
  'ask_user',
  'command_output',
]);

/** The app and action behind a call: a catalog call's target, an `mcp__server__tool` name, or a built-in tool. */
function target(
  tool: string,
  input: unknown,
): {app?: string; tool: string; to?: string} {
  const raw = (input ?? {}) as {
    namespace?: unknown;
    tool?: unknown;
    bot?: unknown;
  };

  if (tool === MESSAGE_BOT && typeof raw.bot === 'string')
    return {tool, to: raw.bot};
  if (
    tool === 'call_tool' &&
    typeof raw.namespace === 'string' &&
    typeof raw.tool === 'string'
  )
    return {app: raw.namespace, tool: raw.tool};
  const mcp = parseMcpToolName(tool);

  return mcp ? {app: mcp.server, tool: mcp.tool} : {tool};
}

/** What a bot did, newest first, from its conversation's events; at most `limit` entries. */
export function botActivity(
  events: readonly CoreEvent[],
  limit = 200,
): BotActivity[] {
  const out: BotActivity[] = [];
  const started = new Map<string, {app?: string; tool: string; to?: string}>();
  const asked = new Map<string, string>();
  const answers = new Map<string, boolean>();
  // The plain sentence an approval card showed, which reads better than the tool's own summary.
  const plain = new Map<string, string>();
  let at: number | undefined;
  let by: BotActivity['by'] = 'user';
  let from: string | undefined;

  for (const e of events) {
    switch (e.type) {
      case 'turn.started':
        at = e.at;

        // Work picked back up from another bot's answer is still for whoever, or whatever, started it.
        if (e.intent?.kind !== 'bot-reply' && e.intent?.kind !== 'task-reply') {
          by =
            e.intent?.kind === 'routine' || e.intent?.kind === 'trigger'
              ? e.intent.kind
              : 'user';

          from = e.intent?.kind === 'bot' ? e.intent.fromName : undefined;
        }

        break;
      case 'tool.started':
        if (e.input !== undefined)
          started.set(e.callId, target(e.tool, e.input));
        break;
      case 'approval.request':
        if (e.callId) {
          asked.set(e.requestId, e.callId);
          if (e.action.kind === 'mcp' && e.action.summary)
            plain.set(e.callId, e.action.summary.replace(/\?$/, ''));
        }

        break;

      case 'approval.resolved': {
        const callId = asked.get(e.requestId);
        // A card nobody answered, or one withdrawn because what asked ended first, wasn't refused.
        if (callId && !e.expired && !e.cancelled)
          answers.set(callId, e.approved);
        break;
      }

      case 'tool.finished': {
        const t = started.get(e.callId);
        if (!t || (!t.app && QUIET.has(t.tool))) break;
        // Hide run_script only when its trace is complete (strictly below MAX_SCRIPT_STEPS = 64)
        // and every recorded step is a quiet read/lookup tool.
        if (
          !t.app &&
          t.tool === 'run_script' &&
          e.scriptSteps?.length &&
          e.scriptSteps.length < 64 &&
          e.scriptSteps.every(s => QUIET.has(s.tool))
        )
          break;
        const answer = answers.get(e.callId);
        out.push({
          callId: e.callId,
          ...t,
          summary: plain.get(e.callId) ?? e.summary,
          ok: e.ok,
          ...(answer !== undefined && {
            asked: answer ? 'approved' : 'refused',
          }),
          ...(at !== undefined && {at}),
          by,
          ...(from && {from}),
        });

        break;
      }
    }
  }

  return out.reverse().slice(0, limit);
}

/**
 * How long a bot takes to answer the user, from its conversation's last `limit` turns the user started: routines and
 * other bots' messages are left out, as nobody sat waiting on them, and so are stopped turns. Null before any.
 */
export function botPace(
  events: readonly CoreEvent[],
  limit = 50,
): BotPace | null {
  const times: number[] = [];
  let byUser = false;

  for (const e of events) {
    if (e.type === 'turn.started') byUser = !e.intent;
    else if (
      e.type === 'turn.finished' &&
      byUser &&
      e.status === 'completed' &&
      e.durationMs !== undefined
    )
      times.push(e.durationMs);
  }

  const last = times.slice(-limit).toSorted((a, b) => a - b);
  if (last.length === 0) return null;
  const at = (q: number) =>
    last[Math.min(last.length - 1, Math.floor(q * last.length))]!;

  return {answers: last.length, medianMs: at(0.5), slowMs: at(0.9)};
}
