import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, it} from 'node:test';

import {isSafeSvg, readIconThemes} from '../src/handlers/icon-theme-handlers';

const VALID_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16"/></svg>';

const temps: string[] = [];

const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'werk-icon-themes-'));
  temps.push(dir);

  return dir;
};

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, {recursive: true, force: true});
  }
});

describe('isSafeSvg', () => {
  it('accepts clean static SVGs', () => {
    assert.equal(isSafeSvg(VALID_SVG), true);
  });

  it('rejects scripts, event handlers, foreignObject, use, and external hrefs', () => {
    assert.equal(isSafeSvg('<svg><script>alert(1)</script></svg>'), false);
    assert.equal(isSafeSvg('<svg onload="alert(1)"></svg>'), false);
    assert.equal(
      isSafeSvg('<svg><foreignObject></foreignObject></svg>'),
      false,
    );

    assert.equal(isSafeSvg('<svg><use href="#x"/></svg>'), false);
    assert.equal(
      isSafeSvg('<svg><a href="https://example.com"><rect/></a></svg>'),
      false,
    );

    assert.equal(
      isSafeSvg('<svg><a href="javascript:alert(1)"><rect/></a></svg>'),
      false,
    );

    assert.equal(isSafeSvg('not an svg'), false);
  });
});

describe('readIconThemes', () => {
  it('loads packs from theme.json and icons/theme.json and normalizes mappings', () => {
    const root = makeTemp();

    const packA = join(root, 'monospace');
    mkdirSync(join(packA, 'icons'), {recursive: true});
    writeFileSync(join(packA, 'icons', 'file.svg'), VALID_SVG);
    writeFileSync(join(packA, 'icons', 'folder.svg'), VALID_SVG);
    writeFileSync(join(packA, 'icons', 'ts.svg'), VALID_SVG);
    writeFileSync(join(packA, 'icons', 'node.svg'), VALID_SVG);
    writeFileSync(
      join(packA, 'theme.json'),
      JSON.stringify({
        schemaVersion: 1,
        name: 'Monospace',
        icons: {file: 'icons/file.svg', folder: 'icons/folder.svg'},
        fileNames: {'Package.JSON': 'icons/node.svg'},
        fileExtensions: {'.TS': 'icons/ts.svg', 'spec.ts': 'icons/ts.svg'},
      }),
    );

    const packB = join(root, 'catppuccin-icons');
    mkdirSync(join(packB, 'icons'), {recursive: true});
    writeFileSync(join(packB, 'icons', 'file.svg'), VALID_SVG);
    writeFileSync(
      join(packB, 'icons', 'theme.json'),
      JSON.stringify({
        schemaVersion: 1,
        icons: {file: 'icons/file.svg'},
      }),
    );

    const packs = readIconThemes(root);
    assert.deepEqual(
      packs.map(p => ({id: p.id, name: p.name})),
      [
        {id: 'catppuccin-icons', name: 'Catppuccin icons'},
        {id: 'monospace', name: 'Monospace'},
      ],
    );

    const mono = packs.find(p => p.id === 'monospace')!;
    assert.equal(mono.icons.file, 'icons/file.svg');
    assert.equal(mono.icons.folder, 'icons/folder.svg');
    assert.equal(mono.fileNames['package.json'], 'icons/node.svg');
    assert.equal(mono.fileExtensions.ts, 'icons/ts.svg');
    assert.equal(mono.fileExtensions['spec.ts'], 'icons/ts.svg');
    assert.match(
      mono.assets['icons/file.svg']!,
      /^data:image\/svg\+xml;base64,/,
    );
  });

  it('skips packs with path traversal, unsafe SVGs, or unsupported schemaVersion', () => {
    const root = makeTemp();
    writeFileSync(join(root, 'secret.svg'), VALID_SVG);

    const badTraversal = join(root, 'bad-traversal');
    mkdirSync(badTraversal, {recursive: true});
    writeFileSync(
      join(badTraversal, 'theme.json'),
      JSON.stringify({schemaVersion: 1, icons: {file: '../secret.svg'}}),
    );

    const badSvg = join(root, 'bad-svg');
    mkdirSync(badSvg, {recursive: true});
    writeFileSync(
      join(badSvg, 'file.svg'),
      '<svg><script>alert(1)</script></svg>',
    );

    writeFileSync(
      join(badSvg, 'theme.json'),
      JSON.stringify({schemaVersion: 1, icons: {file: 'file.svg'}}),
    );

    const badSchema = join(root, 'bad-schema');
    mkdirSync(badSchema, {recursive: true});
    writeFileSync(join(badSchema, 'file.svg'), VALID_SVG);
    writeFileSync(
      join(badSchema, 'theme.json'),
      JSON.stringify({schemaVersion: 2, icons: {file: 'file.svg'}}),
    );

    assert.deepEqual(readIconThemes(root), []);
  });

  it('skips folders named default so they cannot collide with the built-in theme', () => {
    const root = makeTemp();
    const reserved = join(root, 'default');
    mkdirSync(reserved, {recursive: true});
    writeFileSync(join(reserved, 'file.svg'), VALID_SVG);
    writeFileSync(
      join(reserved, 'theme.json'),
      JSON.stringify({
        schemaVersion: 1,
        name: 'Shadow Default',
        icons: {file: 'file.svg'},
      }),
    );

    assert.deepEqual(readIconThemes(root), []);
  });
});
