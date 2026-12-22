import {
  PREVIEW_SCHEME,
  type PreviewMessage,
} from '@n8n-werk/protocol/host-api/preview';
import {
  type RefObject,
  useEffect,
  useRef,
  useSyncExternalStore,
  useLayoutEffect,
} from 'react';

import {type ColorMode, getColorMode, subscribeTheme} from '@/lib/theme';

import {useArtifacts} from './context';

/** The app's light or dark mode, which pages on the design kit follow. */
export const useColorMode = (): ColorMode =>
  useSyncExternalStore(subscribeTheme, getColorMode);

/** Longest text a page may put in the composer. */
const MAX_ASK = 500;

/**
 * What a page asks of the app from inside its frame: to show a project file beside the chat, or to start a question
 * in the composer, which the user finishes and sends. Also reports the height of what the page holds, for a frame
 * sized to it. Only messages from this frame count.
 */
export function usePageMessages(
  frame: RefObject<HTMLIFrameElement | null>,
  onHeight?: (height: number) => void,
  onEscape?: () => void,
): void {
  const {openFile, onDraft} = useArtifacts();
  const on = useRef({openFile, onDraft, onHeight, onEscape});
  useLayoutEffect(() => {
    on.current = {openFile, onDraft, onHeight, onEscape};
  });

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (!frame.current || e.source !== frame.current.contentWindow) return;
      const msg = e.data as PreviewMessage;
      if (msg?.source !== PREVIEW_SCHEME) return;

      if (msg.type === 'height' && typeof msg.height === 'number') {
        on.current.onHeight?.(msg.height);
      } else if (msg.type === 'open-file' && typeof msg.path === 'string') {
        // "src/file.ts:12" names a line; the file is what opens.
        const path = msg.path.trim().replace(/:\d+(:\d+)?$/, '');
        if (path && path.length < 1000) on.current.openFile?.(path);
      } else if (msg.type === 'ask' && typeof msg.text === 'string') {
        on.current.onDraft?.(msg.text.slice(0, MAX_ASK));
      } else if (msg.type === 'escape') {
        on.current.onEscape?.();
      }
    };

    window.addEventListener('message', onMessage);

    return () => window.removeEventListener('message', onMessage);
  }, [frame]);
}
