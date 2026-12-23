/** Answering a card that waits for the user (an approval) from the keyboard, and where the keyboard goes after. */
import {focusComposerIn, paneContentOf} from '@/lib/focus';

import {type CardAnswer, NAV} from './nav-targets';

/**
 * How long the keyboard must have been on a card before its keys answer it, in ms. A card takes the keyboard as it
 * arrives (`focusArrived`), so a letter meant for something else, pressed just then, mustn't allow a command.
 */
export const CARD_ARM_MS = 400;

const ANSWERS: readonly CardAnswer[] = ['allow', 'always', 'reject'];

function answerIn(card: Element, answer: CardAnswer): HTMLElement | null {
  const button = card.querySelector<HTMLButtonElement>(NAV.cardAnswer(answer));

  return button && !button.disabled ? button : null;
}

/** Presses an answer of the card the keyboard is on; false when it has no such answer (a card with no rules to save). */
export function pressCardAnswer(answer: CardAnswer): boolean {
  const card = document.activeElement?.closest(NAV.card);
  const button = card ? answerIn(card, answer) : null;
  button?.click();

  return Boolean(button);
}

/**
 * After `card` is answered with the keyboard on it: the keyboard goes to the next card still waiting beside it (the
 * one below, else the one above), on its first answer, or else to the composer, rather than to the page.
 */
export function focusAfterAnswer(card: Element): void {
  const box = paneContentOf(card);
  const scope = box ?? card.closest(NAV.transcript) ?? document;

  // Only cards with an answer left to press: one that's busy answering has its buttons turned off.
  const waiting = [...scope.querySelectorAll(NAV.card)].filter(
    other =>
      other !== card &&
      !card.contains(other) &&
      ANSWERS.some(answer => answerIn(other, answer)),
  );

  const next =
    waiting.find(
      other =>
        card.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING,
    ) ?? waiting.at(-1);

  const button = next
    ? ANSWERS.map(answer => answerIn(next, answer)).find(Boolean)
    : null;

  if (button) {
    button.focus({preventScroll: false});

    return;
  }

  focusComposerIn(box);
}
