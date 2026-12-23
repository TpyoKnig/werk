/**
 * A component's notes panel: shown as a preview while the pointer rests on the component, and pinned by a click (or
 * Enter) so it stays when the pointer leaves. While one is pinned, hovering others doesn't replace it; clicking empty
 * canvas, Esc or the panel's close button unpins it.
 */
export interface PanelState {
  /** The component whose panel stays until it's closed. */
  pinned: string | null;
  /** The component whose panel shows while the pointer rests on it, when nothing is pinned. */
  preview: string | null;
}

export const NO_PANEL: PanelState = {pinned: null, preview: null};

export type PanelEvent =
  /** The pointer has rested on a component (or left everything, `id` null) for the hover delay. */
  | {type: 'preview'; id: string | null}
  /** A click or Enter on a component, or a click inside its preview. */
  | {type: 'pin'; id: string}
  /** Empty canvas clicked, Esc, or the panel's close button. */
  | {type: 'unpin'};

/** How long the pointer rests on, or away from, a component before its preview shows or goes. */
export const PREVIEW_DELAY_MS = 150;

export function panelReducer(s: PanelState, e: PanelEvent): PanelState {
  switch (e.type) {
    case 'preview':
      // A pinned panel stays put: hovering elsewhere doesn't replace it.
      if (s.pinned !== null || s.preview === e.id) return s;

      return {...s, preview: e.id};
    case 'pin':
      if (s.pinned === e.id && s.preview === null) return s;

      return {pinned: e.id, preview: null};
    case 'unpin':
      return s.pinned === null && s.preview === null ? s : NO_PANEL;
  }
}

/** The component whose panel shows: the pinned one, else the previewed one. */
export const shownPanel = (s: PanelState): string | null =>
  s.pinned ?? s.preview;

/** Which side of the canvas a panel goes on. */
export type PanelSide = 'left' | 'right';

/**
 * The side a panel `panelW` wide goes on so it covers the component's box (in canvas pixels, `x` from the left) the
 * least: the right, as usual, unless the box reaches under it and the left covers less of it.
 */
export function panelSide(
  box: {x: number; w: number},
  canvasW: number,
  panelW: number,
): PanelSide {
  const overlap = (from: number, to: number) =>
    Math.max(0, Math.min(box.x + box.w, to) - Math.max(box.x, from));

  const right = overlap(canvasW - panelW, canvasW);
  if (right === 0) return 'right';

  return overlap(0, panelW) < right ? 'left' : 'right';
}
