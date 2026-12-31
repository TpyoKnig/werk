import type {ModelMessage} from 'ai';

import {
  type AttachmentReader,
  attachmentIds,
  DEFAULT_IMAGE_BYTES,
  DEFAULT_MAX_IMAGES,
  fitImages,
  type ImageLimits,
  type ImageSize,
} from '../../intelligence/attachments.ts';
import {modelView} from '../../intelligence/memory/index.ts';
import type {ModelHarness} from '../../intelligence/models/harness/harness.ts';
import {contextOverflow, refusalLimits} from './errors.ts';
import {namedFile, refusedKind} from './refusal.ts';
import type {SessionOptions} from './session-options.ts';

/** Times one step is made again after the provider refused its images, each time with fewer; the last with none. */
export const MAX_IMAGE_RETRIES = 4;

/** Times of those a request too large in all is met with less, before it's down to the conversation itself. */
const MAX_OVERFLOW_RETRIES = 2;

interface ImagesHost {
  opts: SessionOptions;
  harness: () => ModelHarness;
  messages: readonly ModelMessage[];
}

/**
 * The images and PDFs one session's requests carry: how many fit, and which the provider won't take, learned from what
 * it says when it refuses a request.
 */
export class RequestImages {
  /** What the last request carried, so a refusal can be met with less. */
  lastSent = {images: 0, bytes: 0};
  /** How many of `lastSent.images` were PDFs. */
  private pdfsSent = 0;
  /** The sizes of the images of the last request, in pixels. */
  private sizesSent: readonly ImageSize[] = [];
  /** Limits the provider named, by model; shared by a host's threads through `opts.learnedLimits`. */
  private readonly learned: Map<string, Partial<ImageLimits>>;
  /** Half of what was sent, for the rest of the turn, after a refusal for size that named no limit. */
  private turnLimits: Partial<ImageLimits> = {};
  /** Files the provider refused by name, by id: left out from then on. */
  private readonly refused = new Set<string>();
  /** What the provider refused without saying which one: this turn goes on without any images, or any PDFs. */
  private refusedKinds: {images?: boolean; pdfs?: boolean} = {};

  constructor(private readonly host: ImagesHost) {
    this.learned = host.opts.learnedLimits ?? new Map();
  }

  startTurn(): void {
    this.turnLimits = {};
    this.refusedKinds = {};
  }

  /**
   * What one request carries at most: the user's setting and the default bytes, as the model's harness allows, lowered
   * to what the provider said when it refused one.
   */
  get limits(): ImageLimits {
    const own = this.host.harness().imageLimits({
      images: this.host.opts.maxImages ?? DEFAULT_MAX_IMAGES,
      bytes: DEFAULT_IMAGE_BYTES,
    });

    const {images, bytes, edge} = this.known;

    return {
      images: Math.min(
        own.images,
        images ?? Infinity,
        this.turnLimits.images ?? Infinity,
      ),
      bytes: Math.min(
        own.bytes,
        bytes ?? Infinity,
        this.turnLimits.bytes ?? Infinity,
      ),
      ...(edge !== undefined && {edge}),
    };
  }

  /** The messages with their images and PDFs in them, those that can't be sent swapped for notes. */
  async fit(
    view: readonly ModelMessage[],
    read: AttachmentReader,
  ): Promise<ModelMessage[]> {
    const fitted = await fitImages(
      view,
      read,
      this.limits,
      this.host.opts.modelInputs,
      {ids: this.refused, ...this.refusedKinds},
    );

    this.lastSent = fitted.sent;
    this.pdfsSent = fitted.pdfs;
    this.sizesSent = fitted.sizes;

    return fitted.messages;
  }

  /**
   * After the provider refused a request with images or PDFs: works out from what it said which to leave out, and returns
   * whether the request made again would differ. A limit on an image's size is kept for the model; a file it points to
   * is left out on its own; too much in all is met with less. Only when it blames an image or a PDF without saying
   * which does the turn go on without any of that kind, and without either once the tries run out.
   */
  async leaveOutRefused(err: unknown, retries: number): Promise<boolean> {
    const kind = refusedKind(err);
    const lastTry = retries >= MAX_IMAGE_RETRIES - 1;

    if (!lastTry) {
      if (kind === 'image' && this.learnEdge(err)) return true;
      if (await this.leaveOutNamed(err)) return true;
    }

    if (contextOverflow(err)) {
      if (retries >= MAX_OVERFLOW_RETRIES) return false;
      this.lower(err);

      return true;
    }

    if (!kind) return false;
    const pdfs = this.pdfsSent;
    const images = this.lastSent.images - pdfs;
    // A gateway may turn a PDF into images, or call an image a file: with none of the kind it blames, it's the other.
    const blamed = kind === 'pdf' ? pdfs > 0 : images === 0;
    if (lastTry || !blamed) this.refusedKinds.images = true;
    if (lastTry || blamed) this.refusedKinds.pdfs = true;

    return images + pdfs > 0;
  }

  private get known(): Partial<ImageLimits> {
    return this.learned.get(this.host.opts.modelId ?? '') ?? {};
  }

  private learn(limits: Partial<ImageLimits>): void {
    this.learned.set(this.host.opts.modelId ?? '', {...this.known, ...limits});
  }

  /**
   * Keeps the longest side the provider named. Only one that an image just sent is over, and not that image's own size:
   * any other number was read wrong, and would keep images from every thread on the model.
   */
  private learnEdge(err: unknown): boolean {
    const {edge} = refusalLimits(err, this.sizesSent);
    if (
      edge === undefined ||
      !this.sizesSent.some(({width, height}) => Math.max(width, height) > edge)
    )
      return false;
    this.learn({edge});

    return true;
  }

  /** Leaves out the stored file the refusal points to, found by its bytes, wherever the conversation has it. */
  private async leaveOutNamed(err: unknown): Promise<boolean> {
    const read = this.host.opts.readAttachment;
    const named = namedFile(err);
    if (!read || !named) return false;
    let found = false;

    for (const id of attachmentIds(modelView(this.host.messages))) {
      if (this.refused.has(id)) continue;
      const bytes = await read(id).catch(() => undefined);
      if (!bytes || !named.equals(bytes)) continue;
      this.refused.add(id);
      found = true;
    }

    return found;
  }

  /**
   * After a refusal for the request's size: the limits it named are kept for the model, and when it named none below
   * what was sent, this turn sends half as many images and bytes.
   */
  private lower(err: unknown): void {
    const said = refusalLimits(err);
    const sent = this.lastSent;
    const {known} = this;

    if (said.images !== undefined || said.bytes !== undefined)
      this.learn({
        images: Math.min(known.images ?? Infinity, said.images ?? Infinity),
        bytes: Math.min(known.bytes ?? Infinity, said.bytes ?? Infinity),
      });

    const lower =
      (said.images ?? Infinity) < sent.images ||
      (said.bytes ?? Infinity) < sent.bytes;

    if (!lower)
      this.turnLimits = {
        images: Math.floor(sent.images / 2),
        bytes: Math.floor(sent.bytes / 2),
      };
  }
}
