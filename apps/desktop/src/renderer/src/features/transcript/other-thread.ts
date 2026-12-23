import type {CoreEvent} from '@n8n-werk/protocol';
import {
  type RunDigest,
  runDigest,
} from '@n8n-werk/protocol/host-api/run-digest';
import type {ThreadSummary} from '@n8n-werk/protocol/host-api/types';
import {useEffect, useRef, useState} from 'react';

import {host} from '@/lib/host';

import {
  type Answer,
  emptyTranscript,
  type Item,
  reduce,
} from './transcript-reducer';

export type PendingItem = Extract<Item, {kind: 'approval'}> & {
  /** What the waiting tool call says it's for (a command's description), for a card in plain words. */
  purpose?: string;
};

/**
 * A thread that isn't the open one, read from its events: its latest answer and the approvals and questions it's
 * waiting on. Read again whenever it moves on (a finished turn, an approval, a reply).
 */
export function useOtherThread(
  thread: Pick<ThreadSummary, 'id' | 'updatedAt' | 'status'> | undefined,
): {digest: RunDigest; pending: PendingItem[]} | null {
  const [state, setState] = useState<{
    digest: RunDigest;
    pending: PendingItem[];
  } | null>(null);

  const id = thread?.id;
  const version = thread ? `${thread.updatedAt}:${thread.status}` : '';
  // A card answered and the next one asked can come too close together for the thread's status to show the change
  // (waiting, then waiting again), so its approvals are watched as they happen.
  const [cards, setCards] = useState(0);
  const cacheRef = useRef<{
    id: string;
    lastSeq: number;
    events: CoreEvent[];
    transcript: typeof emptyTranscript;
  } | null>(null);

  useEffect(() => {
    if (!id) return;

    return host.onEvent(e => {
      if (
        e.sessionId === id &&
        (e.type === 'approval.request' || e.type === 'approval.resolved')
      )
        setCards(n => n + 1);
    });
  }, [id]);

  useEffect(() => {
    if (!id) return;
    let live = true;
    const prev = cacheRef.current?.id === id ? cacheRef.current : null;
    const since = prev ? prev.lastSeq : -1;

    void host
      .threadEventsSince(id, since)
      .then(({resumed, events}) => {
        if (!live) return;
        // Incremental catch-up: only reduce new events when the host resumed from our cursor.
        if (prev && resumed && events.length === 0) return;

        let nextEvents: CoreEvent[];
        let transcript: typeof emptyTranscript;

        if (prev && resumed) {
          nextEvents = [...prev.events, ...events];
          transcript = reduce(prev.transcript, {type: 'events', events});
        } else {
          nextEvents = events;
          transcript = reduce(emptyTranscript, {type: 'load', events});
        }

        const lastSeq = nextEvents.at(-1)?.seq ?? -1;
        cacheRef.current = {id, lastSeq, events: nextEvents, transcript};

        setState({
          digest: runDigest(nextEvents),
          pending: transcript.items
            .filter(
              (i): i is PendingItem =>
                i.kind === 'approval' && i.status === 'pending',
            )
            .map(p => ({...p, purpose: purposeOf(transcript.items, p)})),
        });
      })
      .catch((err: unknown) => console.error(err));

    return () => {
      live = false;
    };
  }, [id, version, cards]);

  return state;
}

function purposeOf(items: readonly Item[], p: PendingItem): string | undefined {
  const call = items.find(i => i.kind === 'tool' && i.id === p.callId);
  const said =
    call?.kind === 'tool'
      ? (call.input as {description?: unknown} | undefined)?.description
      : undefined;

  return typeof said === 'string' && said.trim() ? said.trim() : undefined;
}

/** Answers one of another thread's approvals or questions there, as if in that thread. */
export function answerIn(threadId: string): Answer {
  return async (requestId, approved, note, revised, remember) => {
    await host.sendToThread(threadId, {
      type: 'approval.respond',
      requestId,
      decision: approved ? 'approve' : 'reject',
      note,
      revised,
      ...(approved && remember?.length ? {remember} : {}),
    });
  };
}
