import {
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useReducer,
  useRef,
  useState,
} from 'react';
import {flushSync} from 'react-dom';

import {useLatest} from '@/lib/hooks';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {notify} from '@/lib/notify';

import {diagramSvg, saveDiagramFile, svgToPng} from './export';
import type {Box} from './layout';
import {
  NO_PANEL,
  panelReducer,
  type PanelSide,
  PREVIEW_DELAY_MS,
  shownPanel,
} from './panel-state';
import {
  fitView,
  insetsOf,
  overlayInsets,
  panBy,
  type PendingReveal,
  revealBox,
  settleView,
  withInsets,
  zoomAt,
  type Insets,
  type View,
} from './view-math';

// What the map and the sequence share: pan and zoom inside a frame, the toolbar, and export.

/** Room the details panel takes from the right: its width (w-72), its margin and a gap. */
export const PANEL_INSET = 288 + 12 + 12;
const PAN_STEP = 48;
const DRAG_SLOP = 4;
/** Pixels per wheel delta, by `deltaMode`: pixels, lines, pages. */
const WHEEL_UNIT = [1, 16, 400];

interface DragState {
  id: number;
  x: number;
  y: number;
  moved: boolean;
}

/**
 * Pan and zoom for a drawing `size` big inside a frame: drag to pan, pinch or ⌘/ctrl + wheel to zoom (a plain wheel or
 * two-finger scroll pans), and the keyboard (+, −, 0, arrows). It opens (see `viewOnResize`) on first size and on
 * every resize until the user moves the view. The fit keeps clear of the overlays in `toolbarRef` (along the top) and
 * `bottomRef` (along the bottom).
 */
export function usePanZoom(
  size: {width: number; height: number},
  {focusY}: {focusY?: number} = {},
) {
  const frame = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const drag = useRef<DragState | null>(null);
  const swallowClick = useRef(false);
  const [view, setView] = useState<View | null>(null);
  const viewNow = useLatest(view);
  // Set once the user pans or zooms: a resize then keeps their view rather than fitting again.
  const moved = useRef(false);
  // Set by Fit: resizes then fit the whole drawing instead of opening readable.
  const fitted = useRef(false);
  const [dragging, setDragging] = useState(false);
  // A reveal asked for before the view opened or while the frame was hidden: done when it next takes a size.
  const pending = useRef<PendingReveal | null>(null);
  const {width, height} = size;

  // The observer also reports the first size.
  useEffect(() => {
    const el = frame.current;
    if (!el) return;

    const observer = new ResizeObserver(() => {
      const r = el.getBoundingClientRect();

      if (r.width > 0 && r.height > 0) {
        const clear = clearOf(el, toolbarRef.current, bottomRef.current);
        const target = pending.current;
        pending.current = null;
        setView(v => {
          const {view, revealed} = settleView(
            v,
            moved.current,
            {width, height},
            {w: r.width, h: r.height},
            clear,
            {fit: fitted.current, focusY},
            target,
          );

          if (revealed) moved.current = true;

          return view;
        });
      }
    });

    observer.observe(el);

    return () => observer.disconnect();
  }, [width, height, focusY]);

  // Non-passive, so the page doesn't scroll or zoom with it. Pinch on a trackpad arrives as ctrl + wheel.
  useEffect(() => {
    const el = frame.current;
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      moved.current = true;
      const unit = WHEEL_UNIT[e.deltaMode] ?? 1;

      if (e.ctrlKey || e.metaKey) {
        const r = el.getBoundingClientRect();
        const dy = Math.max(-50, Math.min(50, e.deltaY * unit));
        const at = {x: e.clientX - r.left, y: e.clientY - r.top};
        setView(v => v && zoomAt(v, Math.exp(-dy * 0.01), at));
      } else {
        setView(v => v && panBy(v, -e.deltaX * unit, -e.deltaY * unit));
      }
    };

    el.addEventListener('wheel', onWheel, {passive: false});

    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  /** The frame's size; zero before it's drawn or while it's hidden. */
  const box = useCallback(() => {
    const r = frame.current?.getBoundingClientRect();

    return {w: r?.width ?? 0, h: r?.height ?? 0};
  }, []);

  const insets = () =>
    frame.current
      ? clearOf(frame.current, toolbarRef.current, bottomRef.current)
      : insetsOf();

  /** A pan or zoom the user made: their view stays through resizes from now on. */
  const move = (to: (v: View) => View) => {
    moved.current = true;
    setView(v => v && to(v));
  };

  const zoomBy = (factor: number) => {
    const {w, h} = box();
    move(v => zoomAt(v, factor, {x: w / 2, y: h / 2}));
  };

  // Fitting by hand hands resizes back to fitting.
  const fit = () => {
    moved.current = false;
    fitted.current = true;
    setView(fitView({width, height}, box(), insets()));
  };

  /**
   * Brings `target` (drawing coordinates) into sight, clear of the overlays and `extra` (the larger of each side
   * wins); leaves the view alone when it's in sight already. Like keyboard focus, it moves the view whatever the user
   * did. Before the view opens, or while the frame is hidden, it waits for the frame's next size.
   */
  const reveal = useCallback(
    (target: Box, extra?: Partial<Insets>) => {
      const el = frame.current;
      const r = el?.getBoundingClientRect();

      if (!el || !r?.width || !r.height || !viewNow.current) {
        pending.current = {target, extra};

        return;
      }

      pending.current = null;
      const inset = withInsets(
        clearOf(el, toolbarRef.current, bottomRef.current),
        extra,
      );

      setView(v => {
        if (!v) return v;
        const next = revealBox(v, target, {w: r.width, h: r.height}, inset);
        if (next !== v) moved.current = true;

        return next;
      });
    },
    [viewNow],
  );

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    drag.current = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      moved: false,
    };
  };

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;

    // Released outside the frame before the drag was captured: no button is down any more, so it's over.
    if (e.buttons === 0) {
      drag.current = null;
      if (d.moved) setDragging(false);

      return;
    }

    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;

    if (!d.moved) {
      if (Math.hypot(dx, dy) < DRAG_SLOP) return;
      // Captured only once it's a drag, so a plain click still reaches what's under it.
      d.moved = true;
      e.currentTarget.setPointerCapture(e.pointerId);
      setDragging(true);
    }

    d.x = e.clientX;
    d.y = e.clientY;
    move(v => panBy(v, dx, dy));
  };

  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    drag.current = null;

    if (d.moved) {
      swallowClick.current = true;
      setDragging(false);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;

    switch (e.key) {
      case '+':
      case '=':
        zoomBy(1.25);
        break;
      case '-':
      case '_':
        zoomBy(0.8);
        break;
      case '0':
        fit();
        break;
      case 'ArrowLeft':
        move(v => panBy(v, PAN_STEP, 0));
        break;
      case 'ArrowRight':
        move(v => panBy(v, -PAN_STEP, 0));
        break;
      case 'ArrowUp':
        move(v => panBy(v, 0, PAN_STEP));
        break;
      case 'ArrowDown':
        move(v => panBy(v, 0, -PAN_STEP));
        break;
      default:
        return;
    }

    e.preventDefault();
  };

  // A drag that ends on something mustn't click it.
  const onClickCapture = (e: MouseEvent<HTMLDivElement>) => {
    if (!swallowClick.current) return;
    swallowClick.current = false;
    e.stopPropagation();
  };

  return {
    frame,
    toolbarRef,
    bottomRef,
    view,
    viewNow,
    dragging,
    box,
    zoomBy,
    fit,
    reveal,
    /** The frame's keys: + / − zoom, 0 fits, arrows pan. */
    onFrameKeyDown: onKeyDown,
    frameProps: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel: onPointerUp,
      onClickCapture,
    },
  };
}

/**
 * Export of the drawing in `svgRef` (see `diagramSvg`) as `<stem>-<short sha>.svg|png`. While `exporting`, the
 * drawing draws itself clean (no hover, focus or step highlights, every label).
 */
export function useExport(
  svgRef: RefObject<SVGSVGElement | null>,
  stem: string,
  sha: string,
) {
  const [exporting, setExporting] = useState(false);

  const exportAs = async (kind: 'svg' | 'png') => {
    const svg = svgRef.current;
    if (!svg) return;

    try {
      // Drawn clean first, copied, then drawn as it was.
      let text: string;
      flushSync(() => setExporting(true));

      try {
        text = diagramSvg(svg);
      } finally {
        setExporting(false);
      }

      const blob =
        kind === 'svg'
          ? new Blob([text], {type: 'image/svg+xml'})
          : await svgToPng(text, 2);

      const saved = await saveDiagramFile(
        `${stem}-${sha.slice(0, 7) || 'export'}.${kind}`,
        blob,
      );

      if (saved) notify('Saved the diagram');
    } catch (err) {
      notify(`Couldn't export the diagram: ${ipcErrorMessage(err)}`, 'error');
    }
  };

  return {exporting, exportAs};
}

/** The fit insets for `frame`: clear of the toolbar along the top and the overlays along the bottom. */
export function clearOf(
  frame: Element,
  toolbar: Element | null,
  bottom: Element | null,
): Insets {
  const f = frame.getBoundingClientRect();
  const t = toolbar?.getBoundingClientRect();
  const b = bottom?.getBoundingClientRect();

  return overlayInsets({
    top: t && t.height > 0 ? t.bottom - f.top : 0,
    bottom: b && b.height > 0 ? f.bottom - b.top : 0,
  });
}

/** Text width in `font` (weight and size) in the app's own font family, plus `pad`. */
export function measurer(font: string, pad: number): (text: string) => number {
  const ctx = document.createElement('canvas').getContext('2d');
  if (!ctx) return text => text.length * 7 + pad;
  ctx.font = `${font} ${getComputedStyle(document.body).fontFamily}`;

  return text => Math.ceil(ctx.measureText(text).width) + pad;
}

/**
 * A component's notes panel (see `panelReducer`): `previewSoon` shows one (or hides it, null) once the pointer has
 * rested that long, `pin` keeps one, `unpin` closes it. Its `side` is chosen by `sideOf` as a panel shows (not when
 * the pointer arrives, nor as the view pans afterwards), so it covers its component the least. Esc unpins it while
 * `frame` shows, wherever focus is.
 */
export function useNotesPanel(
  sideOf: (id: string) => PanelSide | undefined,
  frame: RefObject<HTMLElement | null>,
) {
  const [panel, dispatch] = useReducer(panelReducer, NO_PANEL);
  const [side, setSide] = useState<PanelSide>('right');
  const timer = useRef<number | undefined>(undefined);
  const latest = useLatest({panel, sideOf});

  // The preview's timer doesn't outlive the canvas.
  useEffect(() => () => clearTimeout(timer.current), []);

  // Esc unpins wherever focus went (a click in the panel's text leaves it on the page), while the canvas shows. Only
  // while one is pinned, and not when another layer took the key first, so Esc still reaches the rest of the app.
  const pinned = panel.pinned;

  useEffect(() => {
    if (pinned === null) return;

    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      // Esc in a field, a menu, a dialog or a list box is theirs.
      if (e.target instanceof Element && ownsEscape(e.target)) return;
      // Hidden behind the other view: its panel isn't the one in sight.
      if (!frame.current?.getClientRects().length) return;
      e.preventDefault();
      dispatch({type: 'unpin'});
    };

    window.addEventListener('keydown', onKey);

    return () => window.removeEventListener('keydown', onKey);
  }, [pinned, frame]);

  /** Takes `id`'s side, when its panel is the one about to show. */
  const sideFor = (id: string) => {
    const next = latest.current.sideOf(id);
    if (next) setSide(next);
  };

  const holdPreview = () => clearTimeout(timer.current);

  return {
    shownId: shownPanel(panel),
    pinned: panel.pinned,
    side,
    holdPreview,
    previewSoon: (id: string | null) => {
      clearTimeout(timer.current);
      timer.current = window.setTimeout(() => {
        const {pinned, preview} = latest.current.panel;
        // A pinned panel stays put, and one already showing keeps its side.
        if (id !== null && pinned === null && preview !== id) sideFor(id);
        dispatch({type: 'preview', id});
      }, PREVIEW_DELAY_MS);
    },
    pin: (id: string) => {
      holdPreview();
      if (shownPanel(latest.current.panel) !== id) sideFor(id);
      dispatch({type: 'pin', id});
    },
    unpin: () => {
      holdPreview();
      dispatch({type: 'unpin'});
    },
  };
}

/** Whether `el` is where Esc already means something: a field, or inside a menu, a dialog or a list box. */
function ownsEscape(el: Element): boolean {
  return (
    el.matches(
      'input, textarea, select, [contenteditable]:not([contenteditable="false"])',
    ) || el.closest('[role=menu], [role=dialog], [role=listbox]') !== null
  );
}
