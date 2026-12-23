import {
  detectTopicShift,
  extractThreadTopics,
  isTrivialFollowUp,
} from '@n8n-werk/core';
import type {CoreEvent, MessageIntent} from '@n8n-werk/protocol';
import type {ThreadTopic} from '@n8n-werk/protocol/host-api/types';

import type {AppContext} from '../app-context';
import {isHiddenThread} from '../pr-review/hidden-thread';
import {smallThreadModel} from '../thread-model';

interface TurnEntry {
  turnIndex: number;
  text: string;
  at?: number;
  isResume: boolean;
}

export interface TopicTracker {
  onRetitled(threadId: string, title: string): void;
  onMessageSent(
    threadId: string,
    text: string,
    intent?: MessageIntent,
  ): Promise<void>;
  ensureBackfilled(threadId: string): Promise<void>;
}

/** Extracts every `turn.started` event with its exact 0-based turn index (matching TranscriptView's `data-turn`). */
export function extractTurns(events: readonly CoreEvent[]): TurnEntry[] {
  const turns: TurnEntry[] = [];
  let turnIndex = 0;

  for (const e of events) {
    if (e.type !== 'turn.started') continue;
    turns.push({
      turnIndex,
      text: e.text,
      at: e.at,
      isResume: e.intent?.kind === 'resume',
    });

    turnIndex += 1;
  }

  return turns;
}

/**
 * Tracks topic checkpoints on threads:
 * - New threads seed turn 0 when `retitle` finishes, then run incremental shift checks on later turns.
 * - Existing threads that predate topic tracking are lazily backfilled in one small-model call when opened
 *   or continued, recording `topicsCheckedTurns` so single-topic threads aren't re-analyzed.
 */
export function createTopicTracker(ctx: AppContext): TopicTracker {
  const {store} = ctx;
  const inFlight = new Set<string>();

  const eligible = (threadId: string): boolean => {
    const meta = store.thread(threadId);
    if (!meta) return false;
    if (isHiddenThread(meta) || meta.automationId) return false;
    if (ctx.bots.ofThread(threadId)) return false;

    return true;
  };

  async function runBackfill(
    threadId: string,
    threadTitle: string,
    turns: readonly TurnEntry[],
  ): Promise<void> {
    const userTurns = turns.filter(t => !t.isResume && t.text.trim());

    if (userTurns.length < 2) {
      if (store.thread(threadId)) {
        store.updateThread(threadId, {topicsCheckedTurns: turns.length});
      }

      return;
    }

    const small = smallThreadModel(ctx, threadId);
    if (!small) return;

    const extracted = await extractThreadTopics({
      model: small.model,
      providerOptions: small.providerOptions,
      threadTitle,
      turns: userTurns.map(t => ({turnIndex: t.turnIndex, text: t.text})),
    });

    store.refresh();
    const latest = store.thread(threadId);
    if (!latest) return;

    const atByTurn = new Map(turns.map(t => [t.turnIndex, t.at]));
    const topics: ThreadTopic[] = extracted.map(cp => ({
      id: `t-${cp.turnIndex}`,
      label: cp.label,
      turnIndex: cp.turnIndex,
      createdAt: atByTurn.get(cp.turnIndex) ?? latest.createdAt,
    }));

    store.updateThread(threadId, {
      ...(topics.length ? {topics} : {}),
      topicsCheckedTurns: turns.length,
    });

    if (topics.length >= 2) ctx.broadcastWorkspace();
  }

  function onRetitled(threadId: string, title: string): void {
    const meta = store.thread(threadId);
    if (!meta || !eligible(threadId)) return;
    if (meta.topics?.length) return;

    store.updateThread(threadId, {
      topics: [
        {
          id: 't-0',
          label: title,
          turnIndex: 0,
          createdAt: meta.createdAt,
        },
      ],
      topicsCheckedTurns: Math.max(meta.topicsCheckedTurns ?? 0, 1),
    });
  }

  async function ensureBackfilled(threadId: string): Promise<void> {
    if (inFlight.has(threadId) || !eligible(threadId)) return;
    const meta = store.thread(threadId);
    if (!meta || meta.topicsCheckedTurns !== undefined) return;

    inFlight.add(threadId);

    try {
      const events = await ctx.threads.events(threadId);
      const turns = extractTurns(events);
      await runBackfill(threadId, meta.title, turns);
    } catch (err) {
      console.error('Thread topic backfill error:', err);
    } finally {
      inFlight.delete(threadId);
    }
  }

  async function onMessageSent(
    threadId: string,
    text: string,
    intent?: MessageIntent,
  ): Promise<void> {
    if (intent?.kind === 'resume' || !text.trim()) return;
    if (inFlight.has(threadId) || !eligible(threadId)) return;

    inFlight.add(threadId);

    try {
      const meta = store.thread(threadId);
      if (!meta) return;

      const events = await ctx.threads.events(threadId);
      const turns = extractTurns(events);
      const lastTurn = turns.at(-1);
      if (turns.length < 2 || !lastTurn) return;

      const checked = meta.topicsCheckedTurns ?? 0;

      // Existing thread with unchecked earlier turns: backfill everything (including this new turn) in one call.
      if (checked < turns.length - 1) {
        await runBackfill(threadId, meta.title, turns);

        return;
      }

      if (isTrivialFollowUp(text)) {
        store.updateThread(threadId, {topicsCheckedTurns: turns.length});

        return;
      }

      const small = smallThreadModel(ctx, threadId);
      if (!small) return;

      const existing: ThreadTopic[] = meta.topics?.length
        ? meta.topics
        : [
            {
              id: 't-0',
              label: meta.title,
              turnIndex: 0,
              createdAt: meta.createdAt,
            },
          ];

      const currentTopic = existing.at(-1)?.label ?? meta.title;
      const previousTopics = existing.slice(0, -1).map(t => t.label);

      const nextLabel = await detectTopicShift({
        model: small.model,
        providerOptions: small.providerOptions,
        currentTopic,
        previousTopics,
        message: text,
      });

      store.refresh();
      const latest = store.thread(threadId);
      if (!latest) return;

      if (!nextLabel) {
        store.updateThread(threadId, {topicsCheckedTurns: turns.length});

        return;
      }

      const base = latest.topics?.length ? latest.topics : existing;
      const already = base.some(t => t.turnIndex === lastTurn.turnIndex);
      const nextTopics: ThreadTopic[] = already
        ? base
        : [
            ...base,
            {
              id: `t-${lastTurn.turnIndex}`,
              label: nextLabel,
              turnIndex: lastTurn.turnIndex,
              createdAt: lastTurn.at ?? Date.now(),
            },
          ];

      store.updateThread(threadId, {
        topics: nextTopics,
        topicsCheckedTurns: turns.length,
      });

      if (nextTopics.length >= 2) ctx.broadcastWorkspace();
    } catch (err) {
      console.error('Thread topic shift error:', err);
    } finally {
      inFlight.delete(threadId);
    }
  }

  return {onRetitled, onMessageSent, ensureBackfilled};
}
