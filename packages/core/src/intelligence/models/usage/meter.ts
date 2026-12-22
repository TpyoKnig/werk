import {AsyncLocalStorage} from 'node:async_hooks';
import {randomUUID} from 'node:crypto';

import type {
  JSONObject,
  LanguageModelV4Content,
  LanguageModelV4FinishReason,
  LanguageModelV4Middleware,
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
  LanguageModelV4Usage,
  SharedV4ProviderMetadata,
} from '@ai-sdk/provider';
import type {
  CallCost,
  CallUsage,
  ModelPrice,
  UsageFeature,
  UsageRecord,
} from '@n8n-werk/protocol';

import type {ModelConfig} from '../model-config.ts';
import {addCallUsage, addCosts, callUsage, priceCall} from './price.ts';

export type AiObservedMessagePart =
  | {type: 'text'; text: string}
  | {type: 'reasoning'; text: string}
  | {type: 'function'; function: {name: string; arguments: unknown}}
  | {type: 'file'; mediaType?: string; name?: string};

export interface AiObservedMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | AiObservedMessagePart[];
}

export interface AiCallObservation {
  traceId: string;
  sessionId: string | null;
  spanId: string;
  parentId?: string;
  spanName: string;
  feature: UsageFeature;
  threadId?: string;
  projectId?: string;
  agentId?: string;
  botId?: string;
  providerId: string;
  apiModel: string;
  modelId: string;
  baseUrl?: string;
  stream: boolean;
  latencySeconds: number;
  timeToFirstTokenSeconds?: number;
  status: UsageRecord['status'];
  stopReason?: string;
  httpStatus?: number;
  usage: CallUsage | null;
  cost: CallCost | null;
  input?: AiObservedMessage[];
  output?: AiObservedMessage[];
  error?: unknown;
}

/**
 * Provider-agnostic observer notified once per model call when it ends. Must not throw.
 * `wantsContent` says whether it reads a call's `input` and `output`: when it answers false as a call starts, they are
 * left out, since writing out the whole prompt on every call costs time that grows with the conversation.
 */
export type AiCallObserver = ((observation: AiCallObservation) => void) & {
  wantsContent?: () => boolean;
};

/** What a model call is for and whose it is, so the ledger can say where spend went. */
export interface UsageTags {
  feature?: UsageFeature;
  threadId?: string;
  projectId?: string;
  /** The subagent making the calls. */
  agentId?: string;
  /** The bot the calls are for. */
  botId?: string;
  /** Active trace ID grouping all generations and spans in a turn or operation. */
  traceId?: string;
  /** Optional parent span ID for nested calls (e.g. subagents). */
  parentSpanId?: string;
  /** Keep metering and timings, but never send private prompts, replies or raw errors to AI observers. */
  privateContent?: boolean;
  /** True when the call is covered by a subscription plan (Claude / ChatGPT): priced at the model's API rates, and marked as a plan call. */
  subscription?: boolean;
  /** Per-scope AI call observer (overrides process-wide observer for multi-tenant hosts). */
  observer?: AiCallObserver;
}

/** Where metered calls go, and the prices they're charged at. The host installs one with `setUsageMeter`. */
export interface UsageMeter {
  /** The model's rates now, from the catalog; null when none are listed (custom models). */
  priceOf(config: ModelConfig): ModelPrice | null;
  /** Called once per call, when it ends. Must not throw. */
  record(record: UsageRecord): void;
}

const scope = new AsyncLocalStorage<UsageTags>();
let meter: UsageMeter | undefined;
let aiObserver: AiCallObserver | undefined;

/** Installs where every model call made from now on is recorded. Pass undefined to stop recording. */
export function setUsageMeter(next: UsageMeter | undefined): void {
  meter = next;
}

/** Installs a provider-agnostic observer for every model call (AI observability / error tracking). */
export function setAiObserver(next: AiCallObserver | undefined): void {
  aiObserver = next;
}

/**
 * Runs `fn` with model calls it starts tagged: with what they're for, and whose they are. Tags nest: an inner scope
 * keeps the outer one's thread and replaces only what it names. Start a call inside the scope; the async work it
 * leads to (each step of a multi-step stream) stays tagged.
 */
export function withUsage<T>(tags: UsageTags, fn: () => T): T {
  return scope.run({...scope.getStore(), ...tags}, fn);
}

/** The tags of the scope this runs in. */
export function usageTags(): UsageTags {
  return {...scope.getStore()};
}

/** Where the meter leaves a call's usage and cost on its result, for callers that show them. */
const KEY = 'n8n-werk';

export interface Metered {
  usage: CallUsage | null;
  cost: CallCost | null;
}

/** A call's metered usage, read off the provider metadata of a step (or a whole result, for one-step calls). */
export function metered(
  providerMetadata: SharedV4ProviderMetadata | undefined,
): Metered | undefined {
  const m = providerMetadata?.[KEY] as unknown as Metered | undefined;

  return m && typeof m === 'object' ? m : undefined;
}

/** What several calls (a result's steps) used and cost together. */
export function meteredSteps(
  steps: readonly {providerMetadata?: SharedV4ProviderMetadata}[],
): Metered & {calls: number} {
  let usage: CallUsage | null = null;
  const costs: (CallCost | null)[] = [];
  let calls = 0;

  for (const s of steps) {
    const m = metered(s.providerMetadata);
    if (!m) continue;
    calls++;
    usage = addCallUsage(usage, m.usage);
    costs.push(m.cost);
  }

  return {usage, cost: addCosts(costs), calls};
}

function withMetered(
  providerMetadata: SharedV4ProviderMetadata | undefined,
  m: Metered,
): SharedV4ProviderMetadata {
  return {...providerMetadata, [KEY]: m as unknown as JSONObject};
}

const isAbort = (err: unknown, signal?: AbortSignal) =>
  signal?.aborted ||
  (err instanceof Error &&
    (err.name === 'AbortError' || err.name === 'TimeoutError'));

function parseJsonSafe(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

function serializePrompt(
  prompt: LanguageModelV4Prompt | undefined,
): AiObservedMessage[] | undefined {
  if (!prompt || prompt.length === 0) return undefined;
  const out: AiObservedMessage[] = [];

  for (const msg of prompt) {
    if (msg.role === 'system') {
      out.push({role: 'system', content: msg.content});
      continue;
    }

    const parts: AiObservedMessagePart[] = [];

    for (const part of msg.content) {
      if (part.type === 'text') {
        parts.push({type: 'text', text: part.text});
      } else if (part.type === 'reasoning') {
        parts.push({type: 'reasoning', text: part.text});
      } else if (part.type === 'tool-call') {
        parts.push({
          type: 'function',
          function: {
            name: part.toolName,
            arguments:
              typeof part.input === 'string'
                ? parseJsonSafe(part.input)
                : part.input,
          },
        });
      } else if (part.type === 'tool-result') {
        parts.push({
          type: 'text',
          text: `[${part.toolName} result] ${typeof part.output === 'string' ? part.output : JSON.stringify(part.output)}`,
        });
      } else if (part.type === 'file') {
        parts.push({
          type: 'file',
          ...(part.mediaType ? {mediaType: part.mediaType} : {}),
          ...(part.filename ? {name: part.filename} : {}),
        });
      }
    }

    if (parts.length === 1 && parts[0]!.type === 'text') {
      out.push({role: msg.role, content: parts[0]!.text});
    } else if (parts.length > 0) {
      out.push({role: msg.role, content: parts});
    }
  }

  return out.length > 0 ? out : undefined;
}

function serializeGenerateContent(
  content: readonly LanguageModelV4Content[] | undefined,
): AiObservedMessage[] | undefined {
  if (!content || content.length === 0) return undefined;
  const parts: AiObservedMessagePart[] = [];

  for (const part of content) {
    if (part.type === 'text') {
      parts.push({type: 'text', text: part.text});
    } else if (part.type === 'reasoning') {
      parts.push({type: 'reasoning', text: part.text});
    } else if (part.type === 'tool-call') {
      parts.push({
        type: 'function',
        function: {
          name: part.toolName,
          arguments:
            typeof part.input === 'string'
              ? parseJsonSafe(part.input)
              : part.input,
        },
      });
    } else if (part.type === 'file') {
      parts.push({
        type: 'file',
        ...(part.mediaType ? {mediaType: part.mediaType} : {}),
      });
    }
  }

  if (parts.length === 0) return undefined;

  if (parts.length === 1 && parts[0]!.type === 'text') {
    return [{role: 'assistant', content: parts[0]!.text}];
  }

  return [{role: 'assistant', content: parts}];
}

function finishReasonString(
  reason: LanguageModelV4FinishReason | string | undefined,
): string | undefined {
  if (!reason) return undefined;
  if (typeof reason === 'string') return reason;

  return reason.unified ?? reason.raw ?? undefined;
}

function extractHttpStatus(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const rec = err as {statusCode?: unknown; status?: unknown; cause?: unknown};
  if (typeof rec.statusCode === 'number') return rec.statusCode;
  if (typeof rec.status === 'number') return rec.status;

  if (rec.cause && typeof rec.cause === 'object') {
    const cause = rec.cause as {statusCode?: unknown; status?: unknown};
    if (typeof cause.statusCode === 'number') return cause.statusCode;
    if (typeof cause.status === 'number') return cause.status;
  }

  return undefined;
}

function emitObservation(
  config: ModelConfig,
  tags: UsageTags,
  meteredResult: Metered,
  details: {
    stream: boolean;
    startedAt: number;
    firstTokenAt?: number;
    status: UsageRecord['status'];
    stopReason?: string;
    input?: AiObservedMessage[];
    output?: AiObservedMessage[];
    error?: unknown;
  },
): void {
  const observer = tags.observer ?? aiObserver;
  if (!observer) return;

  const endedAt = Date.now();
  const feature = tags.feature ?? 'other';

  try {
    observer({
      traceId: tags.traceId ?? randomUUID(),
      sessionId: tags.threadId ?? null,
      spanId: randomUUID(),
      ...(tags.parentSpanId ? {parentId: tags.parentSpanId} : {}),
      spanName: feature,
      feature,
      ...(tags.threadId ? {threadId: tags.threadId} : {}),
      ...(tags.projectId ? {projectId: tags.projectId} : {}),
      ...(tags.agentId ? {agentId: tags.agentId} : {}),
      ...(tags.botId ? {botId: tags.botId} : {}),
      providerId: config.providerId,
      apiModel: config.modelId,
      modelId: config.id,
      ...(config.baseURL ? {baseUrl: config.baseURL} : {}),
      stream: details.stream,
      latencySeconds: Math.max(0, (endedAt - details.startedAt) / 1000),
      ...(details.firstTokenAt !== undefined
        ? {
            timeToFirstTokenSeconds: Math.max(
              0,
              (details.firstTokenAt - details.startedAt) / 1000,
            ),
          }
        : {}),
      status: details.status,
      ...(details.stopReason ? {stopReason: details.stopReason} : {}),
      ...(extractHttpStatus(details.error) !== undefined
        ? {httpStatus: extractHttpStatus(details.error)}
        : {}),
      usage: meteredResult.usage,
      cost: meteredResult.cost,
      ...(!tags.privateContent && {
        ...(details.input ? {input: details.input} : {}),
        ...(details.output ? {output: details.output} : {}),
        ...(details.error !== undefined ? {error: details.error} : {}),
      }),
    });
  } catch {
    // Observability must never break model calls.
  }
}

/** Whether the call's observer reads its prompt and reply (see `AiCallObserver`). */
function observesContent(tags: UsageTags): boolean {
  const observer = tags.observer ?? aiObserver;

  return Boolean(observer) && (observer?.wantsContent?.() ?? true);
}

/** Records one call with the meter, priced at the model's rates now. Returns what it used and cost. */
function record(
  config: ModelConfig,
  tags: UsageTags,
  status: UsageRecord['status'],
  reported: LanguageModelV4Usage | null,
  startedAt: number,
  firstTokenAt?: number,
): Metered {
  const finishedAt = Math.max(startedAt, firstTokenAt ?? startedAt, Date.now());
  // Some adapters leave all counts undefined when no usage was reported.
  const usage =
    reported &&
    [
      ...Object.values(reported.inputTokens),
      ...Object.values(reported.outputTokens),
    ].some(value => typeof value === 'number')
      ? callUsage(reported)
      : null;

  const sink = meter;
  if (!sink) return {usage, cost: null};
  let price: ModelPrice | null = null;

  // Plan calls are priced at the model's API rates too, so what they would have cost is known; `subscription` marks them.
  try {
    price = sink.priceOf(config);
  } catch {}

  const cost = usage ? priceCall(usage, price) : null;

  try {
    sink.record({
      v: 1,
      at: finishedAt,
      startedAt,
      ...(firstTokenAt !== undefined && {firstTokenAt}),
      finishedAt,
      feature: tags.feature ?? 'other',
      ...(tags.threadId ? {threadId: tags.threadId} : {}),
      ...(tags.projectId ? {projectId: tags.projectId} : {}),
      ...(tags.agentId ? {agentId: tags.agentId} : {}),
      ...(tags.botId ? {botId: tags.botId} : {}),
      modelId: config.id,
      modelName: config.name,
      providerId: config.providerId,
      apiModel: config.modelId,
      status,
      usage,
      price,
      cost,
      ...(tags.subscription ? {subscription: true} : {}),
    });
  } catch (err) {
    console.warn(`Couldn't record a model call: ${(err as Error).message}`);
  }

  return {usage, cost};
}

/**
 * Records every call to the model it wraps, once, when it ends: with its usage, priced at the model's rates then,
 * tagged with `defaults` and then the scope it was started in (see `withUsage`). Calls stopped or failed before the provider reported usage
 * are recorded too, without it. The usage and cost are also left on the call's provider metadata (see `metered`).
 */
export function meteringMiddleware(
  config: ModelConfig,
  defaults: UsageTags = {},
): LanguageModelV4Middleware {
  // A model built for a thread is that thread's whatever scope calls it; the scope says what the call is for.
  const usageTags = (): UsageTags => {
    const s = scope.getStore();

    return {
      ...defaults,
      ...s,
      threadId: defaults.threadId ?? s?.threadId,
      projectId: defaults.projectId ?? s?.projectId,
      subscription: defaults.subscription ?? s?.subscription,
    };
  };

  return {
    specificationVersion: 'v4',

    wrapGenerate: async ({doGenerate, params}) => {
      const tags = usageTags();
      const startedAt = Date.now();
      const hasObserver = Boolean(tags.observer ?? aiObserver);
      const withContent = observesContent(tags);
      const input = withContent ? serializePrompt(params.prompt) : undefined;

      try {
        const result = await doGenerate();
        const m = record(config, tags, 'ok', result.usage, startedAt);

        if (hasObserver) {
          emitObservation(config, tags, m, {
            stream: false,
            startedAt,
            status: 'ok',
            stopReason: finishReasonString(result.finishReason),
            input,
            output: withContent
              ? serializeGenerateContent(result.content)
              : undefined,
          });
        }

        return {
          ...result,
          providerMetadata: withMetered(result.providerMetadata, m),
        };
      } catch (err) {
        const status = isAbort(err, params.abortSignal) ? 'aborted' : 'error';
        const m = record(config, tags, status, null, startedAt);

        if (hasObserver) {
          emitObservation(config, tags, m, {
            stream: false,
            startedAt,
            status,
            input,
            error: err,
          });
        }

        throw err;
      }
    },

    wrapStream: async ({doStream, params}) => {
      const tags = usageTags();
      const startedAt = Date.now();
      const hasObserver = Boolean(tags.observer ?? aiObserver);
      const withContent = observesContent(tags);
      const input = withContent ? serializePrompt(params.prompt) : undefined;
      const signal = params.abortSignal;
      let settled = false;
      let failed = false;
      let firstTokenAt: number | undefined;
      let streamError: unknown;
      let textBuf = '';
      let reasoningBuf = '';
      const toolCalls: AiObservedMessagePart[] = [];

      const buildStreamOutput = (): AiObservedMessage[] | undefined => {
        if (!withContent) return undefined;
        const parts: AiObservedMessagePart[] = [];
        if (reasoningBuf) parts.push({type: 'reasoning', text: reasoningBuf});
        if (textBuf) parts.push({type: 'text', text: textBuf});
        parts.push(...toolCalls);
        if (parts.length === 0) return undefined;

        if (parts.length === 1 && parts[0]!.type === 'text') {
          return [{role: 'assistant', content: parts[0]!.text}];
        }

        return [{role: 'assistant', content: parts}];
      };

      const settle = (
        status: UsageRecord['status'],
        usage: LanguageModelV4Usage | null,
        stopReason?: string,
        error?: unknown,
      ): Metered | undefined => {
        if (settled) return undefined;
        settled = true;
        signal?.removeEventListener('abort', onAbort);

        const m = record(config, tags, status, usage, startedAt, firstTokenAt);

        if (hasObserver) {
          emitObservation(config, tags, m, {
            stream: true,
            startedAt,
            firstTokenAt,
            status,
            stopReason,
            input,
            output: buildStreamOutput(),
            error: error ?? streamError,
          });
        }

        return m;
      };

      // A stopped call may never be read again, so it's recorded when it's stopped rather than when its stream ends.
      const onAbort = () => settle('aborted', null);
      signal?.addEventListener('abort', onAbort, {once: true});
      let result: Awaited<ReturnType<typeof doStream>>;

      try {
        result = await doStream();
      } catch (err) {
        settle(
          isAbort(err, signal) ? 'aborted' : 'error',
          null,
          undefined,
          err,
        );

        throw err;
      }

      const reader = result.stream.getReader();

      const stream = new ReadableStream<LanguageModelV4StreamPart>({
        async pull(controller) {
          try {
            const {done, value} = await reader.read();

            if (done) {
              // Ended without the provider reporting usage.
              settle(signal?.aborted && !failed ? 'aborted' : 'error', null);
              controller.close();

              return;
            }

            if (
              firstTokenAt === undefined &&
              (value.type === 'tool-call' ||
                ((value.type === 'text-delta' ||
                  value.type === 'reasoning-delta' ||
                  value.type === 'tool-input-delta') &&
                  value.delta))
            ) {
              firstTokenAt = Math.max(startedAt, Date.now());
            }

            if (withContent) {
              if (value.type === 'text-delta') {
                textBuf += value.delta;
              } else if (value.type === 'reasoning-delta') {
                reasoningBuf += value.delta;
              } else if (value.type === 'tool-call') {
                toolCalls.push({
                  type: 'function',
                  function: {
                    name: value.toolName,
                    arguments:
                      typeof value.input === 'string'
                        ? parseJsonSafe(value.input)
                        : value.input,
                  },
                });
              }
            }

            if (value.type === 'finish') {
              const m = settle(
                'ok',
                value.usage,
                finishReasonString(value.finishReason),
              );

              controller.enqueue(
                m
                  ? {
                      ...value,
                      providerMetadata: withMetered(value.providerMetadata, m),
                    }
                  : value,
              );

              return;
            }

            if (value.type === 'error') {
              failed = true;
              streamError = value.error;
            }

            controller.enqueue(value);
          } catch (err) {
            settle(
              isAbort(err, signal) ? 'aborted' : 'error',
              null,
              undefined,
              err,
            );

            controller.error(err);
          }
        },
        cancel(reason) {
          settle('aborted', null);

          return reader.cancel(reason);
        },
      });

      return {...result, stream};
    },
  };
}
