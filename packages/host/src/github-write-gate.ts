import type {Middleware} from '@n8n-werk/core';
import type {McpSignInClient} from '@n8n-werk/protocol';

export interface GithubWriteGateDeps {
  /** Whether this thread belongs to a bot (botGate owns MCP permissions for bots). */
  isBot: () => boolean;
  /** Whether the MCP server for this call is GitHub's, identified from the live connection's provider when present. */
  isGithub: (server: string, client?: McpSignInClient) => boolean;
}

/**
 * Asks before every GitHub MCP call that isn't read-only, even under "auto" and "yolo": public issues and pull requests
 * are written by anyone, so text in them could steer the agent into pushing code or posting private code. The user's
 * own "always allow" rules still apply, since saved rules are checked after middleware.
 */
export function createGithubWriteGate(deps: GithubWriteGateDeps): Middleware {
  return {
    name: 'github-writes',
    gate(_call, gate) {
      if (
        gate?.decision !== 'allow' ||
        gate.readOnly ||
        gate.action.kind !== 'mcp' ||
        !deps.isGithub(gate.action.server, gate.action.client) ||
        deps.isBot()
      )
        return gate;

      return {...gate, decision: 'ask'};
    },
  };
}
