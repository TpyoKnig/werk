import {useEffect, useState} from 'react';

import {scrollParent} from '@/components/scroll-row-into-view';

import {
  browserMountEnv,
  DiffMounts,
  SPLIT_LIMITS,
  UNIFIED_LIMITS,
} from './diff-mounts';

/**
 * The scheduler that builds and drops the page's Monaco diffs (see `DiffMounts`). Switching layout rebuilds every built
 * diff, so it starts a fresh set: only the cards near the view build at once.
 */
export function useDiffMounts(split: boolean): DiffMounts {
  const [built, setBuilt] = useState(() => ({
    split,
    mounts: newMounts(split),
  }));

  if (built.split !== split) {
    setBuilt({
      split,
      mounts: newMounts(split),
    });
  }

  const mounts = built.mounts;
  useEffect(() => () => mounts.stop(), [mounts]);

  return mounts;
}

/** The scheduler for one diff layout: side-by-side diffs keep fewer editors. */
function newMounts(split: boolean): DiffMounts {
  return new DiffMounts(
    browserMountEnv(scrollParent),
    split ? SPLIT_LIMITS : UNIFIED_LIMITS,
  );
}
