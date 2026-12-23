import {execFile} from 'node:child_process';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {promisify} from 'node:util';

import {
  type DesktopShell,
  type HostEnv,
  type ImageCodec,
  plainCipher,
} from '@n8n-werk/host/desktop';
import {localSandboxes} from '@n8n-werk/sandbox';
import {
  app,
  dialog,
  type NativeImage,
  nativeImage,
  Notification,
  shell,
} from 'electron';

import {takeDevHubImport} from './devhub-import';
import {inspectPage} from './page-inspector';
import {getMainTelemetry} from './telemetry';
import type {MainWindow} from './window';

/**
 * How far below the edge an image still too heavy is shrunk: one step of 3/4 (1568 to 1176). Models still read 11px text
 * at 1176 and lose it at 882, so past this an image is sent over its weight rather than unreadable; the request's own
 * image budget still holds.
 */
const SHRINK = 0.75;

function fit(image: NativeImage, edge: number): NativeImage {
  const {width, height} = image.getSize();
  if (Math.max(width, height) <= edge) return image;

  return width >= height
    ? image.resize({width: edge, quality: 'good'})
    : image.resize({height: edge, quality: 'good'});
}

/**
 * Electron's image library, which also sniffs pasted images stored without an extension. Only main has `nativeImage`,
 * so the server process calls these over the bridge.
 */
export const electronImages: ImageCodec = {
  async downscale(bytes, mediaType, {edge, maxBytes}) {
    const image = nativeImage.createFromBuffer(bytes);
    if (image.isEmpty()) return {bytes, mediaType};
    const {width, height} = image.getSize();
    const longest = Math.max(width, height);
    if (longest <= edge && bytes.length <= maxBytes) return {bytes, mediaType};

    const small = fit(image, edge);
    const same = mediaType === 'image/png' ? small.toPNG() : small.toJPEG(85);
    if (same.length <= maxBytes) return {bytes: same, mediaType};

    // Too heavy in its own format: a photo or noise saved as PNG. As a JPEG, at lower quality, then one step smaller,
    // until it fits; the last try, the lightest, when nothing does.
    let jpeg = same;
    const floor = Math.min(Math.round(edge * SHRINK), longest);

    for (
      let e = Math.min(edge, longest);
      e >= floor;
      e = Math.round(e * SHRINK)
    )
      for (const quality of [80, 65, 50]) {
        jpeg = fit(image, e).toJPEG(quality);
        if (jpeg.length <= maxBytes)
          return {bytes: jpeg, mediaType: 'image/jpeg'};
      }

    return {bytes: jpeg, mediaType: 'image/jpeg'};
  },
  async dataUrl(file, edge) {
    const image = nativeImage.createFromPath(file);
    if (image.isEmpty()) return null;

    return (edge ? fit(image, edge) : image).toDataURL();
  },
};

const exec = promisify(execFile);

/**
 * What main does for the host that needs Electron; `onNotificationClick` tells the host which thread to open, and
 * `onAgentsWorking` hears from it whether agents are working.
 */
export function desktopShell(
  window: MainWindow,
  browser: DesktopShell['browser'] | undefined,
  onNotificationClick: (threadId: string) => void,
  onAgentsWorking: (working: boolean) => void,
): DesktopShell {
  return {
    ...(browser ? {browser} : {}),
    agentsWorking: onAgentsWorking,
    openPath: path => shell.openPath(path),
    showItemInFolder: path => shell.showItemInFolder(path),
    openExternal: url => shell.openExternal(url),
    trashItem: path => shell.trashItem(path),
    async pickFolders(defaultPath) {
      const win = window.browserWindow;
      if (!win) return [];
      const result = await dialog.showOpenDialog(win, {
        title: 'Add folders',
        properties: ['openDirectory', 'createDirectory', 'multiSelections'],
        defaultPath,
      });

      return result.canceled ? [] : result.filePaths;
    },
    async pickSaveFile(defaultPath, filter, title) {
      const win = window.browserWindow;
      if (!win) return null;
      const result = await dialog.showSaveDialog(win, {
        title,
        defaultPath,
        filters: [filter],
        properties: ['createDirectory', 'showOverwriteConfirmation'],
      });

      return result.canceled || !result.filePath ? null : result.filePath;
    },
    takeDevHubImport,
    async pickOpenFile(filter) {
      const win = window.browserWindow;
      if (!win) return null;
      const result = await dialog.showOpenDialog(win, {
        title: 'Import thread',
        properties: ['openFile'],
        filters: [filter],
      });

      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
    notify({title, body, threadId}) {
      if (!Notification.isSupported()) return;
      const note = new Notification({title, body});

      note.on('click', () => {
        window.show();
        if (threadId) onNotificationClick(threadId);
      });

      note.show();
    },
    inspectPage,
    async openInBrowser(path) {
      const browser = await app
        .getApplicationInfoForProtocol('https://')
        .catch(() => null);

      if (process.platform === 'darwin' && browser?.path) {
        await exec('open', ['-a', browser.path, path]);
      } else {
        await shell.openExternal(pathToFileURL(path).href);
      }
    },
  };
}

/**
 * The skills shipped with the app: copied next to it by electron-builder (extraResources), read from the repo in dev.
 */
function appSkillsDir(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'skills')
    : join(app.getAppPath(), '..', '..', 'packages', 'host', 'skills');
}

/**
 * The web client phones load (vite.web.config.ts): copied next to the app by electron-builder (extraResources), as
 * plain files; built beside main otherwise, with `build:web` in dev.
 */
function webClientDir(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'web')
    : join(__dirname, '..', 'web');
}

/**
 * The folder watcher's thread (packages/host/src/dir-watch.ts), which the build writes beside main as a program of its
 * own (electron.vite.config.ts).
 */
const WATCH_THREAD = join(__dirname, 'dir-watch-thread.js');

/**
 * What the host is told about where it runs that plain values can carry, so the server process gets the same as an
 * in-process host: the current userData folder (which the dev build can switch), the app, its skills and its watch
 * thread. Flags start from the host's defaults (`bootHost`).
 */
export function hostBasics(): Pick<
  HostEnv,
  | 'dataDir'
  | 'homeDir'
  | 'app'
  | 'appSkillsDir'
  | 'webClientDir'
  | 'watchThread'
> & {
  app: NonNullable<HostEnv['app']>;
  appSkillsDir: string;
  webClientDir: string;
  watchThread: string;
} {
  return {
    dataDir: app.getPath('userData'),
    homeDir: homedir(),
    app: {version: app.getVersion(), electron: process.versions.electron},
    appSkillsDir: appSkillsDir(),
    webClientDir: webClientDir(),
    watchThread: WATCH_THREAD,
  };
}

/** The host environment of the desktop app when the host runs in main. */
export function electronEnv(
  window: MainWindow,
  browser: DesktopShell['browser'] | undefined,
  onNotificationClick: (threadId: string) => void,
  onAgentsWorking: (working: boolean) => void,
): HostEnv {
  return {
    ...hostBasics(),
    // Secrets live in auth.json, readable only by the user; the OS keychain is never used.
    cipher: plainCipher,
    images: electronImages,
    sandboxes: localSandboxes(
      process.platform === 'linux' ? 'bubblewrap' : 'auto',
    ),
    desktop: desktopShell(
      window,
      browser,
      onNotificationClick,
      onAgentsWorking,
    ),
    telemetry: getMainTelemetry(),
  };
}
