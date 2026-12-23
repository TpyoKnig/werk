import {CheckIcon, ChevronDownIcon, ChevronRightIcon} from 'lucide-react';
import {useState} from 'react';

import {cn} from '@/lib/utils';

import {fileTree, type TreeFile, type TreeNode} from './file-tree';

/**
 * The PR's changed files down Code review's side, as a folder tree: folders open to start with, each file with its
 * lines added and removed and a mark when findings are on it. A click on a file scrolls to its card. The guide's notes
 * stay on the cards.
 */
export function FileTreeList({
  files,
  findings,
  viewed,
  onPick,
}: {
  files: readonly {path: string; additions: number; deletions: number}[];
  /** How many findings are on each file. */
  findings: ReadonlyMap<string, number>;
  viewed: ReadonlySet<string>;
  onPick: (path: string) => void;
}) {
  const tree = fileTree(files, findings);
  // Folders folded by hand; every other one is open.
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set());

  const toggle = (path: string) =>
    setFolded(prev => {
      const next = new Set(prev);
      if (!next.delete(path)) next.add(path);

      return next;
    });

  return (
    <section aria-label="Files" className="flex flex-col gap-2">
      <header className="flex items-baseline gap-2">
        <h2 className="text-[13px] font-semibold text-ink">Files</h2>
        <span className="text-[12px] text-muted-soft tabular-nums">
          {files.length}
        </span>
      </header>
      <ul aria-label="Changed files" className="flex flex-col">
        <Nodes
          nodes={tree}
          depth={0}
          folded={folded}
          viewed={viewed}
          onToggle={toggle}
          onPick={onPick}
        />
      </ul>
    </section>
  );
}

function Nodes({
  nodes,
  depth,
  folded,
  viewed,
  onToggle,
  onPick,
}: {
  nodes: TreeNode[];
  depth: number;
  folded: ReadonlySet<string>;
  viewed: ReadonlySet<string>;
  onToggle: (path: string) => void;
  onPick: (path: string) => void;
}) {
  const indent = depth * 12 + 4;

  return nodes.map(n => {
    if (n.kind === 'file')
      return (
        <li key={n.path}>
          <FileRow
            file={n}
            seen={viewed.has(n.path)}
            // Lines up with a folder's name, past its chevron.
            indent={indent + 18}
            onPick={() => onPick(n.path)}
          />
        </li>
      );

    const open = !folded.has(n.path);

    return (
      <li key={n.path}>
        <button
          type="button"
          title={n.path}
          style={{paddingLeft: indent}}
          aria-expanded={open}
          onClick={() => onToggle(n.path)}
          className="flex h-7 w-full cursor-pointer items-center gap-1 rounded-(--radius-control) pr-2 text-left text-muted-ink transition-colors hover:bg-floor-hover hover:text-ink"
        >
          {open ? (
            <ChevronDownIcon size={14} className="shrink-0" />
          ) : (
            <ChevronRightIcon size={14} className="shrink-0" />
          )}
          <span className="min-w-0 flex-1 truncate font-mono text-[12px]">
            {n.name}
          </span>
          {!open && <FindingMark count={n.findings} />}
        </button>
        {open && (
          <ul className="flex flex-col">
            <Nodes
              nodes={n.children}
              depth={depth + 1}
              folded={folded}
              viewed={viewed}
              onToggle={onToggle}
              onPick={onPick}
            />
          </ul>
        )}
      </li>
    );
  });
}

function FileRow({
  file,
  seen,
  indent,
  onPick,
}: {
  file: TreeFile;
  seen: boolean;
  indent: number;
  onPick: () => void;
}) {
  return (
    <button
      type="button"
      title={file.path}
      style={{paddingLeft: indent}}
      onClick={onPick}
      className="flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-(--radius-control) pr-2 text-left transition-colors hover:bg-floor-hover"
    >
      <span
        className={cn(
          'min-w-0 flex-1 truncate font-mono text-[12px]',
          seen ? 'text-muted-ink' : 'text-ink',
        )}
      >
        {file.name}
      </span>
      <FindingMark count={file.findings} />
      {seen && (
        <CheckIcon
          size={12}
          className="shrink-0 text-success-ink"
          aria-label="Viewed"
        />
      )}
      <span className="flex shrink-0 gap-1.5 font-mono text-[11px] tabular-nums">
        <span className="text-diff-insert-ink">+{file.additions}</span>
        <span className="text-diff-delete-ink">−{file.deletions}</span>
      </span>
    </button>
  );
}

/** A small mark saying how many findings are on a file, or under a folded folder. */
function FindingMark({count}: {count: number}) {
  if (count === 0) return null;

  return (
    <span
      className="flex shrink-0 items-center gap-0.5 font-mono text-[11px] text-warning-ink tabular-nums"
      title={count === 1 ? '1 finding' : `${count} findings`}
      aria-label={count === 1 ? '1 finding' : `${count} findings`}
    >
      <span className="size-1.5 rounded-full bg-warning-ink" />
      {count}
    </span>
  );
}
