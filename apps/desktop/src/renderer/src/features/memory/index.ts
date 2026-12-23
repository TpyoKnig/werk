import {deferred} from '@/lib/deferred';

export {MemoryNav} from './memory-nav';
export {type MemoryView, useMemory} from './use-memory';

export const MemoryPage = deferred(() =>
  import('./memory-page').then(m => m.MemoryPage),
);

/** One named project's memory, as the Memory page shows a place: for the project's own Memory tab. */
export const ScopeMemory = deferred(() =>
  import('./memory-page').then(m => m.ScopeMemory),
);
