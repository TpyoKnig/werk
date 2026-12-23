import type {ModelMessage} from 'ai';

import {
  countAttachmentRefs,
  IMAGE_CHARS,
  imagesToDrop,
} from '../../intelligence/attachments.ts';
import {textLength} from '../../intelligence/context/context-breakdown.ts';
import {modelView} from '../../intelligence/memory/index.ts';
import {estimateTokens} from '../../shared/units.ts';

/** What the budget measures against: the session's conversation, prompt and window, read when asked. */
export interface BudgetSource {
  readonly messages: readonly ModelMessage[];
  systemPrompt(): string | undefined;
  contextWindow(): number | undefined;
  /** The most images one request sends; the rest aren't counted. All of them when absent. */
  maxImages?(): number;
  /** Whether the model accepts images; true when absent. When false, images aren't charged as image tokens. */
  acceptsImages?(): boolean;
}

/**
 * How much of the context window a session's next request takes: the last call's measured size plus an estimate of what
 * was added since, or the whole request estimated when nothing's measured yet.
 */
export class ContextBudget {
  /** The last model call's context size, in tokens. */
  private _contextTokens = 0;
  /** How many messages `_contextTokens` covers; what came after is estimated. */
  private measuredAt = 0;
  /** How many images the last measured call actually sent (after count, byte-cap and model-input filtering). */
  private measuredImages = 0;
  /** Characters of the tool definitions the model is sent. */
  toolChars = 0;

  constructor(private readonly source: BudgetSource) {}

  /** The last model call's context size, in tokens; 0 when unmeasured. */
  get contextTokens(): number {
    return this._contextTokens;
  }

  /** Number of history messages covered by `contextTokens`. */
  get measuredMessages(): number {
    return this.measuredAt;
  }

  /**
   * By how many tokens the next request would go over the context window, estimated: the last call's measured size
   * plus what was added since, or when nothing's measured (a new session, or after a resume) the whole request.
   * Zero or less when it fits or there's no window.
   */
  overLimit(): number {
    const window = this.source.contextWindow();
    if (!window) return 0;

    return this.nextRequestTokens() - window;
  }

  /**
   * The next request's size in tokens, estimated as `overLimit` describes. `extra` includes messages about to join the
   * conversation (e.g. a step's pending tool results) before they are pushed to `source.messages`.
   */
  nextRequestTokens(extra: readonly ModelMessage[] = []): number {
    const {messages} = this.source;
    const all = extra.length ? [...messages, ...extra] : messages;
    const view = modelView(all);

    if (this._contextTokens > 0) {
      // A resume resets the measurement. Since then, each new message has one entry in the view.
      const addedCount = all.length - this.measuredAt;
      const added = view.slice(Math.max(0, view.length - addedCount));

      const addedRefs = countAttachmentRefs(added);
      const addedTextChars = textLength(added) - addedRefs * IMAGE_CHARS;
      const netImages = this.acceptsImages()
        ? Math.min(addedRefs, this.keptImages(view) - this.measuredImages)
        : 0;

      return Math.max(
        0,
        this._contextTokens +
          estimateTokens(addedTextChars + netImages * IMAGE_CHARS),
      );
    }

    return estimateTokens(
      (this.source.systemPrompt()?.length ?? 0) +
        this.toolChars +
        textLength(view) -
        this.leftOutImages(view) * IMAGE_CHARS,
    );
  }

  private acceptsImages(): boolean {
    return this.source.acceptsImages?.() ?? true;
  }

  /** Images the request leaves out (unsupported by the model or dropped to stay within the limit), which `textLength` counted. */
  private leftOutImages(view: readonly ModelMessage[]): number {
    const refs = countAttachmentRefs(view);
    if (!this.acceptsImages()) return refs;
    const max = this.source.maxImages?.();

    return max === undefined ? 0 : imagesToDrop(refs, max);
  }

  /** Images the request keeps, under the model's input capability and count limit. */
  private keptImages(view: readonly ModelMessage[]): number {
    return countAttachmentRefs(view) - this.leftOutImages(view);
  }

  /** The next request's share of the context window; 0 without a window. */
  windowShare(): number {
    const window = this.source.contextWindow();

    return window ? this.nextRequestTokens() / window : 0;
  }

  /** The conversation before `upTo` as it's sent now, in tokens, roughly. */
  sentTokens(upTo: number): number {
    const view = modelView(this.source.messages.slice(0, upTo));

    return estimateTokens(
      (this.source.systemPrompt()?.length ?? 0) +
        this.toolChars +
        textLength(view) -
        this.leftOutImages(view) * IMAGE_CHARS,
    );
  }

  /** Records a measured context size covering the first `at` messages and how many images were actually sent. */
  measure(tokens: number, at: number, sentImages?: number): void {
    if (tokens <= 0) {
      this.unmeasure();

      return;
    }

    this._contextTokens = tokens;
    this.measuredAt = at;
    this.measuredImages =
      sentImages ??
      this.keptImages(modelView(this.source.messages.slice(0, at)));
  }

  /** The request is smaller now; until the next call measures it, it's estimated whole. */
  unmeasure(): void {
    this._contextTokens = 0;
    this.measuredAt = 0;
    this.measuredImages = 0;
  }

  contextFullMessage(over: number): string {
    const window = this.source.contextWindow() ?? 0;

    return `The conversation no longer fits this thread's context window: the next request needs about ${window + over} tokens, and the window is ${window}.`;
  }
}
