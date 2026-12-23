import type {FeedbackCategory} from '@n8n-werk/protocol/host-api/feedback';
import {useSyncExternalStore} from 'react';

import {interviewFlow} from './interview';
import type {InterviewSource} from './interview-flow';

/** What the dialog is open for: a kind of feedback, or signing up for a user interview. */
export type FeedbackTopic = FeedbackCategory | 'interview';

interface FeedbackState {
  open: boolean;
  category: FeedbackTopic;
  /** Increments on each open so the dialog starts fresh while keeping its mount clean. */
  nonce: number;
}

let state: FeedbackState = {open: false, category: 'bug', nonce: 0};
const listeners = new Set<() => void>();

function set(patch: Partial<FeedbackState>): void {
  state = {...state, ...patch};
  for (const listener of listeners) listener();
}

export function useFeedbackDialog(): FeedbackState {
  return useSyncExternalStore(
    listener => {
      listeners.add(listener);

      return () => listeners.delete(listener);
    },
    () => state,
  );
}

export function openFeedback(
  category: FeedbackTopic = 'bug',
  interviewSource: InterviewSource = 'feedback',
): void {
  set({open: true, category, nonce: state.nonce + 1});
  if (category === 'interview') interviewFlow.formOpened(interviewSource);
  else interviewFlow.formClosed();
}

export function closeFeedback(expectedNonce?: number): void {
  if (expectedNonce !== undefined && state.nonce !== expectedNonce) return;
  set({open: false});
  interviewFlow.formClosed();
}
