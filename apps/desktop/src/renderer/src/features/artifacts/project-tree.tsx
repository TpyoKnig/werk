import type {DirEntry} from '@n8n-werk/protocol/host-api/artifacts';
import {cn} from 'cn';
import {
  ChevronRightIcon,
  ChevronsDownUpIcon,
  EllipsisIcon,
  FilePlusIcon,
  PlusIcon,
  RotateCwIcon,
} from 'lucide-react';
import {
  type DragEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useLayoutEffect,
  useState,
} from 'react';

import {isBoolean, useStoredState} from '@/app/use-stored-state';
import {FileThemeIcon} from '@/components/file-theme-icon';
import {PanelAction, PanelEmpty, PanelHeader} from '@/components/panel-header';
import {scrollRowIntoView} from '@/components/scroll-row-into-view';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {Input} from '@/components/ui/input';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {VirtualRows} from '@/components/virtual-rows';
import {useArtifacts} from '@/features/artifacts/context';
import {ContentSearch} from '@/features/explorer/content-search';
import {RowMenuContent} from '@/features/explorer/row-menu';
import type {Edge} from '@/features/panes';
import {SidebarAction, SidebarScroll} from '@/features/sidebar';
import {host, local} from '@/lib/host';
import {notify} from '@/lib/notify';

import {copyTreePath} from './copy-path';
import {canDropOn} from './tree-move';

/** A folder's entries once read, an error, or undefined while it loads. */
type Listing = DirEntry[] | {error: string} | undefined;

/**
 * A line of the tree: a file or folder, a note standing in for a folder's entries while they load, when there are
 * none, or when they can't be read (or saying why a new file's name won't do), the field naming a new file, or the
 * inline input for a new file or folder named from a row's menu.
 */
type Row =
  | {path: string; depth: number; entry: DirEntry}
  | {path: string; depth: number; note: string; danger?: boolean}
  | {path: string; depth: number; input: true}
  | {path: string; depth: number; editing: 'new-file' | 'new-folder'};

/** What's being named inline: a new entry inside `dir`, or a rename of the entry at `path`. */
type Editing =
  | {kind: 'new-file' | 'new-folder'; dir: string}
  | {kind: 'rename'; path: string};

/** Every row is this tall, so the tree can draw only the rows in view. */
const ROW_HEIGHT = 26;

/** Where a file watch can't run, the tree polls for on-disk changes this often instead. */
const POLL_MS = 4000;

/** The last Cmd+Shift+F a tree acted on. Kept outside the tree, so a tree mounted by the press itself (the panel was closed) still opens the search. */
let searchSeen = 0;

/** Marks a drag as one of the tree's own rows, so drop targets can tell it apart from a dragged-in file. */
const DRAG_TYPE = 'application/x-n8n-werk-tree-path';

const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);
const parentOf = (path: string) =>
  path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';

const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/** Copies a row's path: the full path on this computer where the host is local, and a toast saying how it went. */
const copyPath = (path: string, kind: 'full' | 'relative') => {
  const here = local();

  return copyTreePath(path, kind, {
    writeText: text => navigator.clipboard.writeText(text),
    fullPath: here ? p => here.filePath(p) : undefined,
    notify,
  });
};

/**
 * Why a new file's name can't be used in a folder, or null when it can. Slashes make the folders in between. Above a
 * project's several folders (`above`), a file has to go in one of them.
 */
function nameProblem(
  name: string,
  listing: Listing,
  above = false,
): string | null {
  const parts = name.split('/');
  if (name.startsWith('/') || parts.some(p => p === '..' || p === '.'))
    return 'Name a file inside this folder';
  if (parts.some(p => !p.trim()))
    return 'A name is missing between the slashes';
  if (name.includes('\\')) return 'Use / between folders';
  const there = Array.isArray(listing)
    ? listing.find(e => e.name === parts[0])
    : undefined;

  if (above && (parts.length === 1 || !there?.dir))
    return 'Start with one of the folders, as folder/name';
  if (there && parts.length === 1) return `${name} already exists here`;
  if (there && !there.dir) return `${there.name} is a file, not a folder`;

  return null;
}

/**
 * The project's folders as a tree, each folder read when it's opened. A revealed file or folder has its folders opened
 * down to it and is scrolled to. Paths are "folder-name/rest", which readFile and listDir both understand. Right-click
 * a row to create, rename, delete, or reveal it; Cmd+Shift+F opens a search in the files' contents instead.
 */
export function ProjectTree({
  scope,
  active,
  hasGit = true,
  reveal,
  refresh,
  askNew,
  selected,
  onSelect,
  search,
  onCreate,
  onAskedNew,
}: {
  /**
   * The checkout shown, as `fileTreeScope` names it, sent with every change so that it's never made in another one.
   * Key the tree by it: rows read from one checkout must not be changed in the next.
   */
  scope: string | undefined;
  /** Whether the tree is on screen, so a revealed file can be scrolled to. */
  active: boolean;
  /** Whether the workspace has git (`null` while still loading); gitless folders hide dotfiles by default and show a friendlier empty state. */
  hasGit?: boolean | null;
  /** n changes on each request, so the same path can be revealed again; `open` opens a revealed folder too. */
  reveal?: {path: string; open?: boolean; n: number} | null;
  /** Changes when files were added, so the open folders are read again. */
  refresh?: number;
  /** A new file was asked for elsewhere (the palette): the name field opens as New file's does, once the tree is read. */
  askNew?: boolean;
  selected: string | null;
  /** A file was clicked. */
  onSelect: (
    path: string,
    newTab?: boolean,
    split?: Edge,
    line?: number,
  ) => void;
  /** Changes on each Cmd+Shift+F, to open a search in the files' contents. */
  search?: number;
  /**
   * A new file was named ("folder-name/rest"): open it as an unsaved tab. Returns why it can't be made (it exists
   * already), or null; without it the tree can't make files.
   */
  onCreate?: (path: string) => Promise<string | null>;
  /** The name field asked for with askNew is open. */
  onAskedNew?: () => void;
}) {
  const [listings, setListings] = useState<ReadonlyMap<string, Listing>>(
    new Map(),
  );

  const listingsRef = useRef(listings);
  useLayoutEffect(() => {
    listingsRef.current = listings;
  });

  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [cursor, setCursor] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [draft, setDraft] = useState('');
  const submittedRef = useRef(false);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const [dragging, setDragging] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);

  // Git repos default to showing dotfiles and git-ignored files; gitless folders hide dotfiles unless opted in,
  // using a separate storage key so toggling dotfiles in one doesn't flip the other.
  const [gitDotfiles, setGitDotfiles] = useStoredState(
    'n8n-werk.explorer.show-dotfiles',
    true,
    isBoolean,
  );

  const [gitlessDotfiles, setGitlessDotfiles] = useStoredState(
    'n8n-werk.explorer.show-dotfiles-gitless',
    false,
    isBoolean,
  );

  const gitKnown = hasGit !== null;
  const isGit = hasGit !== false;
  const showDotfiles = isGit ? gitDotfiles : gitlessDotfiles;
  const setShowDotfiles = isGit ? setGitDotfiles : setGitlessDotfiles;

  const [showIgnored, setShowIgnored] = useStoredState(
    'n8n-werk.explorer.show-ignored',
    true,
    isBoolean,
  );

  // While `hasGit` is still unknown (`null`), omit explicit options so the host decides from `.git` on disk without flashing dotfiles.
  const filtersRef = useRef<{dotfiles: boolean; ignored: boolean} | undefined>(
    gitKnown
      ? {dotfiles: showDotfiles, ignored: isGit ? showIgnored : true}
      : undefined,
  );

  // A new file being named: the folder it goes in, what's typed, and whether Enter was pressed (problems show then).
  const [creating, setCreating] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [tried, setTried] = useState(false);
  /** Why the host wouldn't make the file, until the name changes. */
  const [refused, setRefused] = useState<string | null>(null);
  // Enter and then the blur when the new tab takes focus would both submit: once a name is sent, it's done until the
  // host refuses it or a new field opens.
  const submitting = useRef(false);

  const load = useCallback((dir: string) => {
    host.listDir(dir, filtersRef.current).then(
      list => setListings(prev => new Map(prev).set(dir, list)),
      (err: Error) =>
        setListings(prev => new Map(prev).set(dir, {error: err.message})),
    );
  }, []);

  useEffect(() => load(''), [load]);

  // `hasGit` can settle from null/true to false after mount (once git status loads); re-read with the new filters.
  const prevHasGitRef = useRef(hasGit);
  useEffect(() => {
    const nextFilters = gitKnown
      ? {dotfiles: showDotfiles, ignored: isGit ? showIgnored : true}
      : undefined;

    const changed =
      prevHasGitRef.current !== hasGit ||
      filtersRef.current?.dotfiles !== nextFilters?.dotfiles ||
      filtersRef.current?.ignored !== nextFilters?.ignored;

    prevHasGitRef.current = hasGit;
    filtersRef.current = nextFilters;
    if (!changed) return;
    for (const dir of listingsRef.current.keys()) load(dir);
  }, [hasGit, gitKnown, isGit, showDotfiles, showIgnored, load]);

  // One folder: its contents are the tree's top level, as an editor shows a workspace with one root.
  const top = listings.get('');
  const single =
    Array.isArray(top) && top.length === 1 && top[0]!.dir ? top[0]!.name : null;

  const rootDir = single ?? '';
  useEffect(() => {
    if (single && !listings.has(single)) load(single);
  }, [single, listings, load]);

  // Revealing a path: open each folder above it, and scroll it into view once its row is drawn.

  const scrollTo = useRef<string | null>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  const revealPath = reveal?.path;
  const revealOpen = Boolean(reveal?.open);
  useEffect(() => {
    if (!revealPath) return undefined;
    const parts = revealPath.split('/').filter(Boolean);
    const dirs = parts
      .slice(0, revealOpen ? undefined : -1)
      .map((_, i) => parts.slice(0, i + 1).join('/'));

    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) setExpanded(prev => new Set([...prev, ...dirs]));
    });

    for (const d of dirs) if (!listingsRef.current.has(d)) load(d);
    scrollTo.current = revealPath;

    return () => {
      cancelled = true;
    };
  }, [revealPath, revealOpen, reveal?.n, load]);

  // Files were added: read only the root and currently open folders again, keeping what's shown until each listing comes.
  const expandedRef = useRef(expanded);
  useLayoutEffect(() => {
    expandedRef.current = expanded;
  });

  useEffect(() => {
    if (!refresh) return;
    load(rootDir);
    if (rootDir !== '') load('');
    for (const dir of expandedRef.current) load(dir);
  }, [refresh, rootDir, load]);

  const reload = () => {
    setListings(new Map());
    load('');
    for (const dir of expanded) load(dir);
  };

  const toggleDotfiles = (next: boolean) => {
    filtersRef.current = {
      dotfiles: next,
      ignored: isGit ? showIgnored : true,
    };

    setShowDotfiles(next);
    reload();
  };

  const toggleIgnored = (next: boolean) => {
    filtersRef.current = {
      dotfiles: showDotfiles,
      ignored: next,
    };

    setShowIgnored(next);
    reload();
  };

  // Opening a search (Cmd+Shift+F) swaps the tree for a search panel; focusSignal re-focuses it on each repeat press.
  const {canSplit} = useArtifacts();
  const [searching, setSearching] = useState(false);
  const [focusSignal, setFocusSignal] = useState(0);
  useEffect(() => {
    if (search === undefined || search === searchSeen) return undefined;
    searchSeen = search;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      setSearching(true);
      setFocusSignal(n => n + 1);
    });

    return () => {
      cancelled = true;
    };
  }, [search]);

  // The host watches the folders shown and says which changed; only folders already read are read again. 'off' is
  // where it can't watch (EMFILE, a cloud thread, a remote host): the tree polls instead.
  const [watch, setWatch] = useState<'starting' | 'on' | 'off'>('starting');
  const loaded = top !== undefined;
  const files = local();
  useEffect(() => {
    if (!loaded || !files) return;
    let live = true;
    const off = files.onFilesChanged(e => {
      if ('failed' in e) return setWatch('off');
      for (const dir of e.dirs) if (listingsRef.current.has(dir)) load(dir);
    });

    files.watchFiles(rootDir).then(
      () => live && setWatch('on'),
      () => live && setWatch('off'),
    );

    return () => {
      live = false;
      off();
      setWatch('starting');
      void files.unwatchFiles().catch(() => {});
    };
  }, [loaded, files, rootDir, load]);

  useEffect(() => {
    if ((files && watch !== 'off') || !active || searching) return;
    const id = setInterval(() => {
      if (editing || document.hidden) return;
      load(rootDir);
      for (const dir of expanded) load(dir);
    }, POLL_MS);

    return () => clearInterval(id);
  }, [files, watch, active, searching, editing, expanded, rootDir, load]);

  const toggle = (dir: string) => {
    const next = new Set(expanded);

    if (next.has(dir)) {
      const prefix = `${dir}/`;
      next.delete(dir);

      for (const k of next) {
        if (k.startsWith(prefix)) next.delete(k);
      }

      // Drop cached listings for the collapsed folder and any nested subfolders so memory stays bounded.
      setListings(prev => {
        let changed = false;
        const pruned = new Map(prev);

        for (const k of pruned.keys()) {
          if (k === '' || k === rootDir) continue;

          if (k === dir || k.startsWith(prefix)) {
            pruned.delete(k);
            changed = true;
          }
        }

        return changed ? pruned : prev;
      });
    } else {
      next.add(dir);
      if (!listings.has(dir)) load(dir);
    }

    setExpanded(next);
  };

  /** Opens the name field at the top of a folder, opening the folder first. */
  const startCreate = (dir: string) => {
    if (dir !== rootDir) {
      setExpanded(prev => new Set([...prev, dir]));
      if (!listings.has(dir)) load(dir);
    }

    setCreating(dir);
    setName('');
    setTried(false);
    setRefused(null);
    submitting.current = false;
    scrollTo.current = `input:${dir}`;
  };

  const cancelCreate = () => setCreating(null);

  const typed = name.trim();
  const problem =
    creating !== null && typed
      ? (refused ??
        nameProblem(typed, listings.get(creating), creating === '' && !single))
      : null;

  const submit = () => {
    if (creating === null || !onCreate || submitting.current) return;
    if (!typed) return cancelCreate();
    setTried(true);
    if (problem) return;
    const dir = creating;
    submitting.current = true;
    void onCreate(join(dir, typed)).then(
      why => {
        if (!why) return setCreating(c => (c === dir ? null : c));
        submitting.current = false;
        setRefused(why);
      },
      (err: Error) => {
        submitting.current = false;
        setRefused(err.message);
      },
    );
  };

  // New file goes in the folder of the file shown, or at the top.
  const newFileDir = () => {
    const at = selected?.lastIndexOf('/') ?? -1;
    const dir = selected && at > 0 ? selected.slice(0, at) : rootDir;

    return dir === rootDir || dir.startsWith(`${rootDir}/`) || !rootDir
      ? dir
      : rootDir;
  };

  // Asked for from the palette, perhaps as the tree first shows: once it knows its top folder.
  const ready = top !== undefined && (!single || listings.has(single));
  useEffect(() => {
    if (!askNew || !ready) return undefined;
    let cancelled = false;
    const dir = newFileDir();
    queueMicrotask(() => {
      if (cancelled) return;
      if (onCreate) startCreate(dir);
      onAskedNew?.();
    });

    return () => {
      cancelled = true;
    };
  });

  // The open part of the tree, top to bottom, one row per line, plus an inline input for a new entry being named.
  const rows = useMemo(() => {
    const out: Row[] = [];

    const addDir = (dir: string, depth: number) => {
      if (editing?.kind !== 'rename' && editing?.dir === dir)
        out.push({path: dir, depth, editing: editing.kind});

      const listing = listings.get(dir);

      if (creating === dir) {
        out.push({path: dir, depth, input: true});
        if (tried && problem)
          out.push({path: dir, depth, note: problem, danger: true});
      }

      if (!Array.isArray(listing) || listing.length === 0) {
        // A folder being added to says nothing about being empty.
        if (creating === dir && listing) return;
        let note = 'Empty';
        if (!listing) note = 'Loading…';
        else if ('error' in listing) note = listing.error;
        out.push({path: dir, depth, note});

        return;
      }

      for (const entry of listing) {
        const path = join(dir, entry.name);
        out.push({path, depth, entry});
        if (entry.dir && expanded.has(path)) addDir(path, depth + 1);
      }
    };

    addDir(rootDir, 0);

    return out;
  }, [listings, expanded, rootDir, editing, creating, tried, problem]);

  const entryRows = useMemo(
    () =>
      rows.filter((r): r is Extract<Row, {entry: DirEntry}> => 'entry' in r),
    [rows],
  );

  useEffect(() => {
    const path = scrollTo.current;
    if (!path || !active || !treeRef.current) return;
    const index = rows.findIndex(r =>
      'input' in r
        ? `input:${r.path}` === path
        : 'entry' in r && r.path === path,
    );

    if (index < 0) return;
    scrollRowIntoView(treeRef.current, index, ROW_HEIGHT);
    scrollTo.current = null;
  });

  useEffect(() => {
    if (cursor) rowRefs.current.get(cursor)?.focus();
  }, [cursor]);

  const startNew = (kind: 'new-file' | 'new-folder', dir: string) => {
    if (dir !== rootDir && !expanded.has(dir)) {
      setExpanded(prev => new Set([...prev, dir]));
      if (!listings.has(dir)) load(dir);
    }

    submittedRef.current = false;
    setDraft('');
    setEditing({kind, dir});
  };

  const startRename = (path: string) => {
    submittedRef.current = false;
    setDraft(nameOf(path));
    setEditing({kind: 'rename', path});
  };

  const commitEdit = () => {
    if (submittedRef.current || !editing) return;
    submittedRef.current = true;
    const e = editing;
    const name = draft.trim();
    setEditing(null);
    if (!name) return;

    (async () => {
      try {
        if (e.kind === 'rename') {
          if (name === nameOf(e.path)) return;
          await host.renamePath(e.path, name, scope);
          load(parentOf(e.path));
        } else {
          const path = join(e.dir, name);
          await host.createEntry(
            path,
            e.kind === 'new-folder' ? 'folder' : 'file',
            scope,
          );

          load(e.dir);
          if (e.kind === 'new-folder')
            setExpanded(prev => new Set([...prev, path]));
        }
      } catch (err) {
        notify((err as Error).message, 'error');
      }
    })();
  };

  const cancelEdit = () => {
    submittedRef.current = true;
    setEditing(null);
  };

  const deleteRow = async (path: string) => {
    // Only this computer's own files go to its trash: on a cloud machine, as on a remote host, a delete is for good.
    const forGood = !local() || scope?.startsWith('cloud:');
    if (forGood && !confirm("Delete this? This can't be undone.")) return;

    try {
      await host.deletePath(path, scope);
      load(parentOf(path));
      setExpanded(prev => {
        if (!prev.has(path)) return prev;
        const next = new Set(prev);
        next.delete(path);

        return next;
      });
    } catch (err) {
      notify((err as Error).message, 'error');
    }
  };

  const duplicateRow = async (path: string) => {
    try {
      const dup = await host.duplicatePath(path, scope);
      load(parentOf(dup));
      startRename(dup);
    } catch (err) {
      notify((err as Error).message, 'error');
    }
  };

  const moveRow = async (source: string, targetDir: string) => {
    const dest = join(targetDir, nameOf(source));

    try {
      await host.renamePath(source, dest, scope);
      load(parentOf(source));
      load(targetDir);
      if (targetDir !== rootDir && !expanded.has(targetDir))
        setExpanded(prev => new Set([...prev, targetDir]));
      setCursor(dest);
      scrollTo.current = dest;
    } catch (err) {
      notify((err as Error).message, 'error');
    }
  };

  const onTreeKeyDown = (e: KeyboardEvent) => {
    if (
      editing ||
      !(e.target instanceof HTMLElement) ||
      !e.target.hasAttribute('data-file-row')
    )
      return;
    const idx = entryRows.findIndex(r => r.path === cursor);

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = entryRows[idx + 1] ?? entryRows[0];
      if (next) setCursor(next.path);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prev =
        idx > 0 ? entryRows[idx - 1] : entryRows[entryRows.length - 1];

      if (prev) setCursor(prev.path);
    } else if (e.key === 'ArrowRight') {
      const row = entryRows[idx];
      if (!row) return;
      e.preventDefault();

      if (row.entry.dir) {
        if (!expanded.has(row.path)) toggle(row.path);
        else {
          const next = entryRows[idx + 1];
          if (next && next.depth > row.depth) setCursor(next.path);
        }
      }
    } else if (e.key === 'ArrowLeft') {
      const row = entryRows[idx];
      if (!row) return;
      e.preventDefault();

      if (row.entry.dir && expanded.has(row.path)) toggle(row.path);
      else if (row.path.includes('/')) setCursor(parentOf(row.path));
    } else if (e.key === 'Enter') {
      const row = entryRows[idx];
      if (!row) return;
      e.preventDefault();
      if (row.entry.dir) toggle(row.path);
      else onSelect(row.path, e.metaKey || e.ctrlKey);
    }
  };

  const editInput = (
    <input
      autoFocus
      aria-label={editing?.kind === 'new-folder' ? 'Folder name' : 'File name'}
      value={draft}
      onFocus={e => e.currentTarget.select()}
      onChange={e => setDraft(e.target.value)}
      onBlur={commitEdit}
      onKeyDown={e => {
        if (e.key === 'Enter') e.currentTarget.blur();
        if (e.key === 'Escape') cancelEdit();
        e.stopPropagation();
      }}
      className="h-6 min-w-0 flex-1 rounded-(--radius-xs) border border-hairline-strong bg-surface px-1 type-small text-ink outline-3 outline-focus-ring outline-solid"
    />
  );

  const renderRow = (row: Row) => {
    if ('input' in row)
      return (
        <NameField
          depth={row.depth}
          value={name}
          invalid={tried && !!problem}
          onChange={v => {
            setName(v);
            setTried(false);
            setRefused(null);
          }}
          onSubmit={submit}
          onCancel={cancelCreate}
          // Clicking away keeps a name that will do and drops an empty or unusable one, as an editor's tree does.
          onBlur={() => (typed && !problem ? submit() : cancelCreate())}
        />
      );
    if ('note' in row)
      return (
        <Note depth={row.depth} danger={row.danger}>
          {row.note}
        </Note>
      );

    if ('editing' in row) {
      const isDir = row.editing === 'new-folder';

      return (
        <div
          style={{paddingLeft: 8 + row.depth * 12}}
          className="flex h-full items-center gap-1.5 pr-2"
        >
          <FileThemeIcon
            name={draft.trim() || (isDir ? 'folder' : 'file')}
            dir={isDir}
            size={14}
            className="ml-[18px]"
          />
          {editInput}
        </div>
      );
    }

    const {path, depth, entry: e} = row;
    const open = expanded.has(path);

    if (editing?.kind === 'rename' && editing.path === path)
      return (
        <div
          style={{paddingLeft: 8 + depth * 12}}
          className="flex h-full items-center gap-1.5 pr-2"
        >
          <FileThemeIcon
            name={draft.trim() || e.name}
            dir={e.dir}
            open={open}
            size={14}
            className={e.dir ? undefined : 'ml-[18px]'}
          />
          {editInput}
        </div>
      );

    const newDir = e.dir ? path : parentOf(path);

    return (
      <div className="group/tree relative h-full">
        <ContextMenu>
          <ContextMenuTrigger
            render={
              <button
                type="button"
                title={path}
                data-file-row=""
                aria-expanded={e.dir ? open : undefined}
                aria-current={path === selected ? 'page' : undefined}
                onFocus={() => setCursor(path)}
                ref={el => {
                  if (el) rowRefs.current.set(path, el);
                  else rowRefs.current.delete(path);
                }}
                onClick={ev => {
                  setCursor(path);
                  if (e.dir) toggle(path);
                  else onSelect(path, ev.metaKey || ev.ctrlKey);
                }}
                draggable
                onDragStart={(ev: DragEvent) => {
                  ev.dataTransfer.effectAllowed = 'move';
                  ev.dataTransfer.setData(DRAG_TYPE, path);
                  setDragging(path);
                }}
                onDragEnd={() => {
                  setDragging(null);
                  setDropTarget(null);
                }}
                onDragOver={(ev: DragEvent) => {
                  if (!e.dir || !dragging || !canDropOn(dragging, path)) return;
                  ev.preventDefault();
                  ev.dataTransfer.dropEffect = 'move';
                  setDropTarget(path);
                }}
                onDragLeave={() =>
                  setDropTarget(prev => (prev === path ? null : prev))
                }
                onDrop={(ev: DragEvent) => {
                  ev.preventDefault();
                  ev.stopPropagation();
                  const source = dragging;
                  setDragging(null);
                  setDropTarget(null);
                  if (e.dir && source && canDropOn(source, path))
                    moveRow(source, path);
                }}
                style={{paddingLeft: 8 + depth * 12}}
                className={cn(
                  'flex h-full w-full cursor-pointer items-center gap-1.5 rounded-(--radius-sm) pr-2 text-left type-small text-body-strong transition-colors duration-(--duration-fast) hover:bg-floor-hover data-popup-open:bg-selected data-popup-open:text-ink',
                  path === selected && 'bg-selected text-ink hover:bg-selected',
                  path === dropTarget &&
                    'outline-2 outline-focus-ring outline-solid',
                )}
              />
            }
          >
            {e.dir ? (
              <>
                <ChevronRightIcon
                  size={12}
                  className={cn(
                    'shrink-0 text-muted-soft transition-transform',
                    open && 'rotate-90',
                  )}
                />
                <FileThemeIcon name={e.name} dir open={open} size={14} />
              </>
            ) : (
              <FileThemeIcon name={e.name} size={14} className="ml-[18px]" />
            )}
            <span className="min-w-0 flex-1 truncate">{e.name}</span>
          </ContextMenuTrigger>
          <ContextMenuContent finalFocus={false}>
            <RowMenuContent
              canReveal={!!local()}
              onOpen={e.dir ? undefined : () => onSelect(path, false)}
              onSplit={
                !e.dir && canSplit
                  ? edge => onSelect(path, true, edge)
                  : undefined
              }
              onNewFile={() => startNew('new-file', newDir)}
              onNewFolder={() => startNew('new-folder', newDir)}
              onCopyPath={() => void copyPath(path, 'full')}
              onCopyRelativePath={() => void copyPath(path, 'relative')}
              onReveal={() =>
                local()
                  ?.openFile(path, 'reveal')
                  .catch(err => notify((err as Error).message, 'error'))
              }
              onRename={() => startRename(path)}
              onDuplicate={() => duplicateRow(path)}
              onDelete={() => deleteRow(path)}
            />
          </ContextMenuContent>
        </ContextMenu>
        {/* A folder's own New file, shown on hover or when its row has keyboard focus. */}
        {e.dir && onCreate && (
          <span className="absolute inset-y-0 right-1 hidden items-center group-hover/tree:flex [@media(hover:none)]:flex group-has-[:focus-visible]/tree:flex">
            <Tooltip>
              <TooltipTrigger
                render={
                  <SidebarAction
                    aria-label={`New file in ${e.name}`}
                    onClick={() => startCreate(path)}
                  />
                }
              >
                <PlusIcon size={13} />
              </TooltipTrigger>
              <TooltipContent>New file</TooltipContent>
            </Tooltip>
          </span>
        )}
      </div>
    );
  };

  if (searching)
    return (
      <ContentSearch
        focusSignal={focusSignal}
        onOpen={onSelect}
        onClose={() => setSearching(false)}
      />
    );

  const rootListing = listings.get(rootDir);
  const showEmpty =
    creating !== rootDir &&
    !(editing?.kind !== 'rename' && editing?.dir === rootDir) &&
    Array.isArray(rootListing) &&
    rootListing.length === 0;

  return (
    <>
      <PanelHeader
        title={single ?? 'Files'}
        actions={
          <>
            {onCreate && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <PanelAction
                      aria-label="New file"
                      onClick={() => startCreate(newFileDir())}
                    />
                  }
                >
                  <FilePlusIcon size={13} />
                </TooltipTrigger>
                <TooltipContent>New file</TooltipContent>
              </Tooltip>
            )}
            <Tooltip>
              <TooltipTrigger
                render={
                  <PanelAction
                    aria-label="Collapse all"
                    onClick={() => {
                      setExpanded(new Set());
                      setListings(prev => {
                        const kept = new Map(prev);

                        for (const k of kept.keys()) {
                          if (k !== '' && k !== rootDir) kept.delete(k);
                        }

                        return kept;
                      });
                    }}
                  />
                }
              >
                <ChevronsDownUpIcon size={13} />
              </TooltipTrigger>
              <TooltipContent>Collapse all</TooltipContent>
            </Tooltip>
            <DropdownMenu>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <DropdownMenuTrigger
                      render={<PanelAction aria-label="Explorer options" />}
                    />
                  }
                >
                  <EllipsisIcon size={13} />
                </TooltipTrigger>
                <TooltipContent>Explorer options</TooltipContent>
              </Tooltip>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={reload}>
                  <RotateCwIcon size={13} />
                  Reload files
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuCheckboxItem
                  checked={showDotfiles}
                  onCheckedChange={toggleDotfiles}
                >
                  Show dotfiles
                </DropdownMenuCheckboxItem>
                {isGit && (
                  <DropdownMenuCheckboxItem
                    checked={showIgnored}
                    onCheckedChange={toggleIgnored}
                  >
                    Show git-ignored files
                  </DropdownMenuCheckboxItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        }
      />
      <ContextMenu>
        <ContextMenuTrigger
          render={
            <SidebarScroll
              aria-label="File explorer"
              className="pt-2"
              onKeyDown={onTreeKeyDown}
              onDragOver={ev => {
                if (!dragging || !single) return;
                ev.preventDefault();
                ev.dataTransfer.dropEffect = 'move';
              }}
              onDrop={ev => {
                if (!dragging || !single) return;
                ev.preventDefault();
                const source = dragging;
                setDragging(null);
                if (canDropOn(source, rootDir)) moveRow(source, rootDir);
              }}
            />
          }
        >
          <div ref={treeRef}>
            {showEmpty ? (
              <PanelEmpty
                title="No files yet"
                action={
                  onCreate
                    ? {label: 'New file', onClick: () => startCreate(rootDir)}
                    : undefined
                }
              >
                Files you add or ask the agent to create will show up here.
              </PanelEmpty>
            ) : (
              <VirtualRows
                rows={rows}
                rowHeight={ROW_HEIGHT}
                rowKey={rowKey}
                renderRow={renderRow}
              />
            )}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent finalFocus={false}>
          <RowMenuContent
            canReveal={Boolean(local() && rootDir)}
            onNewFile={() => startNew('new-file', rootDir)}
            onNewFolder={() => startNew('new-folder', rootDir)}
            onCopyPath={
              rootDir ? () => void copyPath(rootDir, 'full') : undefined
            }
            onReveal={
              rootDir
                ? () =>
                    local()
                      ?.openFile(rootDir, 'reveal')
                      .catch(err => notify((err as Error).message, 'error'))
                : undefined
            }
          />
        </ContextMenuContent>
      </ContextMenu>
    </>
  );
}

function rowKey(r: Row): string {
  if ('input' in r) return `input:${r.path}`;
  if ('note' in r) return `note:${r.path}${r.danger ? ':problem' : ''}`;
  if ('editing' in r) return `new:${r.path}`;

  return r.path;
}

/** The new file's name, typed in place of a row: Enter makes it, Escape (or leaving it empty) cancels. */
function NameField({
  depth,
  value,
  invalid,
  onChange,
  onSubmit,
  onCancel,
  onBlur,
}: {
  depth: number;
  value: string;
  invalid: boolean;
  onChange: (v: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
  onBlur: () => void;
}) {
  return (
    <div
      style={{paddingLeft: 8 + depth * 12}}
      className="flex h-full items-center gap-1.5 pr-1"
    >
      <FileThemeIcon
        name={value.trim() || 'file'}
        size={14}
        className="ml-[18px]"
      />
      {/* Styled as a thread's title is when renamed in the sidebar. */}
      <Input
        autoFocus
        aria-label="New file name"
        placeholder="name.ts, or folder/name.ts"
        spellCheck={false}
        value={value}
        onChange={e => onChange(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter') {
            e.preventDefault();
            onSubmit();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            onCancel();
          }
        }}
        onBlur={onBlur}
        aria-invalid={invalid || undefined}
        // Input's md:text-sm is a variant, so it outranks type-small unless the size is restated at md.
        className="h-[22px] min-w-0 flex-1 rounded-(--radius-xs) border-hairline-strong bg-surface px-1 py-0 type-small text-ink outline-3 outline-focus-ring outline-solid placeholder:text-muted-soft focus-visible:border-hairline-strong aria-invalid:border-error-ink aria-invalid:outline-error-ink/25 md:text-(length:--text-small-size)"
      />
    </div>
  );
}

function Note({
  depth,
  danger,
  children,
}: {
  depth: number;
  danger?: boolean;
  children: React.ReactNode;
}) {
  return (
    <p
      style={{paddingLeft: 26 + depth * 12}}
      className={cn(
        'flex h-full items-center pr-2 type-caption',
        danger ? 'text-error-ink' : 'text-muted-soft',
      )}
    >
      {children}
    </p>
  );
}
