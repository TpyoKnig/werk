/// <reference lib="dom" />
import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {UserIconTheme} from '@n8n-werk/protocol/host-api/ipc';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

import {
  resolveIconUrl,
  useActiveIconTheme,
} from '../src/renderer/src/lib/icon-theme.ts';

const PACK: UserIconTheme = {
  id: 'monospace',
  name: 'Monospace',
  assets: {
    'icons/file.svg': 'data:image/svg+xml;base64,FILE',
    'icons/folder.svg': 'data:image/svg+xml;base64,FOLDER',
    'icons/folder-open.svg': 'data:image/svg+xml;base64,FOLDER_OPEN',
    'icons/node.svg': 'data:image/svg+xml;base64,NODE',
    'icons/ts.svg': 'data:image/svg+xml;base64,TS',
    'icons/ng.svg': 'data:image/svg+xml;base64,NG',
  },
  icons: {
    file: 'icons/file.svg',
    folder: 'icons/folder.svg',
    'folder-open': 'icons/folder-open.svg',
  },
  fileNames: {
    'package.json': 'icons/node.svg',
  },
  fileExtensions: {
    ts: 'icons/ts.svg',
    'component.ts': 'icons/ng.svg',
  },
};

describe('resolveIconUrl', () => {
  it('matches exact filenames case-insensitively and strips paths', () => {
    assert.equal(
      resolveIconUrl(PACK, 'apps/web/Package.JSON'),
      'data:image/svg+xml;base64,NODE',
    );
  });

  it('prefers the longest matching compound extension', () => {
    assert.equal(
      resolveIconUrl(PACK, 'src/app.component.ts'),
      'data:image/svg+xml;base64,NG',
    );

    assert.equal(
      resolveIconUrl(PACK, 'src/app.ts'),
      'data:image/svg+xml;base64,TS',
    );
  });

  it('falls back to generic file icon when unmatched', () => {
    assert.equal(
      resolveIconUrl(PACK, 'README.unknown'),
      'data:image/svg+xml;base64,FILE',
    );
  });

  it('resolves closed and open folders with graceful fallback', () => {
    assert.equal(
      resolveIconUrl(PACK, 'src', {dir: true, open: false}),
      'data:image/svg+xml;base64,FOLDER',
    );

    assert.equal(
      resolveIconUrl(PACK, 'src', {dir: true, open: true}),
      'data:image/svg+xml;base64,FOLDER_OPEN',
    );

    const noOpen: UserIconTheme = {
      ...PACK,
      icons: {file: 'icons/file.svg', folder: 'icons/folder.svg'},
    };

    assert.equal(
      resolveIconUrl(noOpen, 'src', {dir: true, open: true}),
      'data:image/svg+xml;base64,FOLDER',
    );
  });
});

describe('useActiveIconTheme', () => {
  it('renders cleanly under renderToStaticMarkup for composer mention chips', () => {
    function Probe() {
      const pack = useActiveIconTheme();

      return createElement('span', null, pack ? pack.id : 'default');
    }

    assert.equal(
      renderToStaticMarkup(createElement(Probe)),
      '<span>default</span>',
    );
  });
});
