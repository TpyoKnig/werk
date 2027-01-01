import {setOwn} from '@n8n-werk/protocol/host-api/wire';

/**
 * Returns `next`, but with every part that equals the matching part of `prev` swapped for `prev`'s object, and `prev`
 * itself when nothing changed. Main pushes the whole workspace on every status change; with this, only the threads and
 * projects that actually changed get new identities, so memoized rows skip the rest and an unchanged push renders nothing.
 */
export function shareStructure<T>(prev: T, next: T): T {
  if (Object.is(prev, next)) return prev;
  if (
    typeof prev !== 'object' ||
    typeof next !== 'object' ||
    prev === null ||
    next === null ||
    Array.isArray(prev) !== Array.isArray(next)
  )
    return next;

  if (Array.isArray(prev) && Array.isArray(next)) {
    // Arrays of things with ids (threads, projects) are matched by id, so a reorder still reuses each item.
    const byId = new Map<unknown, unknown>();
    for (const item of prev)
      if (item && typeof item === 'object' && 'id' in item)
        byId.set((item as {id: unknown}).id, item);
    let same = prev.length === next.length;
    const out = next.map((item, i) => {
      const match =
        item && typeof item === 'object' && 'id' in item
          ? (byId.get((item as {id: unknown}).id) ?? prev[i])
          : prev[i];

      const shared = shareStructure(match, item);
      if (shared !== prev[i]) same = false;

      return shared;
    });

    return (same ? prev : out) as T;
  }

  const p = prev as Record<string, unknown>;
  const n = next as Record<string, unknown>;
  const keys = Object.keys(n);
  let same = keys.length === Object.keys(p).length;
  const out: Record<string, unknown> = {};

  for (const key of keys) {
    const had = Object.hasOwn(p, key);
    const shared = had ? shareStructure(p[key], n[key]) : n[key];
    if (!had || shared !== p[key]) same = false;
    setOwn(out, key, shared);
  }

  return (same ? prev : out) as T;
}
