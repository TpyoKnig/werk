import {useEffect, useRef} from 'react';
import {createPortal} from 'react-dom';

import {floatShadowClass} from '@/components/ui/menu-styles';
import {cn} from '@/lib/utils';

import {addModeSlot, useModeSlot} from './mode-slot';
import {useVimState} from './use-vim-navigation';
import {useUserKeymap} from './user-keymap';

const LABELS = {normal: 'NORMAL', insert: 'INSERT'} as const;

/** How far over a line the keys that can follow float, in px. */
const HINTS_GAP_PX = 10;

const keyClass =
  'rounded-[3px] border border-hairline-soft bg-surface-card px-1 py-px font-mono text-[10px] leading-3.5 text-muted-ink';

/**
 * A place for the mode in a line of the page, e.g. beside the thread's cost under the composer. It takes no room
 * until the indicator draws in it.
 */
export function VimModeSlot(): React.JSX.Element {
  const slot = useRef<HTMLSpanElement>(null);

  useEffect(() => (slot.current ? addModeSlot(slot.current) : undefined), []);

  return <span ref={slot} data-vim-mode-slot className="flex shrink-0" />;
}

/**
 * Says which mode Vim-style navigation is in, as part of the quiet line under the composer, beside the thread's
 * cost; on a page without that line, in the window's bottom right corner. While a longer binding is half typed
 * (`g`, `Space`) it lists what can follow over the mode, like which-key. A `keymap.json` that failed is said here
 * too, where it's seen on saving the file.
 */
export function VimIndicator(): React.JSX.Element {
  const {mode, pending, hints} = useVimState();
  const {problems} = useUserKeymap(true);
  const slot = useModeSlot();
  const problem = problems[0];

  const line = (
    <output
      aria-label={`Vim mode: ${mode}`}
      className="flex min-w-0 items-center gap-2.5 text-[12px] whitespace-nowrap text-muted-soft"
    >
      {problem && (
        <span className="max-w-[40vw] truncate text-danger" title={problem}>
          keymap.json: {problem}
        </span>
      )}
      {pending && <kbd className={keyClass}>{pending}</kbd>}
      {/* Both labels are six letters in a fixed pitch, so what's beside them stays put as the mode changes. */}
      <span
        className={cn(
          'font-mono text-[11px] font-medium tracking-[0.04em] transition-colors duration-(--duration-fast)',
          mode === 'normal' ? 'text-muted-ink' : 'text-success-ink',
        )}
      >
        {LABELS[mode]}
      </span>
    </output>
  );

  // Over the line the mode is in, and flush with its right end, which is the composer's.
  const box =
    hints.length > 0 ? slot?.parentElement?.getBoundingClientRect() : undefined;

  return (
    <>
      {slot ? (
        createPortal(line, slot)
      ) : (
        <div className="pointer-events-none fixed right-5 bottom-4 z-50 rounded-(--radius-sm) bg-surface/85 px-1.5 py-0.5 backdrop-blur-sm">
          {line}
        </div>
      )}
      {hints.length > 0 && (
        <ul
          aria-label={`After ${pending}`}
          className={cn(
            'pointer-events-none fixed right-5 bottom-11 z-50 grid gap-x-5 gap-y-1.5 rounded-(--radius-md) border border-hairline bg-surface px-3 py-2.5 text-[12px] text-muted-ink',
            floatShadowClass,
            hints.length > 4 && 'grid-cols-2',
          )}
          style={
            box && {
              right: Math.max(8, window.innerWidth - box.right),
              bottom: window.innerHeight - box.top + HINTS_GAP_PX,
            }
          }
        >
          {hints.map(hint => (
            <li
              key={hint.keys}
              className="flex items-center gap-2 whitespace-nowrap"
            >
              <kbd className={cn(keyClass, 'min-w-5 text-center text-ink')}>
                {hint.keys}
              </kbd>
              {hint.label}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
