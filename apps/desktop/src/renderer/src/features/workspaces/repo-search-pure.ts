import type {GitHubRepoSummary} from '@n8n-werk/protocol/host-api/types';

/** GitHub search results by search term, kept while the picker's page is open. */
export type RepoSearches = Readonly<
  Record<string, readonly GitHubRepoSummary[]>
>;

export const repoSearchTerm = (query: string) => query.trim().toLowerCase();

/**
 * The repos to list for a query. Without one, the recent repos. With one, every repo loaded so far whose name contains
 * it (recent ones first), then what GitHub found. GitHub only matches from the start of a word, so the local match also
 * keeps a repo in the list that a longer or shorter query found before.
 */
export function visibleRepos(
  recent: readonly GitHubRepoSummary[],
  searches: RepoSearches,
  query: string,
): GitHubRepoSummary[] {
  const term = repoSearchTerm(query);
  if (!term) return [...recent];

  const loaded = [...recent, ...Object.values(searches).flat()];
  const found = Object.hasOwn(searches, term) ? searches[term]! : [];
  const byName = new Map<string, GitHubRepoSummary>();

  for (const repo of [
    ...loaded.filter(r => r.fullName.toLowerCase().includes(term)),
    ...found,
  ]) {
    if (!byName.has(repo.fullName)) byName.set(repo.fullName, repo);
  }

  return [...byName.values()];
}
