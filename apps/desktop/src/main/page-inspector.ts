import type {PageInspector} from '@n8n-werk/host';
import {DESKTOP_HEIGHT} from '@n8n-werk/protocol/host-api/preview';
import {BrowserWindow} from 'electron';

/** Longest a check may take; past it the page is shown unchecked. */
const TIMEOUT_MS = 15_000;

/** Max width (in px) for the screenshot returned to the agent, so multi-page previews stay light. */
const CAPTURE_WIDTH = 960;

// Serialize offscreen BrowserWindow inspections (1 at a time) so concurrent threads
// don't spin up multiple Chromium offscreen renderers simultaneously.
let inspectQueue: Promise<unknown> = Promise.resolve();

/**
 * Draws a page in a window the user never sees and runs the kit's check in it. The page is sandboxed like in the
 * chat: no node, no network beyond the preview scheme.
 */
export const inspectPage: PageInspector = args => {
  const run = inspectQueue.then(
    () => runInspectPage(args),
    () => runInspectPage(args),
  );

  inspectQueue = run.then(
    () => undefined,
    () => undefined,
  );

  return run;
};

const runInspectPage: PageInspector = async ({url, width, script, capture}) => {
  const win = new BrowserWindow({
    show: false,
    width,
    height: DESKTOP_HEIGHT,
    useContentSize: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      offscreen: true,
    },
  });

  win.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
  win.webContents.on('will-navigate', e => e.preventDefault());

  const timer = new Promise<null>(resolve =>
    setTimeout(() => resolve(null), TIMEOUT_MS),
  );

  try {
    return await Promise.race([
      (async () => {
        await win.loadURL(url);
        const result = (await win.webContents.executeJavaScript(script)) as {
          errors?: unknown;
          issues?: unknown;
          text?: unknown;
        };

        let screenshot: Uint8Array | undefined;

        if (capture) {
          const image = await win.webContents.capturePage().catch(() => null);

          if (image && !image.isEmpty()) {
            const size = image.getSize();
            const resized =
              size.width > CAPTURE_WIDTH
                ? image.resize({width: CAPTURE_WIDTH, quality: 'good'})
                : image;

            screenshot = new Uint8Array(resized.toPNG());
          }
        }

        const list = (v: unknown) =>
          Array.isArray(v) ? v.map(String).slice(0, 10) : [];

        return {
          errors: list(result?.errors),
          issues: list(result?.issues),
          ...(typeof result?.text === 'string' && {text: result.text}),
          ...(screenshot && {screenshot}),
        };
      })(),
      timer,
    ]);
  } catch {
    return null;
  } finally {
    win.destroy();
  }
};
