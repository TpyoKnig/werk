import {useState} from 'react';

/** A page of `items`, clamped so removing the last item of the last page doesn't leave an empty one. */
export function usePage<T>(items: readonly T[], size: number) {
  const [page, setPage] = useState(0);
  const count = Math.max(1, Math.ceil(items.length / size));
  const current = Math.min(page, count - 1);
  if (page !== current) setPage(current);
  const start = current * size;
  const visible = items.slice(start, start + size);

  return {
    visible,
    pager: {
      start,
      shown: visible.length,
      total: items.length,
      current,
      count,
      onPage: setPage,
    },
    reset: () => setPage(0),
  };
}
