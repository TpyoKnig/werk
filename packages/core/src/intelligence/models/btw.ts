import {type LanguageModel, type ModelMessage, streamText} from 'ai';

import {
  closeUnansweredCalls,
  dropSignedThinking,
} from '../../control/loop/history.ts';
import {ROLE} from '../../shared/constants.ts';
import {withTimeout} from '../../shared/signal.ts';
import {wellFormedDeep} from '../../shared/text.ts';
import {modelView} from '../memory/index.ts';
import type {ModelHarness} from './harness/harness.ts';
import type {ProviderOptions} from './model-config.ts';
import {withUsage} from './usage/meter.ts';

const BTW_SYSTEM = `You are answering a quick side question (/btw) from the user while they work in this conversation.

- Answer from the conversation context directly and concisely.
- You have no tools and cannot read files, run commands, or make edits for this question. If answering would require checking something not in the conversation, say so briefly.
- Do not repeat or continue the main task; only answer the side question.
- Keep your answer focused and easy to scan.`;

const BTW_USER_PREFIX =
  '[Side question (/btw) - ephemeral, not part of the main conversation. Answer concisely from context only; you have no tools.]\n\n';

/**
 * Prepares a read-only snapshot of a thread's conversation history for a single-shot `/btw` call:
 * clones the model view, closes any in-flight tool calls (when the main turn is mid-step) so providers
 * accept the message sequence, strips Anthropic thinking signatures (since the system prompt and tool
 * list differ), and appends the side question.
 */
export function buildBtwMessages(
  history: readonly ModelMessage[],
  question: string,
): ModelMessage[] {
  const messages = modelView(history).map(m =>
    Array.isArray(m.content) ? {...m, content: [...m.content]} : {...m},
  ) as ModelMessage[];

  closeUnansweredCalls(messages, () => 'not-run');
  dropSignedThinking(messages, 0, 'all');
  messages.push({
    role: ROLE.user,
    content: `${BTW_USER_PREFIX}${question}`,
  });

  return wellFormedDeep(messages);
}

/**
 * Streams a single-turn, tool-less answer to a `/btw` side question against a thread's conversation
 * snapshot. Never mutates `history`.
 */
export async function streamBtwAnswer(opts: {
  model: LanguageModel;
  providerOptions?: ProviderOptions;
  harness?: ModelHarness;
  cacheKey?: string;
  history: readonly ModelMessage[];
  question: string;
  onDelta: (text: string) => void;
  abortSignal?: AbortSignal;
}): Promise<string> {
  const messages = buildBtwMessages(opts.history, opts.question);
  const call = {
    sessionId: opts.cacheKey ?? 'btw',
    cacheKey: opts.cacheKey ?? 'btw',
    step: 0,
    oneShot: true,
  };

  const transformed = opts.harness
    ? wellFormedDeep(opts.harness.messages(messages, call))
    : messages;

  const providerOptions = opts.harness
    ? opts.harness.request({...opts.providerOptions}, call)
    : opts.providerOptions;

  return withUsage({feature: 'btw'}, async () => {
    const result = streamText({
      model: opts.model,
      providerOptions,
      system: BTW_SYSTEM,
      messages: transformed,
      maxOutputTokens: 2048,
      abortSignal: withTimeout(opts.abortSignal, 60_000),
    });

    let written = '';

    for await (const part of result.fullStream) {
      if (part.type === 'text-delta') {
        written += part.text;
        opts.onDelta(part.text);
      } else if (part.type === 'error') {
        throw part.error instanceof Error
          ? part.error
          : new Error(String(part.error));
      }
    }

    return written;
  });
}
