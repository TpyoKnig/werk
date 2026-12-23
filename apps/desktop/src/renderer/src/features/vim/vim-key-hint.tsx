import type {VimCommand} from '@n8n-werk/protocol/host-api/vim-keymap';

import {useVimMode} from '@/lib/vim-mode';

import {useUserKeymap} from './user-keymap';

/**
 * The key that runs `command`, drawn small inside the button it presses while Vim-style navigation is on; nothing
 * when it's off, or when the user's keymap left the command no key.
 */
export function VimKeyHint({
  command,
}: {
  command: VimCommand;
}): React.JSX.Element | null {
  const on = useVimMode();
  const {keymap} = useUserKeymap(on);
  const keys = on ? keymap[command].keys[0] : undefined;
  if (!keys) return null;

  return (
    <kbd
      aria-hidden
      className="-mr-0.5 rounded-[3px] border border-current/25 px-1 font-mono text-[10px] leading-3.5 opacity-70"
    >
      {keys}
    </kbd>
  );
}
