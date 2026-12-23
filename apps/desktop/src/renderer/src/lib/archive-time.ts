const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Human-readable age since a thread was archived, e.g. "just now", "4h ago", "2 days ago". */
export function formatArchiveAge(archivedAt: number, now = Date.now()): string {
  const elapsed = Math.max(0, now - archivedAt);
  if (elapsed < MINUTE_MS) return 'just now';
  if (elapsed < HOUR_MS) return `${Math.floor(elapsed / MINUTE_MS)}m ago`;
  if (elapsed < DAY_MS) return `${Math.floor(elapsed / HOUR_MS)}h ago`;
  const days = Math.floor(elapsed / DAY_MS);

  return days === 1 ? '1 day ago' : `${days} days ago`;
}

/** How an earlier Orchestrator conversation is listed, e.g. "Orchestrator · archived 22 Dec 2026, 14:30". */
export function orchestratorArchiveLabel(archivedAt: number): string {
  return (
    'Orchestrator · archived ' +
    new Date(archivedAt).toLocaleString(undefined, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })
  );
}

/**
 * Human-readable countdown until auto-purge permanently deletes an archived thread, matching `ArchivePurger`'s
 * retention window. Returns `null` when auto-purge is disabled (`retentionDays <= 0`).
 */
export function formatArchiveDeletion(
  archivedAt: number,
  retentionDays: number,
  now = Date.now(),
): string | null {
  if (retentionDays <= 0) return null;
  const remaining = archivedAt + retentionDays * DAY_MS - now;
  if (remaining <= 0) return 'Scheduled for permanent deletion';
  if (remaining < HOUR_MS) return 'Permanently deletes in <1h';
  if (remaining < DAY_MS)
    return `Permanently deletes in ${Math.ceil(remaining / HOUR_MS)}h`;
  const days = Math.ceil(remaining / DAY_MS);

  return days === 1
    ? 'Permanently deletes in 1 day'
    : `Permanently deletes in ${days} days`;
}
