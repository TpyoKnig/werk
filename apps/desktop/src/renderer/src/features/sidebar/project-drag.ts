import type {WorkspaceGroup} from '@n8n-werk/protocol/host-api/types';
import {createContext, type PointerEvent as ReactPointerEvent} from 'react';

interface Item {
  id: string;
  name: string;
  /** A thread that carries its own project: one in a plain folder or in the main checkout. Else a worktree. */
  thread?: boolean;
}

export const ProjectDropTarget = createContext<string | undefined>(undefined);

export const ProjectDrag = createContext<
  ((e: ReactPointerEvent, item: Item, from: string) => void) | null
>(null);

/** Only provided with a second project to move to. It moves threads outside worktrees; the others move with theirs. */
export const ThreadMoves = createContext<{
  groups: WorkspaceGroup[];
  move: (item: Item, from: string, to: string) => void;
} | null>(null);
