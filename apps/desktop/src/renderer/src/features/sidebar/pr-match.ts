import type {PullRequestChoice} from '@n8n-werk/protocol/host-api/types';

/** Recognizes `#482`, `482`, or a GitHub pull request URL. */
export function parsePrNumber(raw: string): number | null {
  const q = raw.trim();
  const urlMatch = q.match(/github\.com\/[^/]+\/[^/]+\/pull\/(\d+)/i);
  if (urlMatch) return Number(urlMatch[1]);
  const numMatch = q.match(/^#?(\d{1,7})$/);

  if (numMatch) {
    const n = Number(numMatch[1]);

    return n >= 1 ? n : null;
  }

  return null;
}

export function matchesPr(pr: PullRequestChoice, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const parsed = parsePrNumber(q);
  if (parsed !== null && pr.number === parsed) return true;

  return (
    `#${pr.number}`.includes(q) ||
    pr.title.toLowerCase().includes(q) ||
    pr.author.toLowerCase().includes(q.replace(/^@/, '')) ||
    pr.branch.toLowerCase().includes(q)
  );
}
