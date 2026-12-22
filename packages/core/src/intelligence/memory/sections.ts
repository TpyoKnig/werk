import type {Observation} from './types.ts';

const HINTS = ['current-task', 'suggested-response', 'durable', 'working-set'];
const SECTIONS = ['observations', ...HINTS];

export const SECTION_TAGS = SECTIONS.join('|');

const LINE_END = '[ \\t]*(?=\\r?\\n|$)';

/** A line that opens a section: its tag alone, or the whole block. Prose that starts with a tag is neither. */
const opener = (tags: readonly string[]) =>
  `[ \\t]*(?:${tags.map(tag => `<${tag}>(?:${LINE_END}|[^\\n]*</${tag}>${LINE_END})`).join('|')})`;

/** Where the next section starts, on a line of its own. */
export const NEXT_SECTION = `\\n${opener(SECTIONS)}`;

const BLANK_LINE = '\\r?\\n[ \\t]*\\r?\\n';

/**
 * Another section's block among the observations: up to its closing tag, or the next section or blank line when that
 * comes first. Observations written later follow a blank line, and keeping some of a hint beats losing those.
 */
const LEAKED_SECTION = new RegExp(
  `(?:^|\\n)(?=${opener(HINTS)})[ \\t]*<([a-z-]+)>[\\s\\S]*?(?:</\\1>|(?=${BLANK_LINE}|${NEXT_SECTION}|$))`,
  'g',
);

/** The observations without the other sections a reply that left out a closing tag mixed into them. */
export function stripLeakedSections(text: string): string {
  return text.replace(LEAKED_SECTION, '').trim();
}

const cleaned = new WeakMap<Observation, Observation>();

/**
 * A saved observation without leaked sections: threads saved before replies were parsed strictly still carry them.
 * Cached, as the history is read at every step.
 */
export function withoutLeakedSections(observation: Observation): Observation {
  const cached = cleaned.get(observation);
  if (cached) return cached;
  const observations = stripLeakedSections(observation.observations);
  // How far a round of shortening got is an offset into the text as it was: the round starts over.
  const {reflecting: _, ...rest} = observation;
  const clean =
    observations === observation.observations.trim()
      ? observation
      : {...rest, observations};

  cleaned.set(observation, clean);

  return clean;
}
