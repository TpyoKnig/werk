/** A changed file in Code review's folder tree. */
export interface TreeFile {
  kind: 'file';
  path: string;
  /** Its name, without its folder. */
  name: string;
  additions: number;
  deletions: number;
  /** How many findings are on it. */
  findings: number;
}

/**
 * A folder in the tree. A chain of folders that each hold only one folder is one node (`packages/cli/src`), so the tree
 * doesn't step through folders with nothing else in them.
 */
export interface TreeFolder {
  kind: 'folder';
  /** The full folder path: what it's known by when folded. */
  path: string;
  /** Its name, or the chain of names it stands for, joined by `/`. */
  name: string;
  children: TreeNode[];
  /** Totals of the files under it. */
  additions: number;
  deletions: number;
  findings: number;
}

export type TreeNode = TreeFile | TreeFolder;

/**
 * The changed files as a folder tree: folders first, then files, each alphabetically; single-folder chains compressed
 * into one node; each folder with the totals of what's under it. `findings` counts findings by path.
 */
export function fileTree(
  files: readonly {path: string; additions: number; deletions: number}[],
  findings: ReadonlyMap<string, number> = new Map(),
): TreeNode[] {
  const root: TreeFolder = folder('', '');

  for (const f of files) {
    const parts = f.path.split('/');
    const name = parts.pop() ?? f.path;
    let at = root;

    for (const part of parts) {
      const path = at.path ? `${at.path}/${part}` : part;
      let next = at.children.find(
        (c): c is TreeFolder => c.kind === 'folder' && c.name === part,
      );

      if (!next) {
        next = folder(path, part);
        at.children.push(next);
      }

      at = next;
    }

    at.children.push({
      kind: 'file',
      path: f.path,
      name,
      additions: f.additions,
      deletions: f.deletions,
      findings: findings.get(f.path) ?? 0,
    });
  }

  return finish(root).children;
}

const folder = (path: string, name: string): TreeFolder => ({
  kind: 'folder',
  path,
  name,
  children: [],
  additions: 0,
  deletions: 0,
  findings: 0,
});

/** Folders before files; then by name, ignoring case, with numbers in order (`step2` before `step10`). */
function byName(a: TreeNode, b: TreeNode): number {
  if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;
  const order = a.name.localeCompare(b.name, 'en', {
    numeric: true,
    sensitivity: 'base',
  });

  if (order !== 0 || a.name === b.name) return order;

  return a.name < b.name ? -1 : 1;
}

/** Sorts a folder, compresses its single-folder chains and adds up its totals, all the way down. */
function finish(node: TreeFolder): TreeFolder {
  const children = node.children
    .map(c => (c.kind === 'folder' ? compress(finish(c)) : c))
    .sort(byName);

  let additions = 0;
  let deletions = 0;
  let findings = 0;

  for (const c of children) {
    additions += c.additions;
    deletions += c.deletions;
    findings += c.findings;
  }

  return {...node, children, additions, deletions, findings};
}

/** A folder whose only child is a folder becomes one node with both names. */
function compress(node: TreeFolder): TreeFolder {
  const only = node.children.length === 1 ? node.children[0] : undefined;
  if (only?.kind !== 'folder') return node;

  return {...only, name: `${node.name}/${only.name}`};
}
