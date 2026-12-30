import {readFile, realpath, stat} from 'node:fs/promises';
import {join, posix} from 'node:path';

import {validateImage} from '@n8n-werk/core';

import type {ImageCodec} from '../env';
import {insideFoldersRoot} from '../folders-root';
import {git} from '../git/git';
import {iconImageFromFile} from './icon-image';

/** What a repository calls its logo, best first: app icons are square and drawn to be small, favicons can be tiny. */
const NAMES = [
  'icon',
  'app-icon',
  'logo',
  'apple-touch-icon',
  'apple-icon',
  'favicon',
];

const EXTENSIONS = ['svg', 'png', 'webp', 'jpg', 'jpeg', 'gif'];

/** Where a project keeps it, from the project's own folder. */
const FOLDERS = [
  '',
  '.idea',
  'public',
  'app',
  'src/app',
  'static',
  'assets',
  'resources',
  'build',
  'src-tauri/icons',
  'images',
  'media',
  '.github',
];

/** The projects of a monorepo that stand for the whole of it, best first; the rest of `apps/` comes after them. */
const MAIN_PROJECTS = [
  'desktop',
  'app',
  'web',
  'website',
  'site',
  'client',
  'frontend',
  'mobile',
];

/** Pages that link to their icon, for a logo under a name of its own. */
const PAGES = ['index.html', 'public/index.html', 'src/index.html'];

/** Icons project templates come with: they'd show the tool's logo, not the project's. */
const TEMPLATE_ICONS = new Set(['vite.svg']);

/** How many files are opened at most: one is nearly always enough, and a repository can hold thousands of icons. */
const MAX_TRIES = 12;
const MAX_LOGO_BYTES = 2 * 1024 * 1024;
const MAX_PAGE_BYTES = 256 * 1024;
const MIN_LOGO_PIXELS = 16;
/** A tiny file can hold an image of gigabytes, which reading it would take in memory. */
const MAX_LOGO_PIXELS = 4096;
/** Icons fill a square tile, so a wide wordmark would be cut to a few letters. */
const MAX_LOGO_RATIO = 4 / 3;

/**
 * What a plain drawing is made of. A workspace's icon is drawn whenever the app is open, and other elements let a small
 * file freeze it each time, by repeating one another (`use`, `mask`) or holding an image of their own.
 */
const PLAIN_SVG = new Set([
  'svg',
  'g',
  'defs',
  'title',
  'desc',
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'linearGradient',
  'radialGradient',
  'stop',
]);

/** Whether an SVG is safe to draw without anyone having looked at it. */
function isPlain(svg: string): boolean {
  // Endless dashes, an image inside a style, and the escapes that could hide either.
  if (/dasharray|data:|&#|\\/i.test(svg)) return false;

  return svg
    .split('<')
    .slice(1)
    .every(
      rest =>
        /^(\?xml\s|!DOCTYPE\s|!--)/.test(rest) ||
        PLAIN_SVG.has(/^\/?([^\s/>]*)/.exec(rest)![1]!),
    );
}

/** How well a project of the repository stands for all of it, lowest first, and the folder inside that project. */
function projectOf(dir: string): {rank: number; folder: string} | null {
  if (FOLDERS.includes(dir)) return {rank: 0, folder: dir};
  const [, group, name = '', folder = ''] =
    /^(?:(apps|packages)\/)?([^/]+)(?:\/(.+))?$/.exec(dir) ?? [];

  if (!FOLDERS.includes(folder)) return null;
  const main = MAIN_PROJECTS.indexOf(name.toLowerCase());
  if (main >= 0) return {rank: 1 + main, folder};
  if (group === 'apps') return {rank: 1 + MAIN_PROJECTS.length, folder};
  // A library's documentation site shows the library's logo.
  if (!group && name === 'docs')
    return {rank: 2 + MAIN_PROJECTS.length, folder};

  return null;
}

/** The files that look like the repository's logo by name and place, best first. Paths are git's: `/` on every OS. */
export function rankLogos(files: readonly string[]): string[] {
  return files
    .flatMap(file => {
      const dir = posix.dirname(file);
      const {name, ext} = posix.parse(file.toLowerCase());
      const project = projectOf(dir === '.' ? '' : dir);
      const order = [
        project?.rank ?? -1,
        NAMES.indexOf(name),
        project ? FOLDERS.indexOf(project.folder) : -1,
        EXTENSIONS.indexOf(ext.slice(1)),
      ];

      return order.includes(-1) ? [] : [{file, order}];
    })
    .sort((a, b) => {
      const at = a.order.findIndex((n, i) => n !== b.order[i]);

      return at < 0 ? 0 : a.order[at]! - b.order[at]!;
    })
    .map(l => l.file);
}

/**
 * The attributes of each `name` tag outside comments, as text. Splits rather than matching a tag or comment as a whole:
 * a file made of ones that never close would have that search to its end again from each, and freeze the host.
 */
function tags(markup: string, name: string): string[] {
  const [start = '', ...comments] = markup.split('<!--');
  const afterComments = comments.map(c => c.split('-->').slice(1).join('-->'));

  return [start, ...afterComments]
    .join('')
    .split(new RegExp(`<${name}(?=[\\s/>])`, 'i'))
    .slice(1)
    .flatMap(rest => (rest.includes('>') ? [rest.split('>', 1)[0]!] : []));
}

/** The images a page names as its icon, as paths in the repository that might hold them. */
export function linkedIcons(html: string, page: string): string[] {
  const attribute = (tag: string, name: string) =>
    new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i')
      .exec(tag)
      ?.slice(1)
      .find(v => v !== undefined);

  return tags(html, 'link').flatMap(tag => {
    const rel = attribute(tag, 'rel')?.toLowerCase().split(/\s+/) ?? [];
    if (!rel.includes('icon') && !rel.includes('apple-touch-icon')) return [];
    const href = (attribute(tag, 'href') ?? '')
      .split(/[?#]/, 1)[0]!
      .replace(/^%PUBLIC_URL%/, '');

    // Another site's, or inline: not a file of the repository.
    if (!href || href.startsWith('//') || /^[a-z][a-z\d+.-]*:/i.test(href))
      return [];
    const file = href.replace(/^\/+/, '');
    if (
      TEMPLATE_ICONS.has(posix.basename(file)) ||
      !EXTENSIONS.includes(posix.extname(file).slice(1).toLowerCase())
    )
      return [];

    return [posix.dirname(page), 'public', 'static', '.'].map(dir =>
      posix.join(dir, file),
    );
  });
}

/** Throws unless the image can stand as an icon: safe to draw, about square, and not only a color of its page. */
function checkLogo(bytes: Buffer, mime: string): void {
  let width: number;
  let height: number;

  if (mime === 'image/svg+xml') {
    const svg = bytes.toString('utf8');
    const [root = ''] = tags(svg, 'svg');
    // An <img> only draws an SVG that says it is one, and draws `currentColor` black, unseen on a dark theme.
    if (!root.includes('http://www.w3.org/2000/svg'))
      throw new Error('The SVG has no namespace.');
    if (/currentcolor/i.test(svg))
      throw new Error('The SVG takes its color from the page.');
    if (!isPlain(svg)) throw new Error('The SVG is not a plain drawing.');

    const box = /\sviewBox\s*=\s*["']([^"']+)["']/i
      .exec(root)?.[1]
      ?.trim()
      .split(/[\s,]+/)
      .map(Number);

    const side = (name: string) =>
      Number(
        new RegExp(`\\s${name}\\s*=\\s*["']([\\d.]+)(?:px)?["']`, 'i').exec(
          root,
        )?.[1],
      );

    width = box?.[2] ?? side('width');
    height = box?.[3] ?? side('height');
  } else {
    const image = validateImage(bytes, mime);
    if (!image.ok) throw new Error(image.reason);
    ({width, height} = image);
    if (Math.min(width, height) < MIN_LOGO_PIXELS)
      throw new Error('The image is too small.');
    if (Math.max(width, height) > MAX_LOGO_PIXELS)
      throw new Error('The image is too large.');
  }

  // Written so that sides that couldn't be read (NaN) are turned down too.
  if (!(Math.max(width, height) / Math.min(width, height) <= MAX_LOGO_RATIO))
    throw new Error('The image is not square.');
}

async function readPage(dir: string, page: string): Promise<string | null> {
  const real = await realpath(join(dir, page));
  if (!insideFoldersRoot(dir, real)) return null;
  const info = await stat(real);

  return info.isFile() && info.size <= MAX_PAGE_BYTES
    ? readFile(real, 'utf8')
    : null;
}

/**
 * The logo of the repository checked out at `dir`, as a workspace icon's data URL, or null when it has none that can
 * be used. Only files git tracks count, so installed packages and build output are never searched, and none is read
 * through a link that leads out of `dir`.
 */
export async function findRepoLogo(
  dir: string,
  images: ImageCodec | undefined,
): Promise<string | null> {
  const listed = await git(dir, [
    'ls-files',
    '-z',
    '--',
    ...NAMES.map(name => `:(icase,glob)**/${name}.*`),
  ]);

  let tries = 0;
  const tried = new Set<string>();

  const firstUsable = async (files: readonly string[]) => {
    for (const file of files) {
      if (tried.has(file)) continue;
      tried.add(file);

      try {
        const real = await realpath(join(dir, file));
        if (!insideFoldersRoot(dir, real)) continue;
        if (++tries > MAX_TRIES) return null;

        return await iconImageFromFile(images, real, {
          maxBytes: MAX_LOGO_BYTES,
          check: checkLogo,
        });
      } catch {
        // Missing, unreadable or no good as an icon: the next one may be.
      }
    }

    return null;
  };

  const logo = await firstUsable(rankLogos(listed.split('\0')));
  if (logo) return logo;

  for (const page of PAGES) {
    const html = await readPage(dir, page).catch(() => null);
    const linked = html && (await firstUsable(linkedIcons(html, page)));
    if (linked) return linked;
  }

  return null;
}
