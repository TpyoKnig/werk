import {
  type Mention,
  MENTION_RE,
  mentionOf,
  mentionText,
} from '../mentions/mention';

/**
 * What the message box holds: plain text runs, link chips, which stand for their full URL, image chips, which stand for
 * an attached image by its attachment key, and mention chips, which stand for their `[@label](target)`.
 */
export type Segment =
  | string
  | {url: string}
  | {image: string}
  | {mention: Mention};

/** An attached image a chip in the box can point at; chips are numbered by its place in this list. */
export interface ImageRef {
  key: string;
  preview?: string;
}

/** How an image chip reads in text, e.g. `[Image 2]`, from its place among the attached images. */
export function imageLabel(images: readonly ImageRef[], key: string): string {
  const at = images.findIndex(i => i.key === key);

  return at < 0 ? '' : `[Image ${at + 1}]`;
}

/** The message as sent and stored: each link chip becomes its full URL again, each image chip its `[Image n]`. */
export function segmentsToText(
  segments: Segment[],
  images: readonly ImageRef[] = [],
): string {
  return segments
    .map(s => {
      if (typeof s === 'string') return s;
      if ('mention' in s) return mentionText(s.mention);

      return 'url' in s ? s.url : imageLabel(images, s.image);
    })
    .join('');
}

/** The mentions in sent text read back into chips, each run between them split further by `rest`. */
function withMentions(
  text: string,
  rest: (run: string) => Segment[],
): Segment[] {
  const out: Segment[] = [];
  let at = 0;

  for (const m of text.matchAll(MENTION_RE)) {
    if (m.index > at) out.push(...rest(text.slice(at, m.index)));
    out.push({mention: mentionOf(m)});
    at = m.index + m[0].length;
  }

  if (at < text.length) out.push(...rest(text.slice(at)));

  return out;
}

/** The `[Image n]` written for each image chip, read back into chips for the given image keys, in order; mentions too. */
export function imageTokensToSegments(
  text: string,
  keys: readonly string[],
): Segment[] {
  return withMentions(text, run => imageTokens(run, keys));
}

function imageTokens(text: string, keys: readonly string[]): Segment[] {
  const out: Segment[] = [];
  let at = 0;

  for (const m of text.matchAll(/\[Image (\d+)\]/g)) {
    const key = keys[Number(m[1]) - 1];
    if (!key) continue;
    if (m.index > at) out.push(text.slice(at, m.index));
    out.push({image: key});
    at = m.index + m[0].length;
  }

  if (at < text.length) out.push(text.slice(at));

  return out;
}

/** `segments` with `text` after anything already typed; the same list when it's there already. */
export function appendText(segments: Segment[], text: string): Segment[] {
  const typed = segmentsToText(segments);
  if (typed.includes(text)) return segments;

  return typed.trim() ? [...segments, '\n\n', text] : [text];
}
