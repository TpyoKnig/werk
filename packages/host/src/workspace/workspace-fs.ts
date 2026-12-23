import {spawn} from 'node:child_process';
import {existsSync, statSync} from 'node:fs';
import {mkdir, readdir, readFile, stat, writeFile} from 'node:fs/promises';
import {dirname, extname, join, posix, relative} from 'node:path';

import type {
  CodeMatch,
  DirEntry,
  FileArtifact,
} from '@n8n-werk/protocol/host-api/artifacts';
import type {
  ListDirOptions,
  SearchOptions,
} from '@n8n-werk/protocol/host-api/inputs';
import {fileView} from '@n8n-werk/protocol/host-api/preview';

import type {AppContext} from '../app-context';
import {localGitCall} from '../git/git-host';
import {locateFile} from '../locate-file';
import {ripgrepArgs} from '../search-args';

/** Past these a file isn't shown in a tab: open it in its own app instead. */
const MAX_TEXT_BYTES = 5 * 1024 * 1024;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_MATCHES = 200;
const MAX_FILES_LISTED = 200_000;
const MAX_FILE_MATCHES = 100;

const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
};

const IMAGE_ASSET_EXTS = new Set(Object.keys(IMAGE_TYPES));
const MAX_IMAGE_ASSET_BYTES = 10 * 1024 * 1024;

/** Text has no NUL bytes in its first 8 KB; binaries nearly always do. */
const looksBinary = (buf: Uint8Array): boolean =>
  Buffer.from(buf.subarray(0, 8192)).includes(0);

export interface WorkspaceMount {
  name: string;
  path: string;
}

export interface WorkspaceLocation {
  folder: string;
  relative: string;
}

export type WorkspaceSaveResult =
  | {saved: true; where: WorkspaceLocation}
  | {saved: false; text: string};

/**
 * Placement-agnostic workspace file operations. Both local mounts and cloud sandboxes implement this contract so
 * handlers don't branch on placement for reading, saving, listing, or searching project files.
 */
export interface WorkspaceFS {
  readonly kind: 'local' | 'cloud';
  readonly folderCount: number;
  findFile(path: string): Promise<(WorkspaceLocation & {dir?: boolean}) | null>;
  readFile(path: string, mode?: 'source'): Promise<FileArtifact>;
  saveFile(
    path: string,
    text: string,
    expected: string | null,
  ): Promise<WorkspaceSaveResult>;
  saveFileAsset(path: string, base64: string): Promise<WorkspaceLocation>;
  listDir(path: string, options?: ListDirOptions): Promise<DirEntry[]>;
  searchCode(
    path: string,
    query: string,
    options?: SearchOptions,
  ): Promise<CodeMatch[]>;
  searchFiles(path: string, query: string): Promise<string[]>;
}

/** Subsequence match, scored so prefix and word-start hits rank first; -1 for no match. */
function fuzzy(q: string, t: string): number {
  const at = t.indexOf(q);
  if (at === 0) return 1000;
  if (at > 0) return (/[\s/._-]/.test(t[at - 1]!) ? 800 : 500) - at;
  let i = 0;
  let s = 0;

  for (let j = 0; j < t.length && i < q.length; j++)
    if (t[j] === q[i]) {
      s += j === 0 || /[\s/._-]/.test(t[j - 1]!) ? 10 : 1;
      i++;
    }

  return i === q.length ? s : -1;
}

/** How well a path matches a file-name search: hits in the file's own name beat hits in its folders. */
function pathScore(query: string, path: string): number {
  const q = query.toLowerCase().replace(/\s+/g, '');
  const p = path.toLowerCase();
  const name = p.slice(p.lastIndexOf('/') + 1);
  const inName = fuzzy(q, name);
  if (inName >= 0) return 10_000 + inName - name.length;
  const inPath = fuzzy(q, p);

  return inPath < 0 ? -1 : inPath - p.length / 100;
}

/** Shared artifact classification pipeline for local and cloud file reads. */
async function classifyFileArtifact(opts: {
  where: WorkspaceLocation;
  abs: string;
  size: number;
  isDir?: boolean;
  mode?: 'source';
  previewStage: AppContext['previewStage'];
  stageMediaUrl: () => Promise<string | undefined>;
  readBytes: () => Promise<Uint8Array>;
  readText: () => Promise<string | null>;
}): Promise<FileArtifact> {
  const {where, abs, size, previewStage} = opts;
  if (opts.isDir)
    return {
      ...where,
      type: 'unsupported',
      reason: "It's a folder.",
      dir: true,
    };

  const ext = extname(abs).toLowerCase();
  const image = IMAGE_TYPES[ext];
  const view = fileView(abs);

  if (
    view?.kind === 'pdf' ||
    view?.kind === 'video' ||
    view?.kind === 'audio'
  ) {
    const url = await opts.stageMediaUrl();
    if (url) return {...where, type: view.kind, url};
    if (size > MAX_IMAGE_BYTES)
      return {
        ...where,
        type: 'unsupported',
        reason: 'This file is too big to show here.',
      };
  }

  if (image) {
    if (size > MAX_IMAGE_BYTES)
      return {
        ...where,
        type: 'unsupported',
        reason: 'This image is too big to show here.',
      };
    const bytes = await opts.readBytes();

    return {
      ...where,
      type: 'image',
      url: `data:${image};base64,${Buffer.from(bytes).toString('base64')}`,
    };
  }

  if (size > MAX_TEXT_BYTES)
    return {
      ...where,
      type: 'unsupported',
      reason: 'This file is too big to show here.',
    };

  const text = await opts.readText();
  if (text === null)
    return {
      ...where,
      type: 'unsupported',
      reason: "It's a folder.",
      dir: true,
    };

  if (text.slice(0, 8192).includes('\0'))
    return {
      ...where,
      type: 'unsupported',
      reason: "This file isn't text.",
    };

  // Pages are served sandboxed with no network, like an attached HTML file, so the file can't reach the app.
  if (opts.mode !== 'source' && (ext === '.html' || ext === '.htm'))
    return {...where, type: 'html', url: previewStage.page(text)};

  return {...where, type: 'text', text};
}

/** ripgrep over a local folder (see ripgrepArgs), stopped after MAX_MATCHES lines. Paths come back relative to cwd. */
function ripgrep(
  cwd: string,
  query: string,
  options?: SearchOptions,
  hidden = true,
): Promise<CodeMatch[]> {
  return new Promise((resolve, reject) => {
    const rg = spawn('rg', ripgrepArgs(query, options, {hidden}), {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const matches: CodeMatch[] = [];
    let rest = '';
    let stderr = '';

    rg.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (matches.length >= MAX_MATCHES) return;
      const lines = (rest + chunk).split('\n');
      rest = lines.pop() ?? '';

      for (const l of lines) {
        const m = /^(.*?):(\d+):(.*)$/.exec(l);
        if (!m) continue;
        matches.push({
          path: m[1]!.replace(/^\.\//, ''),
          line: Number(m[2]),
          text: m[3]!.trim(),
        });

        if (matches.length >= MAX_MATCHES) {
          rg.kill();
          break;
        }
      }
    });

    rg.stderr.setEncoding('utf8').on('data', (c: string) => (stderr += c));
    rg.on('error', err =>
      reject(
        (err as NodeJS.ErrnoException).code === 'ENOENT'
          ? new Error('Code search needs ripgrep (rg) installed.')
          : err,
      ),
    );

    // 0: matches, 1: none, a signal: we had enough and stopped it.
    rg.on('close', (code, signal) =>
      code === 0 || code === 1 || signal
        ? resolve(matches)
        : reject(new Error(stderr.trim() || `ripgrep exited with ${code}`)),
    );
  });
}

/** Runs `rg --files`; entries in `globs` are -g globs, except '--no-ignore'. */
function rgFiles(
  cwd: string,
  globs: string[],
  hidden = true,
): Promise<string[]> {
  const args = ['--files', ...(hidden ? ['--hidden'] : []), '--color=never'];

  for (const g of globs)
    if (g === '--no-ignore') args.push(g);
    else args.push('-g', g);

  return new Promise((resolve, reject) => {
    const rg = spawn('rg', [...args, '.'], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const files: string[] = [];
    let rest = '';
    let stderr = '';

    rg.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (files.length >= MAX_FILES_LISTED) return;
      const lines = (rest + chunk).split('\n');
      rest = lines.pop() ?? '';

      for (const l of lines) {
        if (l)
          files.push(
            l
              .replace(/^\.[\\/]/, '')
              .split('\\')
              .join('/'),
          );

        if (files.length >= MAX_FILES_LISTED) {
          rg.kill();
          break;
        }
      }
    });

    rg.stderr.setEncoding('utf8').on('data', (c: string) => (stderr += c));
    rg.on('error', err =>
      reject(
        (err as NodeJS.ErrnoException).code === 'ENOENT'
          ? new Error('File search needs ripgrep (rg) installed.')
          : err,
      ),
    );

    // 0: files, 1: none, 2: some unreadable (still a list), a signal: we had enough.
    rg.on('close', (code, signal) =>
      code === 0 || code === 1 || code === 2 || signal
        ? resolve(files)
        : reject(new Error(stderr.trim() || `ripgrep exited with ${code}`)),
    );
  });
}

/**
 * Every file in a local folder, as ripgrep sees them (honouring .gitignore, .git out). Git folders include hidden files
 * plus gitignored `.env*` files; gitless folders skip dotfiles/dotfolders so internal state like `.n8n-loop` stays hidden.
 */
async function listLocalFiles(cwd: string, hidden = true): Promise<string[]> {
  const files = await rgFiles(cwd, ['!.git'], hidden);
  if (!hidden) return files;
  const seen = new Set(files);
  const env = await rgFiles(cwd, [
    '--no-ignore',
    '.env*',
    '!**/.git',
    '!**/node_modules',
    '!**/dist',
    '!**/build',
    '!**/.turbo',
  ]).catch(() => []);

  for (const f of env) if (!seen.has(f)) files.push(f);

  return files;
}

/** True when `dir` (or an ancestor) has a `.git` entry (repo or worktree). */
function isInGitRepo(dir: string): boolean {
  let cur = dir;

  while (true) {
    if (existsSync(join(cur, '.git'))) return true;
    const parent = dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

/**
 * Which of `names` (direct children of `dir`) git ignores, via `git check-ignore`. Empty when `dir` isn't in a git
 * repo, or git can't be run: nothing is hidden then.
 */
function gitIgnored(dir: string, names: string[]): Promise<Set<string>> {
  if (names.length === 0) return Promise.resolve(new Set());

  return new Promise(resolve => {
    let done = false;

    const finish = (ignored: Set<string>) => {
      if (!done) {
        done = true;
        resolve(ignored);
      }
    };

    const args = ['check-ignore', '--stdin'];
    // As every local git: hardened in a PR review's checkout.
    const call = localGitCall(dir, args);
    const git = spawn('git', [...call.config, ...args], {
      cwd: dir,
      env: call.env,
      stdio: ['pipe', 'pipe', 'ignore'],
    });

    let out = '';
    git.stdout.setEncoding('utf8').on('data', (c: string) => (out += c));
    git.on('error', () => finish(new Set()));
    git.on('close', () => finish(new Set(out.split('\n').filter(Boolean))));
    git.stdin.write(`${names.join('\n')}\n`);
    git.stdin.end();
  });
}

export class LocalWorkspaceFS implements WorkspaceFS {
  readonly kind = 'local' as const;

  constructor(
    private readonly mounts: WorkspaceMount[],
    private readonly previewStage: AppContext['previewStage'],
  ) {}

  get folderCount(): number {
    return this.mounts.length;
  }

  private find(path: string, missingToo = false) {
    const file = locateFile(this.mounts, path);
    if (!file || (!missingToo && !existsSync(file.absolute))) return null;

    return {
      ...file,
      folder: this.mounts.find(m => m.path === file.root)?.name ?? '',
    };
  }

  private folderPath(path: string): string {
    const root = this.mounts.find(m => m.name === path)?.path;
    const abs = root ?? locateFile(this.mounts, path)?.absolute;
    if (!abs) throw new Error(`${path} isn't in this project.`);

    return abs;
  }

  private searchDirs(path: string): Array<{name: string; abs: string}> {
    return path
      ? [{name: path, abs: this.folderPath(path)}]
      : this.mounts.map(m => ({name: m.name, abs: m.path}));
  }

  async findFile(
    path: string,
  ): Promise<(WorkspaceLocation & {dir?: boolean}) | null> {
    const file = this.find(path);
    if (!file) return null;

    return {
      folder: file.folder,
      relative: relative(file.root, file.absolute).split('\\').join('/'),
      ...(statSync(file.absolute, {throwIfNoEntry: false})?.isDirectory() && {
        dir: true,
      }),
    };
  }

  async readFile(path: string, mode?: 'source'): Promise<FileArtifact> {
    const file = this.find(path);
    if (!file) throw new Error(`${path} isn't in this project.`);
    const where: WorkspaceLocation = {
      folder: file.folder,
      relative: relative(file.root, file.absolute).split('\\').join('/'),
    };

    const info = await stat(file.absolute);

    return classifyFileArtifact({
      mode,
      where,
      abs: file.absolute,
      size: info.size,
      isDir: !info.isFile(),
      previewStage: this.previewStage,
      stageMediaUrl: async () =>
        (await this.previewStage.localFile(file.absolute)) ?? undefined,
      readBytes: () => readFile(file.absolute),
      readText: async () => {
        const body = await readFile(file.absolute);

        return looksBinary(body) ? '\0' : body.toString('utf8');
      },
    });
  }

  async saveFile(
    path: string,
    text: string,
    expected: string | null,
  ): Promise<WorkspaceSaveResult> {
    const creating = expected === null;
    const file = this.find(path, creating);
    if (!file) throw new Error(`${path} isn't in this project.`);

    if (creating) {
      await mkdir(dirname(file.absolute), {recursive: true});

      try {
        await writeFile(file.absolute, text, {encoding: 'utf8', flag: 'wx'});
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        if ((await stat(file.absolute)).isDirectory())
          throw new Error(`${path} is a folder.`);

        return {saved: false, text: await readFile(file.absolute, 'utf8')};
      }
    } else {
      const now = await readFile(file.absolute, 'utf8');
      if (now !== expected) return {saved: false, text: now};
      await writeFile(file.absolute, text, 'utf8');
    }

    return {
      saved: true,
      where: {
        folder: file.folder,
        relative: relative(file.root, file.absolute).split('\\').join('/'),
      },
    };
  }

  async saveFileAsset(
    path: string,
    base64: string,
  ): Promise<WorkspaceLocation> {
    const ext = extname(path).toLowerCase();
    if (!IMAGE_ASSET_EXTS.has(ext))
      throw new Error(`Unsupported image type: ${ext || 'unknown'}`);

    const bytes = Buffer.from(base64, 'base64');
    if (bytes.length === 0 || bytes.length > MAX_IMAGE_ASSET_BYTES)
      throw new Error('Image asset must be between 1 byte and 10 MB.');

    const stem = path.slice(0, -ext.length);

    for (let attempt = 0; attempt < 50; attempt++) {
      const candidate = attempt === 0 ? path : `${stem}-${attempt + 1}${ext}`;
      const file = this.find(candidate, true);
      if (!file) throw new Error(`${path} isn't in this project.`);
      await mkdir(dirname(file.absolute), {recursive: true});

      try {
        await writeFile(file.absolute, bytes, {flag: 'wx'});

        return {
          folder: file.folder,
          relative: relative(file.root, file.absolute).split('\\').join('/'),
        };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw err;
      }
    }

    throw new Error(`Could not find an unused filename for ${path}.`);
  }

  async listDir(path: string, options?: ListDirOptions): Promise<DirEntry[]> {
    if (!path) return this.mounts.map(m => ({name: m.name, dir: true}));
    const abs = this.folderPath(path);

    let entries;

    try {
      entries = await readdir(abs, {withFileTypes: true});
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return [];
      throw err;
    }

    let kept = entries.filter(e => e.name !== '.git' && e.name !== '.DS_Store');

    // Default to hiding dotfiles on gitless folders when callers don't specify `options.dotfiles` (e.g. command palette).
    const showDotfiles = options?.dotfiles ?? isInGitRepo(abs);
    if (!showDotfiles) kept = kept.filter(e => !e.name.startsWith('.'));

    const ignored =
      options?.ignored === false
        ? await gitIgnored(
            abs,
            kept.map(e => e.name),
          )
        : new Set<string>();

    const list = await Promise.all(
      kept
        .filter(e => !ignored.has(e.name))
        .map(async e => ({
          name: e.name,
          dir:
            e.isDirectory() ||
            (e.isSymbolicLink() &&
              (await stat(join(abs, e.name)).then(
                s => s.isDirectory(),
                () => false,
              ))),
        })),
    );

    return list.sort((a, b) =>
      a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1,
    );
  }

  async searchCode(
    path: string,
    query: string,
    options?: SearchOptions,
  ): Promise<CodeMatch[]> {
    const out: CodeMatch[] = [];

    for (const {name, abs} of this.searchDirs(path)) {
      if (out.length >= MAX_MATCHES) break;
      const hidden = isInGitRepo(abs);
      for (const m of await ripgrep(abs, query, options, hidden))
        out.push({...m, path: `${name}/${m.path.split('\\').join('/')}`});
    }

    return out.slice(0, MAX_MATCHES);
  }

  async searchFiles(path: string, query: string): Promise<string[]> {
    const scored: {path: string; s: number}[] = [];

    for (const {name, abs} of this.searchDirs(path)) {
      const hidden = isInGitRepo(abs);

      for (const f of await listLocalFiles(abs, hidden)) {
        const s = pathScore(query, f);
        if (s >= 0) scored.push({path: `${name}/${f}`, s});
      }
    }

    return scored
      .sort((a, b) => b.s - a.s)
      .slice(0, MAX_FILE_MATCHES)
      .map(x => x.path);
  }
}

type CloudSandbox = ReturnType<AppContext['cloud']['sandbox']>;

export class CloudWorkspaceFS implements WorkspaceFS {
  readonly kind = 'cloud' as const;

  constructor(
    private readonly box: CloudSandbox,
    private readonly previewStage: AppContext['previewStage'],
  ) {}

  get folderCount(): number {
    return this.box.mounts.length;
  }

  private async resolve(path: string, missingToo = false) {
    const resolveMount = (p: string): string | null => {
      if (posix.isAbsolute(p)) return posix.normalize(p);
      const norm = posix.normalize(p).replace(/^\/+/, '');
      const cut = norm.indexOf('/');
      const head = cut === -1 ? norm : norm.slice(0, cut);
      const rest = cut === -1 ? '' : norm.slice(cut + 1);
      const byName = this.box.mounts.find(m => m.name === head);
      if (byName) return rest ? posix.resolve(byName.path, rest) : byName.path;

      try {
        return this.box.resolve(p);
      } catch {
        return null;
      }
    };

    const abs = resolveMount(path);
    if (!abs) return null;

    const mount = this.box.mounts.find(
      m => abs === m.path || abs.startsWith(`${m.path}/`),
    );

    if (!mount) return null;
    const info = await this.box.stat(abs).catch(() => undefined);
    if (!info && !missingToo) return null;

    return {
      abs,
      info,
      where: {folder: mount.name, relative: posix.relative(mount.path, abs)},
    };
  }

  private folderPath(path: string): string {
    const norm = posix.normalize(path).replace(/^\/+|\/+$/g, '');
    const cut = norm.indexOf('/');
    const head = cut === -1 ? norm : norm.slice(0, cut);
    const rest = cut === -1 ? '' : norm.slice(cut + 1);
    const mount = this.box.mounts.find(m => m.name === head);
    if (!mount) throw new Error(`${path} isn't in this project.`);
    const abs = rest ? posix.resolve(mount.path, rest) : mount.path;
    if (abs !== mount.path && !abs.startsWith(`${mount.path}/`))
      throw new Error(`${path} isn't in this project.`);

    return abs;
  }

  private searchDirs(path: string): Array<{name: string; abs: string}> {
    return path
      ? [{name: path, abs: this.folderPath(path)}]
      : this.box.mounts.map(m => ({name: m.name, abs: m.path}));
  }

  async findFile(
    path: string,
  ): Promise<(WorkspaceLocation & {dir?: boolean}) | null> {
    const found = await this.resolve(path);
    if (!found) return null;
    const isDir = await this.box
      .readDir(found.abs)
      .then(() => true)
      .catch(() => false);

    return {...found.where, ...(isDir && {dir: true})};
  }

  async readFile(path: string, mode?: 'source'): Promise<FileArtifact> {
    const found = await this.resolve(path);
    if (!found) throw new Error(`${path} isn't in this thread.`);

    return classifyFileArtifact({
      mode,
      where: found.where,
      abs: found.abs,
      size: found.info?.size ?? 0,
      previewStage: this.previewStage,
      stageMediaUrl: async () => {
        if ((found.info?.size ?? 0) > MAX_IMAGE_BYTES) return undefined;
        const bytes = await this.box.readAbsoluteBytes(found.abs);

        return (await this.previewStage.file(found.abs, bytes)) ?? undefined;
      },
      readBytes: () => this.box.readAbsoluteBytes(found.abs),
      readText: () => this.box.readAbsolute(found.abs).catch(() => null),
    });
  }

  async saveFile(
    path: string,
    text: string,
    expected: string | null,
  ): Promise<WorkspaceSaveResult> {
    const creating = expected === null;
    const found = await this.resolve(path, creating);
    if (!found) throw new Error(`${path} isn't in this thread.`);

    if (!creating || found.info) {
      const now = await this.box.readAbsolute(found.abs);
      if (now !== expected) return {saved: false, text: now};
    }

    await this.box.writeFile(found.abs, text);

    return {saved: true, where: found.where};
  }

  async saveFileAsset(
    path: string,
    base64: string,
  ): Promise<WorkspaceLocation> {
    const ext = extname(path).toLowerCase();
    if (!IMAGE_ASSET_EXTS.has(ext))
      throw new Error(`Unsupported image type: ${ext || 'unknown'}`);

    const bytes = Buffer.from(base64, 'base64');
    if (bytes.length === 0 || bytes.length > MAX_IMAGE_ASSET_BYTES)
      throw new Error('Image asset must be between 1 byte and 10 MB.');

    const stem = path.slice(0, -ext.length);
    let chosen: NonNullable<
      Awaited<ReturnType<CloudWorkspaceFS['resolve']>>
    > | null = null;

    for (let attempt = 0; attempt < 50; attempt++) {
      const candidate = attempt === 0 ? path : `${stem}-${attempt + 1}${ext}`;
      const found = await this.resolve(candidate, true);
      if (!found) throw new Error(`${path} isn't in this thread.`);

      if (!found.info) {
        chosen = found;
        break;
      }
    }

    if (!chosen)
      throw new Error(`Could not find an unused filename for ${path}.`);

    const tmp = `${chosen.abs}.b64.tmp`;
    await this.box.writeFile(tmp, base64);
    const sq = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
    const res = await this.box.exec(
      `mkdir -p ${sq(posix.dirname(chosen.abs))} && base64 -d ${sq(tmp)} > ${sq(chosen.abs)} && rm -f ${sq(tmp)}`,
    );

    if (res.exitCode !== 0) {
      await this.box.exec(`rm -f ${sq(tmp)}`).catch(() => {});
      throw new Error(res.output || 'Failed to save image asset.');
    }

    return chosen.where;
  }

  async listDir(path: string): Promise<DirEntry[]> {
    if (!path) return this.box.mounts.map(m => ({name: m.name, dir: true}));
    const abs = this.folderPath(path);
    const entries = await this.box.readDir(abs);

    return entries
      .filter(e => e.name !== '.git' && e.name !== '.DS_Store')
      .map(e => ({name: e.name, dir: e.dir}))
      .sort((a, b) =>
        a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1,
      );
  }

  async searchCode(path: string, query: string): Promise<CodeMatch[]> {
    const out: CodeMatch[] = [];
    const sq = `'${query.replaceAll("'", "'\\''")}'`;
    const cmd =
      `if command -v rg >/dev/null 2>&1; then ` +
      `rg --line-number --no-heading --with-filename --color=never --fixed-strings --smart-case --max-columns=300 --max-count=20 --hidden -g '!.git' -- ${sq} . | head -n ${MAX_MATCHES}; ` +
      `else grep -rnI -F --exclude-dir=.git --exclude-dir=node_modules -- ${sq} . | head -n ${MAX_MATCHES}; fi`;

    for (const {name, abs} of this.searchDirs(path)) {
      if (out.length >= MAX_MATCHES) break;
      const res = await this.box.exec(cmd, {cwd: abs, timeoutMs: 15_000});

      for (const line of res.output.split('\n')) {
        if (out.length >= MAX_MATCHES) break;
        const m = /^(.*?):(\d+):(.*)$/.exec(line);
        if (!m) continue;
        out.push({
          path: `${name}/${m[1]!.replace(/^\.\//, '')}`,
          line: Number(m[2]),
          text: m[3]!.trim(),
        });
      }
    }

    return out.slice(0, MAX_MATCHES);
  }

  async searchFiles(path: string, query: string): Promise<string[]> {
    const scored: {path: string; s: number}[] = [];
    const cmd =
      `if command -v rg >/dev/null 2>&1; then ` +
      `rg --files --hidden --color=never -g '!.git' . ; ` +
      `elif git rev-parse --is-inside-work-tree >/dev/null 2>&1; then ` +
      `git ls-files -co --exclude-standard ; ` +
      `else find . -maxdepth 8 -not -path '*/.git/*' -not -path '*/node_modules/*' -type f ; fi | head -n ${MAX_FILES_LISTED}`;

    for (const {name, abs} of this.searchDirs(path)) {
      const res = await this.box.exec(cmd, {cwd: abs, timeoutMs: 15_000});
      const files = res.output
        .split('\n')
        .map(l => l.trim().replace(/^\.\//, ''))
        .filter(Boolean);

      for (const f of files) {
        const s = pathScore(query, f);
        if (s >= 0) scored.push({path: `${name}/${f}`, s});
      }
    }

    return scored
      .sort((a, b) => b.s - a.s)
      .slice(0, MAX_FILE_MATCHES)
      .map(x => x.path);
  }
}
