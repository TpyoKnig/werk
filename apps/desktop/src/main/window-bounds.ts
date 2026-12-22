import {readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

import {app, type BrowserWindow, type Rectangle, screen} from 'electron';

const file = () => join(app.getPath('userData'), 'window-bounds.json');

/** Split at work area edges so a gap between displays can't hide inside the window. */
function fullyVisible({x, y, width, height}: Rectangle): boolean {
  const areas = screen.getAllDisplays().map(display => display.workArea);
  const xs = new Set([x]);
  const ys = new Set([y]);

  for (const area of areas) {
    for (const edge of [area.x, area.x + area.width])
      if (edge > x && edge < x + width) xs.add(edge);
    for (const edge of [area.y, area.y + area.height])
      if (edge > y && edge < y + height) ys.add(edge);
  }

  // Coverage is constant in each cell, so only check its top-left corner.
  for (const left of xs) {
    for (const top of ys) {
      if (
        !areas.some(
          a =>
            left >= a.x &&
            left < a.x + a.width &&
            top >= a.y &&
            top < a.y + a.height,
        )
      )
        return false;
    }
  }

  return true;
}

/** A display may have been unplugged or its available space changed since the last launch. */
export function savedWindowBounds():
  | {bounds: Rectangle; maximized: boolean}
  | undefined {
  try {
    const {x, y, width, height, maximized} = JSON.parse(
      readFileSync(file(), 'utf8'),
    ) as Rectangle & {maximized?: boolean};

    if (
      ![x, y, width, height].every(Number.isSafeInteger) ||
      width <= 0 ||
      height <= 0
    )
      return;

    const bounds = {x, y, width, height};
    if (fullyVisible(bounds)) return {bounds, maximized: maximized === true};

    const area = screen.getDisplayMatching(bounds).workArea;

    return {
      bounds: {
        x: Math.max(area.x, Math.min(x, area.x + area.width - width)),
        y: Math.max(area.y, Math.min(y, area.y + area.height - height)),
        width: Math.min(width, area.width),
        height: Math.min(height, area.height),
      },
      maximized: maximized === true,
    };
  } catch {
    // First launch or unreadable state: use the default window.
    return;
  }
}

export function rememberWindowBounds(win: BrowserWindow): void {
  let timer: NodeJS.Timeout | undefined;
  // While minimized, isMaximized() returns false on Windows and macOS, and on macOS
  // getNormalBounds() falls back to the maximized frame.
  let maximized = win.isMaximized();
  let normalBounds = win.getNormalBounds();

  function refresh() {
    if (win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
    maximized = win.isMaximized();
    normalBounds = win.getNormalBounds();
  }

  function save() {
    clearTimeout(timer);
    if (win.isDestroyed()) return;
    refresh();

    try {
      writeFileSync(file(), JSON.stringify({...normalBounds, maximized}));
    } catch {
      // A read-only profile must not prevent closing the window.
    }
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(save, 250);
  }

  win.on('maximize', () => {
    maximized = true;
    if (!win.isMinimized() && !win.isFullScreen())
      normalBounds = win.getNormalBounds();
    schedule();
  });

  win.on('unmaximize', () => {
    if (win.isMinimized()) return;
    maximized = false;
    schedule();
  });

  win.on('move', () => {
    refresh();
    schedule();
  });

  win.on('resize', () => {
    refresh();
    schedule();
  });

  win.on('close', save);
  win.on('closed', () => clearTimeout(timer));
}
