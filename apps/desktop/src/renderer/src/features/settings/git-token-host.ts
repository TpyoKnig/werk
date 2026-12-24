import type {SettingsUpdate} from '@n8n-werk/protocol/host-api/inputs';

/**
 * The host shown beside the git token: what's typed, else the saved one. A new token never takes over the host of the
 * one it replaces, so while one is being entered the saved host isn't shown for it, and left empty it's GitHub's.
 */
export function shownTokenHost(
  typed: string | undefined,
  saved: string | undefined,
  newToken: boolean,
): string {
  return typed ?? (newToken ? undefined : saved) ?? '';
}

/** What saving or removing the git token sends: a new token goes with the host typed for it, and no other. */
export function gitTokenUpdate(
  token: string | null,
  typedHost: string | undefined,
): SettingsUpdate {
  return token === null || typedHost === undefined
    ? {gitToken: token}
    : {gitToken: token, gitTokenHost: typedHost};
}
