import {ImageAddon} from '@xterm/addon-image';
import {LigaturesAddon} from '@xterm/addon-ligatures';
import {WebglAddon} from '@xterm/addon-webgl';
import type {Terminal} from '@xterm/xterm';

import {
  getTerminalSettings,
  type TerminalSettings,
} from '@/lib/terminal-settings';

import {isLightTerminal} from '../../../../shared/terminal-themes';

interface TerminalRendering {
  update: () => void;
  refresh: () => void;
  setSuspended: (suspended: boolean) => void;
  dispose: () => void;
}

/** The preview and terminal tabs share the same fonts, padding and ligatures. */
export function installTerminalRendering(
  terminal: Terminal,
  frame: HTMLElement,
  preview = false,
): TerminalRendering {
  let previous: TerminalSettings | undefined;
  let ligatures: LigaturesAddon | undefined;
  let webgl: WebglAddon | undefined;
  let images: ImageAddon | undefined;
  let disposed = false;
  let suspended = false;
  let gpuActive = false;

  const refresh = () => {
    if (disposed) return;
    webgl?.clearTextureAtlas();
    if (terminal.rows > 0) terminal.refresh(0, terminal.rows - 1);
  };

  const update = () => {
    const next = getTerminalSettings();
    const useGpu = !preview && !suspended && next.gpuAcceleration;
    const prevGpu = gpuActive;

    const background = terminal.options.theme?.background ?? '';
    frame.style.backgroundColor = background;

    if (/^#[0-9a-f]{6}$/i.test(background)) {
      frame.dataset.terminalTone = isLightTerminal(background)
        ? 'light'
        : 'dark';
    } else {
      delete frame.dataset.terminalTone;
    }

    // Leave the right edge unpadded on scrollable terminals so xterm's overlay scrollbar sits flush
    // against the pane border like native scrollbars; FitAddon still reserves 14px for the lane.
    const paddingRight = preview ? next.paddingX : 0;
    frame.style.padding = `${next.paddingY}px ${paddingRight}px ${next.paddingY}px ${next.paddingX}px`;

    // Load ligatures before WebGL builds its glyph cache. Keep the DOM renderer if WebGL fails.
    if (previous?.ligatures !== next.ligatures || prevGpu !== useGpu) {
      webgl?.dispose();
      webgl = undefined;
      gpuActive = false;
      ligatures?.dispose();
      ligatures = undefined;

      if (next.ligatures) {
        try {
          const addon = new LigaturesAddon();
          terminal.loadAddon(addon);
          ligatures = addon;
        } catch {
          // The font can still display separate characters.
        }
      }

      if (useGpu) {
        try {
          const addon = new WebglAddon();
          addon.onContextLoss(() => {
            addon.dispose();

            if (webgl === addon) {
              webgl = undefined;
              gpuActive = false;
            }
          });

          terminal.loadAddon(addon);
          webgl = addon;
          gpuActive = true;
        } catch {
          // A window can have a limited number of WebGL contexts.
        }
      }
    }

    if (!preview && previous?.inlineImages !== next.inlineImages) {
      images?.dispose();
      images = undefined;

      if (next.inlineImages) {
        try {
          const addon = new ImageAddon({
            storageLimit: 64,
            pixelLimit: 4096 * 4096,
          });

          terminal.loadAddon(addon);
          images = addon;
        } catch {
          // A restricted renderer can still display text.
        }
      }
    }

    previous = next;
  };

  update();
  // The first prompt can appear before the bundled Nerd Font is ready.
  const fonts = document.fonts;
  void fonts?.ready.then(refresh);
  fonts?.addEventListener('loadingdone', refresh);

  return {
    update,
    refresh,
    setSuspended(nextSuspended: boolean) {
      if (disposed || suspended === nextSuspended) return;
      suspended = nextSuspended;
      update();
      if (!suspended) refresh();
    },
    dispose() {
      disposed = true;
      fonts?.removeEventListener('loadingdone', refresh);
      // Dispose add-ons before Terminal.dispose(): xterm disposes _core before _addonManager,
      // so LigaturesAddon.dispose() would otherwise call deregisterCharacterJoiner() -> refresh()
      // after RenderService is already disposed and queue a rAF on an undefined renderer.
      webgl?.dispose();
      webgl = undefined;
      ligatures?.dispose();
      ligatures = undefined;
      images?.dispose();
      images = undefined;
    },
  };
}
