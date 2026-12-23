/**
 * Policy for model replies with no usable completion.
 *
 * Reasons for retrying:
 * - `TOOL_IN_TEXT`: keep any visible prefix and ask for a real call, then plain prose.
 * - `MALFORMED_FUNCTION_CALL`: server-side JSON validation rejected a tool call; retry up to twice with escalating
 *   steering hints so the model simplifies the call instead of repeating it verbatim.
 * - Transient provider/stream error (`finishReason === 'error'`): usually an upstream hiccup (e.g. OpenRouter/Vertex
 *   mid-stream reset); wait briefly with exponential backoff before retrying without confusing the model with a
 *   scolding hint.
 * - Thinking-only or generic stop (`stop`, `other`, etc.): the model burned reasoning tokens or stopped without
 *   producing output; retry with an ephemeral steering hint so the next request is not byte-identical.
 */

import {BLOCKED_REPLY_MESSAGE, isSafetyFinishReason} from './safety.ts';

export type EmptyReplyKind = 'malformed' | 'error' | 'safety' | 'empty';

const LENGTH_FINISH_REASONS = new Set(['length', 'max_tokens']);

export interface IncompleteReplyFailure {
  kind: 'length' | 'error' | 'safety' | 'malformed';
  message: string;
}

/**
 * Whether a non-empty reply with no tool calls ended abnormally (cut off mid-reply) rather than stopping normally.
 * Returns `undefined` for normal completions (`stop`, etc.).
 */
export function incompleteReplyFailure(
  finishReason: string | undefined,
): IncompleteReplyFailure | undefined {
  if (!finishReason) return undefined;
  const normalized = finishReason.trim().toLowerCase();

  if (LENGTH_FINISH_REASONS.has(normalized)) {
    return {
      kind: 'length',
      message:
        'The reply was cut off because it reached the model output token limit.',
    };
  }

  if (normalized === 'error') {
    return {
      kind: 'error',
      message:
        'The reply was cut off mid-stream due to a model provider error.',
    };
  }

  if (isSafetyFinishReason(finishReason)) {
    return {
      kind: 'safety',
      message: BLOCKED_REPLY_MESSAGE,
    };
  }

  if (finishReason === 'MALFORMED_FUNCTION_CALL') {
    return {
      kind: 'malformed',
      message:
        'The reply stopped early because the model provider rejected a malformed tool call.',
    };
  }

  return undefined;
}

export interface EmptyReplyDecision {
  retry: boolean;
  /** Milliseconds to wait before retrying, when the failure looks transient. */
  delayMs: number;
  /** Ephemeral steering reminder appended on the retry, if any. */
  hint?: string;
}

const MAX_RETRIES: Record<EmptyReplyKind, number> = {
  malformed: 2,
  error: 2,
  safety: 0,
  empty: 1,
};

/** Backoff schedule (ms) for transient `finishReason === 'error'` empty replies, indexed by 0-based retry count. */
export const ERROR_RETRY_DELAYS_MS = [1_000, 3_000] as const;

export function classifyEmptyReply(
  finishReason: string | undefined,
): EmptyReplyKind {
  if (finishReason === 'TOOL_IN_TEXT') return 'malformed';
  if (finishReason === 'MALFORMED_FUNCTION_CALL') return 'malformed';
  if (finishReason?.toLowerCase() === 'error') return 'error';
  if (isSafetyFinishReason(finishReason)) return 'safety';

  return 'empty';
}

/** Decides whether and how to retry after an empty reply. `retriesSoFar` is 0 on the first empty reply for this step. */
export function decideEmptyRetry(
  finishReason: string | undefined,
  retriesSoFar: number,
  opts: {hadReasoning?: boolean; errorDelaysMs?: readonly number[]} = {},
): EmptyReplyDecision {
  const kind = classifyEmptyReply(finishReason);
  const maxRetries =
    kind === 'empty' && opts.hadReasoning ? 2 : MAX_RETRIES[kind];

  if (retriesSoFar >= maxRetries) {
    return {retry: false, delayMs: 0};
  }

  const attempt = retriesSoFar + 1;

  if (kind === 'safety') {
    return {retry: false, delayMs: 0};
  }

  if (kind === 'error') {
    const delays = opts.errorDelaysMs ?? ERROR_RETRY_DELAYS_MS;
    const delayMs = delays[retriesSoFar] ?? delays.at(-1) ?? 0;

    return {retry: true, delayMs};
  }

  return {
    retry: true,
    delayMs: 0,
    hint: emptyRetryHint(kind, finishReason, attempt, opts.hadReasoning),
  };
}

function emptyRetryHint(
  kind: Exclude<EmptyReplyKind, 'error' | 'safety'>,
  finishReason: string | undefined,
  attempt: number,
  hadReasoning?: boolean,
): string {
  if (finishReason === 'TOOL_IN_TEXT') {
    return attempt === 1
      ? '<system_reminder>Your tool call appeared as text and was not executed. Continue without repeating any visible answer. Use a structured tool call or answer in plain text.</system_reminder>'
      : '<system_reminder>The tool call was again written as text and not executed. Finish the answer in plain text without repeating the visible part.</system_reminder>';
  }

  if (kind === 'malformed') {
    if (attempt >= 2) {
      return '<system_reminder>Your tool call was rejected again as malformed (finish reason: MALFORMED_FUNCTION_CALL), so nothing was sent or executed. Do not repeat the same large tool call. Break the work into a much smaller, simpler tool call with minimal JSON arguments, or explain briefly in plain text what you need to do next.</system_reminder>';
    }

    return '<system_reminder>Your previous tool call was rejected by the model provider as malformed (finish reason: MALFORMED_FUNCTION_CALL), so nothing was sent or executed. Retry the step with valid JSON arguments. If the call had a large string argument (such as a long prompt, file edit, or patch), keep it shorter, split it into smaller calls, or double-check escaping of quotes and newlines.</system_reminder>';
  }

  if (hadReasoning) {
    return '<system_reminder>Your previous reply only contained internal thinking and ended without any visible text or tool calls. Do not stop after thinking: emit your next tool call or write your reply to the user now.</system_reminder>';
  }

  return `<system_reminder>Your previous reply ended with no text and no tool calls${
    finishReason ? ` (finish reason: ${finishReason})` : ''
  }. Continue and respond with either a tool call or a message to the user.</system_reminder>`;
}

/** Why a turn failed when the model kept ending its reply with nothing in it. */
export function emptyReplyMessage(
  finishReason: string | undefined,
  attempts = 2,
): string {
  if (classifyEmptyReply(finishReason) === 'safety') {
    return BLOCKED_REPLY_MESSAGE;
  }

  if (finishReason === 'TOOL_IN_TEXT') {
    return 'The model kept writing a tool call as text. The call was not executed.';
  }

  const count = attempts === 2 ? 'twice' : `${attempts} times`;

  return `The model ended its reply ${count} without writing anything or calling a tool${
    finishReason ? ` (finish reason: ${finishReason})` : ''
  }.`;
}

/** Waits `ms` milliseconds, rejecting with an abort error if `signal` fires first. */
export function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal.aborted) return Promise.reject(new Error('aborted'));

  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    };

    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    signal.addEventListener('abort', onAbort, {once: true});
  });
}
