import type {Placement, Project} from '@n8n-werk/protocol/host-api/types';
import {GitBranchIcon, GitForkIcon} from 'lucide-react';
import type {ReactNode} from 'react';

import {PlusIcon} from '@/components/icons';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {menuMetaClass} from '@/components/ui/menu-styles';
import {cn} from '@/lib/utils';

/**
 * The chosen place is marked by a selected row rather than a check, so no room is kept for one on the right and every
 * row, "New worktree…" included, lines up on the same edges.
 */
const placeItemClass =
  'pr-2 data-checked:bg-selected data-checked:text-ink [&_[data-slot=dropdown-menu-radio-item-indicator]]:hidden';

/** The radio value of "A new worktree": no worktree id can be it. */
const FRESH = '@fresh';

/**
 * Dropdown menu for choosing which place (main checkout or a worktree on the current machine) a new thread starts in,
 * plus "New worktree…". Shared by the greeting's "on <place>" picker and the composer's workspace line.
 */
export function PlaceMenu({
  project,
  worktreeId,
  placement,
  mainLabel,
  onPlace,
  onNewWorktree,
  fresh,
  align = 'center',
  side = 'bottom',
  title,
  triggerClassName,
  children,
}: {
  project: Project;
  worktreeId: string | null;
  placement: Placement;
  /** Label for the main checkout row: its branch name, or Local/Cloud when unknown. */
  mainLabel: string;
  /** Returns false when it can't. `fresh` is for a new worktree of its own. */
  onPlace: (worktreeId: string | null, fresh?: boolean) => boolean;
  onNewWorktree?: () => void;
  /**
   * "A new worktree from <base>": a worktree of its own made when the first message is sent, its branch named for you.
   * `first` lists it above the main checkout, when it's the default.
   */
  fresh?: {
    on: boolean;
    base: string | null;
    first: boolean;
    onPick: (on: boolean) => void;
  };
  align?: 'start' | 'center' | 'end';
  side?: 'top' | 'bottom';
  title?: string;
  triggerClassName?: string;
  children: ReactNode;
}) {
  const worktrees = project.worktrees.filter(w => w.placement === placement);
  const branchOf = (w: (typeof worktrees)[number]) =>
    [...new Set(w.repos.map(r => r.branch))].join(', ');

  const freshItem = fresh && (
    <DropdownMenuRadioItem
      value={FRESH}
      className={placeItemClass}
      title="A worktree of its own, made when you send the first message. Its branch is named from what you ask."
    >
      <GitForkIcon />
      <span className="min-w-0 truncate">A new worktree</span>
      {fresh.base && (
        <span className={cn(menuMetaClass, 'max-w-36 truncate')}>
          from {fresh.base}
        </span>
      )}
    </DropdownMenuRadioItem>
  );

  return (
    <DropdownMenu>
      <DropdownMenuTrigger className={triggerClassName} title={title}>
        {children}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align={align}
        side={side}
        sideOffset={6}
        className="w-72 max-w-none text-left"
      >
        <DropdownMenuRadioGroup
          value={fresh?.on && !worktreeId ? FRESH : (worktreeId ?? '')}
          onValueChange={v => {
            if (v === FRESH) {
              if (!worktreeId || onPlace(null, true)) fresh?.onPick(true);

              return;
            }

            const next = (v as string) || null;
            if (fresh?.on) fresh.onPick(false);
            if (next !== worktreeId) onPlace(next);
          }}
        >
          <DropdownMenuGroup>
            <DropdownMenuLabel>Start this thread in</DropdownMenuLabel>
            {fresh?.first && freshItem}
            <DropdownMenuRadioItem value="" className={placeItemClass}>
              <GitBranchIcon />
              <span className="min-w-0 truncate">{mainLabel}</span>
            </DropdownMenuRadioItem>
            {fresh && !fresh.first && freshItem}
            {worktrees.map(w => {
              const b = branchOf(w);

              return (
                <DropdownMenuRadioItem
                  key={w.id}
                  value={w.id}
                  className={placeItemClass}
                  disabled={!!w.problem}
                  title={w.problem ?? w.name}
                >
                  <GitForkIcon />
                  <span className="min-w-0 truncate">{w.name}</span>
                  {b && b !== w.name && (
                    <span className={cn(menuMetaClass, 'max-w-36 truncate')}>
                      {b}
                    </span>
                  )}
                </DropdownMenuRadioItem>
              );
            })}
          </DropdownMenuGroup>
        </DropdownMenuRadioGroup>
        {onNewWorktree && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={onNewWorktree}>
              <PlusIcon size={13} />
              {fresh ? 'New worktree on a branch…' : 'New worktree…'}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
