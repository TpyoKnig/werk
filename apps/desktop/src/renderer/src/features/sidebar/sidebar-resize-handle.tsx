import {useRef} from 'react';
import type {PointerEvent as ReactPointerEvent} from 'react';

import {cn} from '@/lib/utils';

import {SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH} from './use-sidebar-width';

/**
 * A thin grab strip on the sidebar's or a left-hand panel's right edge, a right-hand panel's left edge, or a bottom
 * panel's top edge. Drag to resize; double-click to reset. On the top edge `width` is the panel's height. With
 * `outside` it sits just past the edge rather than over the content, so it doesn't cover a scrollbar there.
 */
/** Where a side handle sits, inside then outside the edge, with its hairline always on the edge itself. */
const SIDE_PLACEMENT = {
  right: ['right-0 after:right-0', 'left-full after:left-0'],
  left: ['left-0 after:left-0', 'right-full after:right-0'],
} as const;

export function SidebarResizeHandle({
  width,
  onWidth,
  onResizing,
  edge = 'right',
  min = SIDEBAR_MIN_WIDTH,
  max = SIDEBAR_MAX_WIDTH,
  label = 'Resize sidebar',
  outside = false,
}: {
  width: number;
  onWidth: (w: number) => void;
  onResizing: (resizing: boolean) => void;
  /** The edge it sits on: dragging it outward widens (or, on the top edge, makes it taller). */
  edge?: 'left' | 'right' | 'top';
  min?: number;
  max?: number;
  label?: string;
  /** Past the edge, over what's next to it, instead of inside it over its content. */
  outside?: boolean;
}) {
  // Moving right widens a panel grabbed by its right edge, and narrows one grabbed by its left; moving up makes one
  // grabbed by its top taller.
  const dir = edge === 'right' ? 1 : -1;
  const vertical = edge === 'top';
  const at = (e: ReactPointerEvent) => (vertical ? e.clientY : e.clientX);
  const start = useRef<{x: number; w: number} | null>(null);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    start.current = {x: at(e), w: width};
    onResizing(true);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!start.current) return;
    onWidth(start.current.w + dir * (at(e) - start.current.x));
  };

  const end = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!start.current) return;
    start.current = null;
    e.currentTarget.releasePointerCapture(e.pointerId);
    onResizing(false);
  };

  return (
    <div
      role="separator"
      aria-orientation={vertical ? 'horizontal' : 'vertical'}
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={width}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={() => onWidth(min)}
      tabIndex={0}
      onKeyDown={e => {
        const step = e.shiftKey ? 48 : 16;
        const less = vertical ? 'ArrowDown' : 'ArrowLeft';
        const more = vertical ? 'ArrowUp' : 'ArrowRight';
        // On the top edge `dir` is -1, so ArrowUp (screen up) grows it like a drag upward.
        if (e.key === less) onWidth(width - (vertical ? 1 : dir) * step);
        else if (e.key === more) onWidth(width + (vertical ? 1 : dir) * step);
        else return;
        e.preventDefault();
      }}
      className={cn(
        'absolute z-10 touch-none select-none',
        'after:absolute after:bg-transparent after:transition-colors hover:after:bg-hairline active:after:bg-hairline',
        vertical
          ? 'inset-x-0 top-0 h-1.5 cursor-row-resize after:inset-x-0 after:top-0 after:h-px'
          : 'inset-y-0 w-1.5 cursor-col-resize after:inset-y-0 after:w-px',
        !vertical &&
          SIDE_PLACEMENT[edge === 'right' ? 'right' : 'left'][outside ? 1 : 0],
      )}
    />
  );
}
