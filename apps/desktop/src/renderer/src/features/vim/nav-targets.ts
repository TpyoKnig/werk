/**
 * What Vim-style navigation finds on the page, and how. It reads other features' DOM rather than their state, so the
 * attributes below are a contract: what renders a part the keyboard moves to marks it with the props here, and the
 * navigation looks for it with the selectors here. Changing one side means changing this file.
 */
import {COMPOSER_INPUT, PANE_CONTENT} from '../../lib/focus';

/** The chat's transcript: where normal mode puts the keyboard, and what `j` and `k` scroll. */
export const TRANSCRIPT_TARGET = {'data-nav-region': 'transcript'} as const;

/** The side or bottom panel, and the side it's on, for moving between panes by direction. */
export const panelTarget = (dock: 'bottom' | 'left' | 'right') =>
  ({'data-nav-region': 'panel', 'data-dock': dock}) as const;

/** A row of the sidebar that `j` and `k` move between. */
export const ROW_TARGET = {'data-nav-row': true} as const;

/** Set on the document's root while voice is on in push-to-talk mode, when holding Space talks. */
export const PUSH_TO_TALK = 'data-voice-ptt';

/** A card waiting for an answer, whose keys (`a`, `A`, `r`) answer it while the keyboard is on it. */
export const CARD_TARGET = {'data-nav-card': true} as const;

/** The answers a waiting card's keys press: Allow, Always allow and Reject on an approval. */
export type CardAnswer = 'allow' | 'always' | 'reject';

/** One of a waiting card's answers, the button the key for it presses. */
export const cardAnswerTarget = (answer: CardAnswer) =>
  ({'data-card-answer': answer}) as const;

/**
 * The selectors for those, and for the marks other features already put on the page for their own reasons: the
 * sidebar's chrome (themes), a thread's row (archiving), a pane's content and the composer (focus).
 */
export const NAV = {
  sidebar: '[data-chrome="sidebar"]',
  transcript: '[data-nav-region="transcript"]',
  panel: '[data-nav-region="panel"]',
  composer: COMPOSER_INPUT,
  row: '[data-nav-row]',
  card: '[data-nav-card]',
  cardAnswer: (answer: CardAnswer) => `[data-card-answer="${answer}"]`,
  /** A thread's row in the sidebar, among the rows of other kinds (a branch, a bot). */
  threadRow: '[data-archive-row] [data-nav-row]',
  /** Inside a thread's row, so a row in it is a thread's. */
  inThreadRow: '[data-archive-row]',
  /** The row of the thread that's open. */
  activeRow: '[data-active] [data-nav-row]',
  active: '[data-active]',
  paneContent: PANE_CONTENT,
  pane: (id: string) => `[data-pane-content="${CSS.escape(id)}"]`,
  /** The tab in front in the strip of the pane that shows `id`. */
  frontTab: (id: string) =>
    `[data-pane][data-front="${CSS.escape(id)}"] [role="tab"][aria-selected="true"]`,
  /** A menu open over the window (`components/app-context-menu.tsx` leaves the keyboard where it was). */
  openMenu: '[role="menu"]',
  /** On the root while voice is on in push-to-talk mode (`features/voice/use-voice-control.ts`), whose Space wins. */
  pushToTalk: '[data-voice-ptt]',
} as const;
