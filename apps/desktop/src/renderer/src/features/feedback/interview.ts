import {telemetry} from '@/lib/telemetry';

import {createInterviewFlow} from './interview-flow';

export const interviewFlow = createInterviewFlow((event, properties, flowId) =>
  telemetry.track(event, properties, {distinctId: flowId}),
);

export const INTERVIEW_NOTICE_ID = 'user-interview';

const ASKED_KEY = 'n8n-werk:user-interview-asked';

/** Whether the one-time notice was shown, or they signed up without it. */
export function interviewAsked(): boolean {
  return localStorage.getItem(ASKED_KEY) === '1';
}

export function markInterviewAsked(): void {
  localStorage.setItem(ASKED_KEY, '1');
}
