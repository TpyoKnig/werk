import {
  FileIcon,
  FilePlusIcon,
  FileSearchIcon,
  FolderIcon,
  FolderTreeIcon,
  TextSearchIcon,
} from 'lucide-react';

import {host} from '@/lib/host';
import {shortcutHint} from '@/lib/shortcuts';

import type {PaletteCommand} from './command-palette';

const QUICK_OPEN_KEY = shortcutHint('quick-open');
const SEARCH_FILES_KEY = shortcutHint('panel-search');
const SHOW_FILES_KEY = shortcutHint('panel-files');

const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);

const CONTEXT = 6;

/** The lines around a match, numbered, with the match's line lit and the searched text marked. */
async function around(path: string, line: number, query: string) {
  const file = await host.readFile(path);
  if (file.type !== 'text')
    return (
      <p className="px-2 py-1 text-xs text-muted-ink">
        {file.type === 'unsupported' ? file.reason : "Can't show this file."}
      </p>
    );
  const lines = file.text.split('\n');
  const from = Math.max(1, line - CONTEXT);
  const to = Math.min(lines.length, line + CONTEXT);
  const caseless = query === query.toLowerCase();

  const mark = (text: string) => {
    const hay = caseless ? text.toLowerCase() : text;
    const at = hay.indexOf(caseless ? query.toLowerCase() : query);
    if (at < 0) return text;

    return (
      <>
        {text.slice(0, at)}
        <mark className="rounded-[2px] bg-primary/35 text-ink">
          {text.slice(at, at + query.length)}
        </mark>
        {text.slice(at + query.length)}
      </>
    );
  };

  return (
    <pre className="max-h-60 overflow-auto border-y border-black/8 bg-black/[0.04] py-1.5 dark:border-white/8 dark:bg-black/30 font-mono text-[12px] leading-5">
      {lines.slice(from - 1, to).map((text, i) => {
        const n = from + i;

        return (
          <div
            key={n}
            className={
              n === line ? 'bg-black/6 text-ink dark:bg-white/8' : 'text-body'
            }
          >
            <span className="inline-block w-12 pr-3 text-right text-muted-ink select-none">
              {n}
            </span>
            {n === line ? mark(text) : text}
          </div>
        );
      })}
    </pre>
  );
}

/** The project's files, as the palette opens them: a file in its tab, a folder in the right panel's tree. */
export interface ProjectFiles {
  open: (path: string) => void;
  show: (dir?: string) => void;
  /** Opens the file tree's name field for a new file. */
  create: () => void;
}

/** Lines inside the folder's files that contain the text; picking one opens its file. */
function searchIn(dir: string, open: ProjectFiles['open']) {
  return async (query: string): Promise<PaletteCommand[]> =>
    (await host.searchCode(dir, query)).map(m => {
      // Paths are relative to the folder being searched, so they stay short.
      const shown = dir ? m.path.slice(dir.length + 1) : m.path;

      return {
        id: `code:${m.path}:${m.line}`,
        group: 'In files',
        label: m.text || ' ',
        labelClassName: 'font-mono text-[12px]',
        icon: <TextSearchIcon />,
        detail: `${shown}:${m.line}`,
        run: () => open(m.path),
        expand: () => around(m.path, m.line, query),
      };
    });
}

/** Files in the folder whose path matches what's typed; picking one opens it. */
function filesIn(dir: string, open: ProjectFiles['open']) {
  return async (query: string): Promise<PaletteCommand[]> =>
    (await host.searchFiles(dir, query)).map(path => {
      // Paths are relative to the folder being searched, so they stay short.
      const shown = dir ? path.slice(dir.length + 1) : path;
      const cut = shown.lastIndexOf('/');

      return {
        id: `file:${path}`,
        group: 'Files',
        label: shown.slice(cut + 1),
        icon: <FileIcon />,
        detail: cut > 0 ? shown.slice(0, cut) : undefined,
        run: () => open(path),
      };
    });
}

/** One folder of the project, read with listDir: folders drill in, files open. */
function folder(dir: string, files: ProjectFiles) {
  return async (): Promise<PaletteCommand[]> => {
    const entries = await host.listDir(dir).catch(() => []);

    return [
      ...(dir
        ? [
            {
              id: `open:${dir}`,
              group: 'Folder',
              label: 'Show this folder in Files',
              icon: <FolderTreeIcon />,
              run: () => files.show(dir),
            },
          ]
        : []),
      ...entries.map((e): PaletteCommand =>
        e.dir
          ? {
              id: join(dir, e.name),
              group: 'Files',
              label: e.name,
              icon: <FolderIcon />,
              placeholder: `Search ${e.name} by name or contents…`,
              items: folder(join(dir, e.name), files),
              search: searchIn(join(dir, e.name), files.open),
            }
          : {
              id: join(dir, e.name),
              group: 'Files',
              label: e.name,
              icon: <FileIcon />,
              run: () => files.open(join(dir, e.name)),
            },
      ),
    ];
  };
}

/** The palette's explorer rows, for when a thread (with a local checkout) is open. */
export function explorerCommands(files: ProjectFiles): PaletteCommand[] {
  return [
    {
      id: 'explorer:files',
      group: 'Explorer',
      label: 'Search file names…',
      icon: <FileSearchIcon />,
      meta: QUICK_OPEN_KEY,
      keywords: 'find files go to open quick',
      placeholder: 'Search the workspace’s files by name…',
      emptyHint: 'Type to search files by name.',
      items: async () => [],
      search: filesIn('', files.open),
    },
    {
      id: 'explorer:search',
      group: 'Explorer',
      label: 'Search file contents…',
      icon: <TextSearchIcon />,
      meta: SEARCH_FILES_KEY,
      keywords: 'code grep find in files text',
      placeholder: 'Search inside the workspace’s files…',
      emptyHint: 'Type to search inside files.',
      items: async () => [],
      search: searchIn('', files.open),
    },
    {
      id: 'explorer:browse',
      group: 'Explorer',
      label: 'Browse files…',
      icon: <FolderIcon />,
      keywords: 'explorer open file',
      placeholder: 'Search files by name or contents…',
      items: folder('', files),
      search: searchIn('', files.open),
    },
    {
      id: 'explorer:new',
      group: 'Explorer',
      label: 'New file…',
      icon: <FilePlusIcon />,
      keywords: 'create add file',
      run: () => files.create(),
    },
    {
      id: 'explorer:open',
      group: 'Explorer',
      label: 'Show files',
      icon: <FolderTreeIcon />,
      meta: SHOW_FILES_KEY,
      keywords: 'files tree explorer panel',
      run: () => files.show(),
    },
  ];
}
