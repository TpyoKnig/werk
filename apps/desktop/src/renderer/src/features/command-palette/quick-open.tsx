import {FileIcon, FolderIcon, GitBranchIcon, GitForkIcon} from 'lucide-react';
import {useEffect, useId, useRef, useState} from 'react';

import {FileThemeIcon} from '@/components/file-theme-icon';
import {
  CommandFooter,
  CommandItem,
  CommandMeta,
  CommandNote,
  CommandSearch,
} from '@/components/ui/command';
import {Dialog, DialogContent} from '@/components/ui/dialog';
import {host} from '@/lib/host';
import {telemetry} from '@/lib/telemetry';

import {
  paletteContentClass,
  paletteFooterClass,
  paletteItemClass,
  paletteOverlayClass,
} from './command-palette';
import {
  filterQuickOpenPlaces,
  type QuickOpenPlace,
  quickOpenRows,
  splitPath,
} from './quick-open-logic';

type PickMode = null | 'project' | 'place';

/** ⌘P: jump to a project file by name. Same look as the ⌘K palette. */
export function QuickOpen({
  open,
  onOpenChange,
  recent,
  onOpen,
  projects = [],
  currentProjectId,
  onSwitchProject,
  places = [],
  currentWorktreeId = null,
  onSwitchPlace,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Paths of the files already open, oldest first. */
  recent: readonly string[];
  onOpen: (path: string) => void;
  /** Every project, for the switcher. */
  projects?: {id: string; name: string}[];
  currentProjectId?: string | null;
  onSwitchProject?: (projectId: string) => void;
  /** The current project's local checkouts (main branch + local worktrees), when it has worktrees to switch between. */
  places?: readonly QuickOpenPlace[];
  /** The active checkout's worktree id, or null for the project's main local checkout. */
  currentWorktreeId?: string | null;
  onSwitchPlace?: (worktreeId: string | null) => void;
}) {
  const currentProject = projects.find(p => p.id === currentProjectId);
  const currentPlace = places.find(p => p.worktreeId === currentWorktreeId);
  const canSwitchProject = !!onSwitchProject && projects.length > 1;
  const canSwitchPlace = !!onSwitchPlace && places.length > 1;
  // Showing the project or branch/worktree list in place of the files.
  const [picking, setPicking] = useState<PickMode>(null);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  // What the search found, and for which term; results of an older term are never shown.
  const [found, setFound] = useState<{
    term: string;
    paths: string[];
    error?: boolean;
  }>();

  const list = useRef<HTMLDivElement>(null);

  // Each opening starts with an empty search.
  const [wasOpen, setWasOpen] = useState(open);

  if (open !== wasOpen) {
    setWasOpen(open);

    if (open) {
      setQuery('');
      setActive(0);
      setFound(undefined);
      setPicking(null);
    }
  }

  useEffect(() => {
    if (open) telemetry.track('command_palette_used', {mode: 'files'});
  }, [open]);

  // Warm the active checkout's filename index as soon as Quick Open opens (or switches workspace/place).
  useEffect(() => {
    if (!open) return;
    void host.warmFileSearch('').catch(() => {});
  }, [open, currentProjectId, currentWorktreeId]);

  const term = query.trim();
  useEffect(() => {
    if (!open || !term || picking) return;
    let live = true;
    const timer = setTimeout(() => {
      host.searchFiles('', term).then(
        paths => live && setFound({term, paths}),
        () => live && setFound({term, paths: [], error: true}),
      );
    }, 35);

    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [open, term, picking, currentProjectId, currentWorktreeId]);

  const current = found?.term === term ? found : undefined;
  const fileRows = quickOpenRows(term, recent, current?.paths ?? []);
  const projectRows = projects.filter(p =>
    p.name.toLowerCase().includes(term.toLowerCase()),
  );

  const placeRows = filterQuickOpenPlaces(places, term);

  // Like the ⌘K palette: switcher rows on top when the search is empty.
  const actions: ('project' | 'place')[] =
    !term && !picking
      ? [
          ...(canSwitchProject ? (['project'] as const) : []),
          ...(canSwitchPlace ? (['place'] as const) : []),
        ]
      : [];

  const rows = fileRows;
  const n =
    picking === 'project'
      ? projectRows.length
      : picking === 'place'
        ? placeRows.length
        : actions.length + fileRows.length;

  const at = Math.min(active, Math.max(0, n - 1));

  useEffect(() => {
    list.current
      ?.querySelector(`[data-index="${at}"]`)
      ?.scrollIntoView({block: 'nearest'});
  }, [at]);

  const choose = (path: string | undefined) => {
    if (!path) return;
    onOpenChange(false);
    onOpen(path);
  };

  const chooseProject = (id: string | undefined) => {
    if (!id) return;
    // Back to the file search, now in the new project (like ⌘K's nested lists).
    if (id !== currentProjectId) onSwitchProject?.(id);
    setPicking(null);
    setQuery('');
    setActive(0);
    setFound(undefined);
  };

  const choosePlace = (place: QuickOpenPlace | undefined) => {
    if (!place) return;
    // Back to the file search, now in the chosen branch or worktree.
    if (place.worktreeId !== currentWorktreeId)
      onSwitchPlace?.(place.worktreeId);
    setPicking(null);
    setQuery('');
    setActive(0);
    setFound(undefined);
  };

  const startPicking = (mode: Exclude<PickMode, null>) => {
    setPicking(mode);
    setQuery('');
    setActive(0);
  };

  const listId = useId();

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || !(e.target instanceof HTMLInputElement))
      return;

    // Ctrl+P is the open shortcut off the Mac, so it isn't an "up" key here.
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive(a => (n ? (a + 1) % n : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive(a => (n ? (a - 1 + n) % n : 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (picking === 'project') chooseProject(projectRows[at]?.id);
      else if (picking === 'place') choosePlace(placeRows[at]);
      else if (at < actions.length) startPicking(actions[at]!);
      else choose(rows[at - actions.length]?.path);
    } else if (e.key === 'Escape' && picking) {
      e.preventDefault();
      e.stopPropagation();
      setPicking(null);
      setQuery('');
      setActive(0);
    }
  };

  const placeholder =
    picking === 'project'
      ? 'Pick a workspace…'
      : picking === 'place'
        ? 'Pick a branch or worktree…'
        : currentProject
          ? currentPlace
            ? `Search files in ${currentProject.name} (${currentPlace.name})…`
            : `Search files in ${currentProject.name}…`
          : 'Search files by name…';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        aria-label="Open a file"
        flush
        showCloseButton={false}
        overlayClassName={paletteOverlayClass}
        className={paletteContentClass}
        onKeyDown={onKeyDown}
      >
        <CommandSearch
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={n > 0}
          aria-controls={n > 0 ? listId : undefined}
          aria-activedescendant={n > 0 ? `${listId}-${at}` : undefined}
          autoFocus
          // Switching project or worktree opens a thread whose composer grabs focus; take it back so the keys keep working.
          onBlur={e => {
            const input = e.currentTarget;
            const dialog = input.closest('[role="dialog"]');
            if (!dialog?.contains(e.relatedTarget as Node | null))
              requestAnimationFrame(() => input.isConnected && input.focus());
          }}
          value={query}
          onChange={e => {
            setQuery(e.target.value);
            setActive(0);
          }}
          placeholder={placeholder}
        />
        <div
          ref={list}
          role={n > 0 ? 'listbox' : 'status'}
          aria-label="Open a file results"
          id={listId}
          className="max-h-90 overflow-y-auto p-1 [&::-webkit-scrollbar]:w-0"
        >
          {actions.map((action, i) =>
            action === 'project' ? (
              <CommandItem
                key="switch-project"
                role="option"
                id={`${listId}-${i}`}
                aria-selected={i === at}
                tabIndex={-1}
                data-index={i}
                active={at === i}
                className={paletteItemClass}
                onMouseDown={e => e.preventDefault()}
                onMouseMove={() => setActive(i)}
                onClick={() => startPicking('project')}
              >
                <FolderIcon />
                <span className="flex-1 text-left">Switch workspace</span>
                {currentProject && (
                  <CommandMeta>{currentProject.name}</CommandMeta>
                )}
              </CommandItem>
            ) : (
              <CommandItem
                key="switch-place"
                role="option"
                id={`${listId}-${i}`}
                aria-selected={i === at}
                tabIndex={-1}
                data-index={i}
                active={at === i}
                className={paletteItemClass}
                onMouseDown={e => e.preventDefault()}
                onMouseMove={() => setActive(i)}
                onClick={() => startPicking('place')}
              >
                {currentPlace?.worktreeId ? <GitForkIcon /> : <GitBranchIcon />}
                <span className="flex-1 text-left">
                  Switch branch or worktree
                </span>
                {currentPlace && <CommandMeta>{currentPlace.name}</CommandMeta>}
              </CommandItem>
            ),
          )}
          {picking === 'project' &&
            projectRows.map((p, i) => (
              <CommandItem
                key={p.id}
                role="option"
                id={`${listId}-${i}`}
                aria-selected={i === at}
                tabIndex={-1}
                data-index={i}
                active={i === at}
                className={paletteItemClass}
                onMouseDown={e => e.preventDefault()}
                onMouseMove={() => setActive(i)}
                onClick={() => chooseProject(p.id)}
              >
                <FolderIcon />
                <span className="flex-1 truncate text-left">{p.name}</span>
                {p.id === currentProjectId && (
                  <CommandMeta>current</CommandMeta>
                )}
              </CommandItem>
            ))}
          {picking === 'project' && projectRows.length === 0 && (
            <CommandNote>No matching workspaces</CommandNote>
          )}
          {picking === 'place' &&
            placeRows.map((p, i) => {
              const isCurrent = p.worktreeId === currentWorktreeId;

              return (
                <CommandItem
                  key={p.worktreeId ?? 'local'}
                  role="option"
                  id={`${listId}-${i}`}
                  aria-selected={i === at}
                  tabIndex={-1}
                  data-index={i}
                  active={i === at}
                  className={paletteItemClass}
                  onMouseDown={e => e.preventDefault()}
                  onMouseMove={() => setActive(i)}
                  onClick={() => choosePlace(p)}
                >
                  {p.worktreeId ? <GitForkIcon /> : <GitBranchIcon />}
                  <span className="flex min-w-0 flex-1 items-baseline gap-2 text-left">
                    <span className="truncate">{p.name}</span>
                    {p.branch && (
                      <span className="truncate text-xs text-muted-soft">
                        {p.branch}
                      </span>
                    )}
                  </span>
                  {isCurrent && <CommandMeta>current</CommandMeta>}
                </CommandItem>
              );
            })}
          {picking === 'place' && placeRows.length === 0 && (
            <CommandNote>No matching branches or worktrees</CommandNote>
          )}
          {!picking && rows.length === 0 && actions.length === 0 && (
            <CommandNote>
              {!term
                ? 'Type to search files by name.'
                : !current
                  ? 'Searching…'
                  : current.error
                    ? 'Search failed.'
                    : 'No matching files'}
            </CommandNote>
          )}
          {!picking &&
            rows.map((r, i) => {
              const {name, dir} = splitPath(r.path);
              const idx = i + actions.length;

              return (
                <CommandItem
                  key={r.path}
                  role="option"
                  id={`${listId}-${idx}`}
                  aria-selected={idx === at}
                  tabIndex={-1}
                  data-index={idx}
                  active={idx === at}
                  className={paletteItemClass}
                  onMouseMove={() => setActive(idx)}
                  onClick={() => choose(r.path)}
                >
                  <FileThemeIcon
                    name={name}
                    size={14}
                    fallback={<FileIcon />}
                  />
                  <span className="flex min-w-0 flex-1 items-baseline gap-2 text-left">
                    <span className="shrink-0">{name}</span>
                    {dir && (
                      <span className="truncate text-xs text-muted-ink">
                        {dir}
                      </span>
                    )}
                  </span>
                  {r.recent && <CommandMeta>recently opened</CommandMeta>}
                </CommandItem>
              );
            })}
        </div>
        <CommandFooter
          className={paletteFooterClass}
          keys={[
            ['↑↓', 'Navigate'],
            ['↵', picking ? 'Switch' : 'Open'],
            ['esc', picking ? 'Back' : 'Close'],
          ]}
        />
      </DialogContent>
    </Dialog>
  );
}
