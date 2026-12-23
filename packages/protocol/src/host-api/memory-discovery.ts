import {z} from 'zod';

import {MAX_MEMORY_TEXT} from '../long-term-memory.ts';

/**
 * "Discover project knowledge": a review of a named project's existing threads for what its memory should hold.
 * Nothing is saved by the review; the user picks what is kept.
 */

/** One thing a review found worth remembering, until the user keeps or declines it. */
export interface DiscoveredMemory {
  /** Only names it within one review's result. */
  id: string;
  text: string;
  /** The thread it was read in. */
  threadId: string;
  threadTitle: string;
  /** When that thread last changed, in ms since the epoch. */
  at: number;
  /** The later thread that reversed or replaced it, when one did. */
  reversedBy?: {threadId: string; threadTitle: string};
}

export interface ProjectMemoryDiscovery {
  candidates: DiscoveredMemory[];
  /** How many threads were reviewed. */
  threads: number;
  /** Part of the project was left out: older threads, the middle of long ones, or candidates over the cap. */
  truncated?: boolean;
  /** The user stopped it, or started another one for the same project. */
  cancelled?: boolean;
}

/** How far a running review is; sent before each model call and once at the end. */
export interface ProjectMemoryDiscoveryProgress {
  projectId: string;
  groupId: string;
  /** Threads reviewed so far. */
  done: number;
  total: number;
}

/** A candidate the user kept or declined, as the renderer sends it back. */
export const DiscoveredMemoryItem = z.strictObject({
  text: z.string().trim().min(1).max(MAX_MEMORY_TEXT),
  threadId: z.string().min(1).max(100),
});
export type DiscoveredMemoryItem = z.infer<typeof DiscoveredMemoryItem>;

export const MAX_DISCOVERED_ITEMS = 50;
