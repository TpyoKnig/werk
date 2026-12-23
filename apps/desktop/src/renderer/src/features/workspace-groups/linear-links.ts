import type {GroupLinearIssues} from '@n8n-werk/protocol/host-api/types';

/** The ID Linear now gives a stored direct link: a ticket moved to another team stays linked under its old ID. */
export function currentIssueId(
  data: Pick<GroupLinearIssues, 'aliases'> | undefined,
  id: string,
): string {
  return data?.aliases?.find(([stored]) => stored === id)?.[1] ?? id;
}

/** Some Linear responses use the ticket key as the ID instead of returning an identifier. */
export function linearTaskKey(t: {
  key?: string;
  externalId?: string;
}): string | undefined {
  const key = t.key ?? t.externalId;

  return key && /^[a-z][a-z0-9]*-\d+$/i.test(key)
    ? key.toUpperCase()
    : undefined;
}
