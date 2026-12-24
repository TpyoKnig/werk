import {
  type ClaudeCliProblem,
  claudeCliProblemOf,
} from '@n8n-werk/protocol/host-api/claude-cli-problems';
import type {HostErrorInfo} from '@n8n-werk/protocol/host-api/errors';

export type {ClaudeCliProblem};

/** A Claude Code problem the setup card explains, read from the code the host sent with the error. */
export interface ClaudeCliIssue {
  problem: ClaudeCliProblem;
  /** What Claude Code printed, shown under "Details". */
  detail?: string;
}

/** The Claude Code problem behind a failed sign-in, or null for any other error (shown as it is). */
export function claudeCliIssue(
  info: HostErrorInfo | undefined,
  /** The card's steps are commands for this computer; a server's message says what to do there. */
  onThisComputer: boolean,
): ClaudeCliIssue | null {
  const problem = claudeCliProblemOf(info?.code);
  if (!problem || !onThisComputer) return null;

  return info?.detail ? {problem, detail: info.detail} : {problem};
}
