import {type ModelMessage, streamText} from 'ai';

import {ROLE} from '../../shared/constants.ts';
import {errorMessage} from '../../shared/errors.ts';
import {safeSlice, wellFormed} from '../../shared/text.ts';
import {
  CHARS_PER_TOKEN,
  estimateTokens as estimate,
} from '../../shared/units.ts';
import type {ModelConfig} from '../models/model-config.ts';
import {meteredSteps} from '../models/usage/meter.ts';
import type {DurableCandidate} from './long-term.ts';
import {turnStarts} from './marks.ts';
import {
  CHILD_SYSTEMS,
  OBSERVER_CONTEXT_TAIL_TOKENS,
  OBSERVER_SYSTEM,
  OBSERVER_SYSTEM_NO_DURABLE,
  observerPrompt,
  parseOutput,
  REFLECTOR_SYSTEM,
  reflectorPrompt,
} from './prompts.ts';
import {SECTION_TAGS} from './sections.ts';
import {formatTranscript} from './transcript.ts';
import {
  type Memory,
  type MemoryModel,
  type MemoryUsage,
  trackedCall,
} from './types.ts';

/** Share of the memory model's window one request may fill, leaving room for the instructions and the reply. */
const REQUEST_SHARE = 0.6;

/** Share of the size the Reflector aims for that the newest observations take, kept as they were written. */
const KEEP_SHARE = 1 / 3;

/**
 * The least and the most of its length the Reflector is asked to keep in one rewrite: a harder squeeze loses detail,
 * and a log still too long is rewritten again at the next observation, its oldest part for the second time.
 */
const REFLECT_SHARES = [0.2, 0.7] as const;
/** A rewrite longer than this share of its part failed: paying for it again and again would hardly shorten the log. */
const REFLECT_MOST_KEPT = 0.95;

/**
 * Most of the log one Reflector call rewrites. A bigger log is shortened a part at a time, oldest first, one part per
 * observation, so no call writes for long: at about 80 tokens a second, Haiku rewrites this in about a minute and a
 * half at the most it's asked to keep. Every part is squeezed as hard as a rewrite of the whole would squeeze it.
 */
const REFLECT_PART_TOKENS = 10_000;

/**
 * Most one Reflector call may take, writing or not, for a model that thinks no more than `THINKING_TOKENS`; one that
 * may think more gets that much longer, up to `REFLECT_CALL_MAX_MS`. Past it, the rewrite fails and the log is kept as
 * it was, well before the observation as a whole runs out of time (5 minutes) and is lost with it.
 */
const REFLECT_CALL_MS = 120_000;
const REFLECT_CALL_MAX_MS = 210_000;

/** Fewest tokens of log a Reflector call is worth making for; a model that can write less a reply can't shorten one. */
const MIN_PART_TOKENS = 1_000;

export interface ObserveInput {
  memory: MemoryModel;
  /** The memory so far, if any. */
  previous?: Memory;
  /** The messages since `previous`, to observe. */
  messages: readonly ModelMessage[];
  /** Number of user turns in the conversation before `messages[0]`, so transcript turn numbers match `read_history`. */
  priorTurns?: number;
  /** Above this many tokens, the log is reflected: rewritten shorter. Never, when absent. */
  reflectAboveTokens?: number;
  /**
   * The size the Reflector aims for, below `reflectAboveTokens` so the log isn't rewritten at every observation: the
   * newest observations are kept as written and the older ones rewritten to fit. Without it, the whole log is rewritten,
   * as short as the Reflector makes it.
   */
  reflectToTokens?: number;
  /** Most tokens the working set may take; a bigger one is dropped, and the one before it kept. Any size when absent. */
  workingSetTokens?: number;
  /**
   * Most Observer calls; the messages past what they can read are left for the next observation. Unlimited when absent.
   * Only applies when the memory model's window is known and the messages don't fit one call.
   */
  maxBatches?: number;
  /** Most tokens one Observer call is sent, when that's less than the memory model's window allows. */
  batchTokens?: number;
  /**
   * How long one Observer or Reflector call may go without writing, before its first words and between them; `STALL_MS`
   * when absent. A call that keeps writing isn't cut short, however long it takes: only `signal` limits that.
   */
  stallMs?: {firstChunk: number; chunk: number};
  /** Most one Reflector call may take; `REFLECT_CALL_MS` when absent. */
  reflectMs?: number;
  /**
   * Whether a round of shortening under way, which goes on until the log is down to `reflectToTokens`, takes its next
   * part even below `reflectAboveTokens`. True when absent; false while the Reflector rests after a failure.
   */
  continueReflecting?: boolean;
  /** Long-term memory as rendered for the prompt, so the Observer doesn't suggest keeping what's already kept. */
  longTerm?: string;
  /** Skip durable-fact extraction and long-term memory context to cut latency on blocking/emergency compactions. */
  skipDurable?: boolean;
  /** Subagents have neither long-term memory nor a history tool. */
  compactionOnly?: boolean;
  signal?: AbortSignal;
}

export interface ObserveResult extends Memory {
  /** How many of `messages`, from the first, the observations cover; fewer than all when `maxBatches` cut them short. */
  count: number;
  reflected: boolean;
  /** Why the Reflector failed, when it did: the log is kept as long as it was, and the observation still written. */
  reflectError?: string;
  usage: MemoryUsage;
  /** Facts the Observer found worth keeping beyond the thread; candidates for long-term memory, not saved with it. */
  durable: DurableCandidate[];
}

/**
 * How long a call may go without writing before it's given up on: a stuck call fails fast, while a long rewrite, which
 * Haiku writes at about 80 tokens a second, can take minutes. The first words wait on the whole prompt being read.
 */
const STALL_MS = {firstChunk: 60_000, chunk: 30_000};

/**
 * Most an Observer call may write. Its replies take up to about 5k tokens; one past this is a model repeating itself.
 * A Reflector call may write at most what it rewrites: a longer rewrite would be thrown away anyway.
 */
const OBSERVER_MAX_OUTPUT_TOKENS = 16_000;

/** Room in a Reflector reply for its current task and suggested response, besides the observations and any thinking. */
const REFLECT_SECTION_TOKENS = 2_000;

/**
 * Thinking room for a model whose is unknown, and for one that thinks at low effort: Haiku 5.5 thinks up to about 4k
 * at low effort and 10k at medium on a 10k part. Thinking counts towards a reply's limit, and one cut off is thrown away.
 */
const THINKING_TOKENS = 10_000;

/** Thinking room by the effort a memory model is called at; more for any higher one. */
const THINKING_BY_EFFORT: Record<string, number> = {
  none: 0,
  off: 0,
  minimal: 4_000,
  low: THINKING_TOKENS,
  on: THINKING_TOKENS,
  medium: 16_000,
};

const THINKING_MOST_TOKENS = 24_000;

/**
 * How long a model is given per token it may think, before its first words: some providers stream nothing while their
 * model thinks. About 100 tokens a second.
 */
const THINKING_MS_PER_TOKEN = 10;

/**
 * What a memory model on `config` can write in one reply and may think in one call, at the effort it's called at (see
 * `minimalReasoning`), for its `MemoryModel`.
 */
export function memoryLimits(
  config: Pick<ModelConfig, 'maxOutput' | 'reasoning' | 'effort'>,
): Pick<MemoryModel, 'maxOutput' | 'thinkingTokens'> {
  const {reasoning, effort} = config;
  let thinkingTokens = 0;

  if (reasoning && effort)
    thinkingTokens =
      reasoning.via === 'budget'
        ? (reasoning.budgets?.[reasoning.levels.indexOf(effort)] ??
          THINKING_MOST_TOKENS)
        : (THINKING_BY_EFFORT[effort] ?? THINKING_MOST_TOKENS);

  return {
    ...(config.maxOutput > 0 && {maxOutput: config.maxOutput}),
    thinkingTokens,
  };
}

/**
 * Runs the Observer on the new messages and appends what it observed to the log; then, if the log has grown too big,
 * the Reflector, which rewrites it shorter. Messages that don't fit the memory model's window in one call are observed
 * in batches, each on top of the log the one before left. A log that is already too big is rewritten first: every
 * batch is sent with the whole log, so a big one leaves little room for messages and is paid for again in each batch.
 */
export async function observe(input: ObserveInput): Promise<ObserveResult> {
  const {messages, reflectAboveTokens} = input;
  const budget = input.memory.contextWindow
    ? Math.floor(input.memory.contextWindow * REQUEST_SHARE)
    : Number.POSITIVE_INFINITY;

  // Only the Observer's batches are held to it; the Reflector still reads all it can.
  const batchBudget = Math.min(
    budget,
    input.batchTokens ?? Number.POSITIVE_INFINITY,
  );

  const usage: MemoryUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };

  const durable: DurableCandidate[] = [];
  const maxOutput = input.memory.maxOutput ?? Number.POSITIVE_INFINITY;
  const thinkingTokens = input.memory.thinkingTokens ?? THINKING_TOKENS;
  const thinkingMs = thinkingTokens * THINKING_MS_PER_TOKEN;

  // A model that shows nothing while it thinks writes its first words only after it's done.
  const stall = input.stallMs ?? {
    firstChunk: STALL_MS.firstChunk + thinkingMs,
    chunk: STALL_MS.chunk,
  };

  const reflectMs =
    input.reflectMs ??
    Math.min(
      REFLECT_CALL_MAX_MS,
      REFLECT_CALL_MS +
        Math.max(0, thinkingTokens - THINKING_TOKENS) * THINKING_MS_PER_TOKEN,
    );

  const systems = input.compactionOnly
    ? CHILD_SYSTEMS
    : {
        observer: input.skipDurable
          ? OBSERVER_SYSTEM_NO_DURABLE
          : OBSERVER_SYSTEM,
        reflector: REFLECTOR_SYSTEM,
      };

  const ask = async (
    kind: 'observer' | 'reflector',
    prompt: string,
    {
      // Reasoning tokens count against maxOutputTokens, so give the Observer room to think on top of its text cap.
      maxOutputTokens = Math.min(
        OBSERVER_MAX_OUTPUT_TOKENS + thinkingTokens,
        maxOutput,
      ),
      totalMs,
    }: {maxOutputTokens?: number; totalMs?: number} = {},
  ): Promise<Memory & {durable: DurableCandidate[]}> => {
    const result = await trackedCall(input.memory, kind, async () => {
      let failure: unknown;
      // Streamed, so a call is judged by whether it's still writing rather than by how long it has taken.
      const stream = streamText({
        model: input.memory.model,
        providerOptions: input.memory.providerOptions,
        system: systems[kind],
        // The transcript quotes tool output, which may hold a string cut mid-character; one would fail the request.
        messages: [{role: ROLE.user, content: wellFormed(prompt)}],
        temperature: 0.3,
        maxOutputTokens,
        timeout: {
          firstChunkMs: stall.firstChunk,
          chunkMs: stall.chunk,
          ...(totalMs !== undefined && {totalMs}),
        },
        abortSignal: input.signal,
        // Keeps the failure out of the console, and its cause: a request that failed outright rejects the promises
        // below only with "No output generated".
        onError: ({error}) => {
          failure ??= error;
        },
      });

      let text: string;
      let totalUsage: Awaited<typeof stream.totalUsage>;
      let finishReason: Awaited<typeof stream.finishReason>;
      let steps: Awaited<typeof stream.steps>;

      try {
        [text, totalUsage, finishReason, steps] = await Promise.all([
          stream.text,
          stream.totalUsage,
          stream.finishReason,
          stream.steps,
        ]);
      } catch (err) {
        throw failure ?? err;
      }

      // Cut off at its limit, the reply is missing its end: a rewrite would lose the observations it didn't reach.
      if (finishReason === 'length')
        throw Object.assign(
          new Error(`The ${kind} reply hit its ${maxOutputTokens} token limit`),
          {usage: totalUsage, finishReason},
        );

      return {text, totalUsage, cost: meteredSteps(steps).cost};
    });

    const {
      inputTokens = 0,
      outputTokens = 0,
      inputTokenDetails,
      outputTokenDetails,
    } = result.totalUsage;

    usage.inputTokens += inputTokens;
    usage.outputTokens += outputTokens;
    usage.cacheReadTokens += inputTokenDetails?.cacheReadTokens ?? 0;
    usage.cacheWriteTokens += inputTokenDetails?.cacheWriteTokens ?? 0;
    if (outputTokenDetails?.reasoningTokens)
      usage.reasoningTokens =
        (usage.reasoningTokens ?? 0) + outputTokenDetails.reasoningTokens;

    // Priced by the meter at the memory model's own rates, not the thread's.
    if (result.cost) {
      usage.cost = (usage.cost ?? 0) + result.cost.total;
      if (result.cost.estimated) usage.costEstimated = true;
    }

    const parsed = parseOutput(result.text);

    // Only the observations join the log: their share of what the reply wrote, tags and spacing aside.
    const written = solidLength(result.text.replace(SECTION_TAG, ''));
    const share = written ? solidLength(parsed.observations) / written : 0;
    const tokens = groundedTokens(
      parsed.observations,
      Math.round(
        textTokens(result.text, outputTokens, outputTokenDetails) * share,
      ),
    );

    return {...parsed, tokens};
  };

  let reflected = false;
  // The Reflector runs at most once an observation, so one observation takes at most one rewrite's time.
  let tried = false;

  let reflectError: string | undefined;
  const {reflectToTokens} = input;

  const due = (memory: Memory) => {
    const tokens = groundedTokens(memory.observations, memory.tokens);

    return (
      reflectAboveTokens !== undefined &&
      (tokens > reflectAboveTokens ||
        (memory.reflecting !== undefined &&
          input.continueReflecting !== false &&
          (reflectToTokens === undefined || tokens > reflectToTokens)))
    );
  };

  /**
   * The log with its next part rewritten shorter when it's over its size or a round of shortening is under way, else as
   * it is. A failed rewrite keeps the log as it was: a long log is better than none, and the next observation can try
   * again.
   */
  const shortened = async (memory: Memory): Promise<Memory> => {
    if (tried || !due(memory)) return memory;
    tried = true;
    let shorter: Memory | undefined;

    try {
      shorter = await reflect(
        memory,
        budget,
        reflectToTokens,
        {maxOutput, thinkingTokens},
        async (prompt, maxOutputTokens) => {
          const {durable: _, ...log} = await ask('reflector', prompt, {
            maxOutputTokens,
            totalMs: reflectMs,
          });

          return log;
        },
      );
    } catch (err) {
      // Stopped by the caller, the whole observation is: its messages may be gone.
      if (input.signal?.aborted) throw err;
      reflectError = errorMessage(err);
    }

    if (shorter) reflected = true;

    return shorter ?? memory;
  };

  let memory = input.previous && (await shortened(input.previous));
  let count = 0;
  let batches = 0;

  while (
    count < messages.length &&
    batches < (input.maxBatches ?? Number.POSITIVE_INFINITY)
  ) {
    // Only the recent tail of `memory.observations` is sent in `observerPrompt`, so reserve
    // room for that tail rather than the entire accumulated log.
    const carriedTokens = Math.min(
      memory?.tokens ?? 0,
      OBSERVER_CONTEXT_TAIL_TOKENS,
    );

    const room = batchBudget - carriedTokens;
    let end = batchEnd(messages, count, room);
    let observed: Awaited<ReturnType<typeof ask>> | undefined;

    const turnOffset =
      (input.priorTurns ?? 0) + turnStarts(messages.slice(0, count)).length;

    while (true) {
      try {
        observed = await ask(
          'observer',
          observerPrompt(memory, messages.slice(count, end), input.longTerm, {
            turnOffset,
            workingSetTokens: input.workingSetTokens,
            skipDurable: input.compactionOnly || input.skipDurable,
          }),
        );

        break;
      } catch (err) {
        // A dense batch that ran out of output room is retried in smaller halves before giving up.
        if (
          !input.signal?.aborted &&
          (err as {finishReason?: unknown})?.finishReason === 'length' &&
          end - count > 1
        ) {
          end = count + Math.floor((end - count) / 2);
          continue;
        }

        // The batches before it are kept; the next observation picks up from there.
        if (batches > 0) break;
        throw err;
      }
    }

    if (!observed) break;

    durable.push(...observed.durable);

    if (!observed.observations && !memory)
      throw new Error('The Observer wrote no observations');
    const {durable: _, ...log} = observed;

    if (log.workingSet && input.workingSetTokens !== undefined) {
      const fitted = trimWorkingSet(log.workingSet, input.workingSetTokens);
      if (fitted) log.workingSet = fitted;
      else delete log.workingSet;
    }

    memory = append(memory, log);
    count = end;
    batches++;
  }

  if (!memory) throw new Error('The Observer had nothing to observe');

  if (!input.signal?.aborted) memory = await shortened(memory);

  // Down to its size some other way, the round is over: the next one starts from the oldest observations again.
  if (
    memory.reflecting !== undefined &&
    reflectToTokens !== undefined &&
    groundedTokens(memory.observations, memory.tokens) <= reflectToTokens
  ) {
    const {reflecting: _, ...rest} = memory;
    memory = rest;
  }

  return {
    ...memory,
    count,
    reflected,
    ...(reflectError !== undefined && {reflectError}),
    usage,
    durable,
  };
}

/**
 * Has the Reflector rewrite the next part of the log shorter, towards `target` tokens when given: the newest
 * observations, up to a share of that size, stay as they were written, and the older ones are rewritten to fit the
 * rest. They're rewritten a part at a time, oldest first, at most `REFLECT_PART_TOKENS`, what the memory model can
 * read in one call and what it can write in one reply besides its thinking, each squeezed as hard as a rewrite of them all would be; `reflecting` marks how far a round has
 * got, so the next observation carries on from there, and is dropped when the round is over. The working set isn't
 * the Reflector's to rewrite. Undefined when that didn't make the log shorter.
 */
async function reflect(
  memory: Memory,
  budget: number,
  target: number | undefined,
  {maxOutput, thinkingTokens}: {maxOutput: number; thinkingTokens: number},
  ask: (prompt: string, maxOutputTokens: number) => Promise<Memory>,
): Promise<Memory | undefined> {
  // What a reply has room to rewrite, besides its thinking and other sections, which count towards its limit too.
  const writable = maxOutput - thinkingTokens - REFLECT_SECTION_TOKENS;

  if (writable < MIN_PART_TOKENS)
    throw new Error(
      `The memory model writes at most ${maxOutput} tokens a reply, thinking included: too few to rewrite its log`,
    );
  const text = memory.observations;
  const trackedTokens = groundedTokens(text, memory.tokens);
  const perChar = trackedTokens / Math.max(1, text.length);
  const size = (block: string) => block.length * perChar;
  // What this round has rewritten already; not where a block ends, the log was changed some other way: start over.
  const done =
    memory.reflecting !== undefined &&
    memory.reflecting > 0 &&
    text.startsWith('\n\n', memory.reflecting)
      ? memory.reflecting
      : 0;

  const earlier = text.slice(0, done);
  const earlierTokens = size(earlier);
  const blocks = text
    .slice(done)
    .replace(/^\n+/, '')
    .split(/\n{2,}/);

  let head = blocks.length;
  let kept = 0;

  if (target !== undefined)
    while (head > 1 && kept + size(blocks[head - 1]!) <= target * KEEP_SHARE)
      kept += size(blocks[--head]!);

  // Squeezed as hard as all of what's left to rewrite would be in one call, so parts don't lose more than a whole would.
  const oldTokens = blocks.slice(0, head).reduce((sum, b) => sum + size(b), 0);
  const [least, most] = REFLECT_SHARES;
  const share =
    target === undefined || oldTokens === 0
      ? undefined
      : Math.min(
          most,
          Math.max(least, (target - earlierTokens - kept) / oldTokens),
        );

  const limit = Math.min(budget, REFLECT_PART_TOKENS, writable);
  let fits = 0;
  let read = 0;

  while (fits < head && read + size(blocks[fits]!) <= limit)
    read += size(blocks[fits++]!);
  // A block bigger than a part is still taken whole, when the memory model can read it and write it back.
  if (fits === 0 && head > 0 && size(blocks[0]!) <= Math.min(budget, writable))
    fits = 1;
  if (fits === 0) return undefined;

  const part = blocks.slice(0, fits).join('\n\n');
  const after = blocks.slice(fits).join('\n\n');
  const partTokens = Math.round(size(part));

  const reflection = await ask(
    reflectorPrompt(
      {...memory, observations: part, tokens: partTokens},
      {share, older: Boolean(after), earlier: Boolean(earlier)},
    ),
    // A rewrite no shorter than what it replaces is thrown away below, so writing more is wasted; the rest is for
    // thinking and the reply's other sections, which don't count towards the log.
    Math.min(maxOutput, partTokens + thinkingTokens + REFLECT_SECTION_TOKENS),
  );

  // Shorter by its text, not by token counts: a log counted by another model's tokenizer would make a rewrite look
  // longer than it is (Haiku 5.5 counts about 40% more than 4.5 did for the same text). One that isn't is a failure,
  // so the next observations rest instead of paying for the same rewrite again.
  if (
    !reflection.observations ||
    reflection.observations.length > part.length * REFLECT_MOST_KEPT
  )
    throw new Error(
      `The Reflector's rewrite wasn't shorter than the ${partTokens} tokens it rewrote`,
    );
  // The tokenizer that counted the rest may count more than its text: the log can't grow by a shorter rewrite.
  const reflectionTokens = Math.min(reflection.tokens, partTokens);
  const rewritten = earlier
    ? `${earlier}\n\n${reflection.observations}`
    : reflection.observations;

  const observations = after ? `${rewritten}\n\n${after}` : rewritten;
  const tokens = groundedTokens(
    observations,
    Math.round(
      earlierTokens +
        reflectionTokens +
        (trackedTokens - earlierTokens - partTokens),
    ),
  );

  // Over when all but the newest observations are rewritten, or the log is down to its size.
  const over = fits >= head || (target !== undefined && tokens <= target);
  const {reflecting: _, ...shorter} = withHints(
    {...reflection, observations, tokens, workingSet: memory.workingSet},
    memory,
  );

  return over ? shorter : {...shorter, reflecting: rewritten.length};
}

/**
 * Where a batch starting at `start` ends: as many messages as fit `room` tokens, at least one turn's step. Batches end
 * where a resume could start, after tool results or before a user message, so a tool call stays with its result.
 */
function batchEnd(
  messages: readonly ModelMessage[],
  start: number,
  room: number,
): number {
  if (!Number.isFinite(room)) return messages.length;
  let size = 0;
  let end = start;
  let cut = -1;

  while (end < messages.length) {
    size += estimate(formatTranscript([messages[end]!]).length);
    end++;
    const boundary =
      end === messages.length ||
      messages[end - 1]!.role === ROLE.tool ||
      messages[end]!.role === ROLE.user;

    if (size > room && cut > start) return cut;
    if (boundary) cut = end;
  }

  return messages.length;
}

/**
 * What the reply's text took, without any reasoning before it: the size it adds to the log. Estimated from the text
 * when the provider doesn't tell text and reasoning apart.
 */
function textTokens(
  text: string,
  outputTokens: number,
  details: {textTokens?: number; reasoningTokens?: number} | undefined,
): number {
  if (details?.textTokens !== undefined) return details.textTokens;
  if (details?.reasoningTokens !== undefined)
    return Math.max(0, outputTokens - details.reasoningTokens);

  return outputTokens > 0
    ? Math.min(outputTokens, estimate(text.length))
    : estimate(text.length);
}

const SECTION_TAG = new RegExp(`</?(?:${SECTION_TAGS})>`, 'g');

const solidLength = (text: string) => text.replace(/\s+/g, '').length;

/** Floors a reported token count at the character-based estimate so tracked tokens can never drift low. */
function groundedTokens(observations: string, reported: number): number {
  return observations ? Math.max(estimate(observations.length), reported) : 0;
}

/** The new observations after the old ones; the newest hints, or the previous ones where there are none. */
function append(previous: Memory | undefined, observed: Memory): Memory {
  if (!previous) return observed;
  const observations = observed.observations
    ? `${previous.observations}\n\n${observed.observations}`
    : previous.observations;

  return withHints(
    {
      ...observed,
      observations,
      tokens: groundedTokens(
        observations,
        previous.tokens + (observed.observations ? observed.tokens : 0),
      ),
      // A round of shortening under way goes on from where it got to: new observations only join its end.
      ...(previous.reflecting !== undefined && {
        reflecting: previous.reflecting,
      }),
    },
    previous,
  );
}

function withHints(memory: Memory, fallback: Memory): Memory {
  const currentTask = memory.currentTask ?? fallback.currentTask;
  const suggestedResponse =
    memory.suggestedResponse ?? fallback.suggestedResponse;

  // Missing from a reply, it's unchanged: only a new one replaces it, so nothing in it is lost by leaving it out.
  const workingSet = memory.workingSet ?? fallback.workingSet;

  return {
    observations: memory.observations,
    tokens: memory.tokens,
    ...(currentTask && {currentTask}),
    ...(suggestedResponse && {suggestedResponse}),
    ...(workingSet && {workingSet}),
    ...(memory.reflecting !== undefined && {reflecting: memory.reflecting}),
  };
}

const WORKING_SET_TRIM_NOTE = '\n… [trimmed to fit working-set budget]';

/**
 * Fits a working set within `maxTokens` by trimming trailing lines rather than dropping it silently.
 * Returns undefined only when `maxTokens` cannot even hold the trim note.
 */
function trimWorkingSet(text: string, maxTokens: number): string | undefined {
  if (maxTokens <= 0) return undefined;
  if (estimate(text.length) <= maxTokens) return text;

  const maxChars =
    Math.floor(maxTokens * CHARS_PER_TOKEN) - WORKING_SET_TRIM_NOTE.length;

  if (maxChars <= 0) return undefined;

  const head = safeSlice(text, 0, maxChars);
  const lastNewline = head.lastIndexOf('\n');
  const trimmed =
    lastNewline >= Math.floor(maxChars / 2)
      ? head.slice(0, lastNewline).trimEnd()
      : head.trimEnd();

  return trimmed ? `${trimmed}${WORKING_SET_TRIM_NOTE}` : undefined;
}
