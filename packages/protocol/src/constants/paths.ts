/**
 * Shared folder names n8n Werk uses in the user's home directory and inside workspaces.
 */

/** Hidden directory name for n8n Werk user-wide config (`~/.n8n-werk`) and workspace state (`.n8n-werk`). */
export const APP_DATA_DIR = '.n8n-werk';

/** Legacy hidden directory name kept for existing n8n Loop users (`~/.n8n-loop` and `.n8n-loop`). */
export const LEGACY_APP_DATA_DIR = '.n8n-loop';

/** The user-wide folder from before n8n Loop (`~/.rokura`), still read when neither newer one exists. */
export const ROKURA_APP_DATA_DIR = '.rokura';

/** Files and folders that distinguish an existing profile from an empty Electron cache. */
export const APP_STATE_MARKERS = [
  'workspace.json',
  'database',
  'database.sqlite',
  'settings.json',
  'auth.json',
  'account-session.json',
  'cli-session.json',
  'terminal-config.json',
  'threads',
  'worktrees',
  'memory',
  'skills',
  'bots',
] as const;

/**
 * What in a host's data folder holds secrets: every API key and OAuth token (`auth.json`, or the database once the data
 * moved there), mod secrets, the account sessions, and the MCP server configs, whose headers and env keep pasted tokens
 * as they are (`~/.n8n-werk/mcp.json` is imported there). Agent commands and file tools may never read or write these.
 */
export const SECRET_DATA_ENTRIES = [
  'auth.json',
  'mod-secrets.json',
  'mcp/servers.json',
  'account-session.json',
  'cli-session.json',
  'database',
  'database.sqlite',
] as const;

/**
 * What in the user-wide folder (`~/.n8n-werk`) an agent must not touch: MCP OAuth tokens, MCP config with headers and
 * env, and which repository `.mcp.json` files the user trusts. That last one holds no secret, but an agent that could
 * write it would approve a `.mcp.json` of its own, and the host would start that server outside the sandbox.
 */
export const SECRET_HOME_ENTRIES = [
  'mcp-auth.json',
  'mcp.json',
  'trusted-mcp.json',
] as const;
