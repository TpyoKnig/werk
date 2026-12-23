import {z} from 'zod';

/** The tool the agent asks the user questions with. */
export const ASK_USER = 'ask_user';

export const MAX_QUESTIONS = 6;
export const MAX_OPTIONS = 8;
export const MAX_ANSWER_CHARS = 10_000;
export const MAX_DETAILS_CHARS = 4000;

const Label = z.string().trim().min(1).max(200);

export const QuestionOption = z.object({
  label: Label,
  description: z
    .string()
    .max(500)
    .optional()
    .describe('One line on what picking it means.'),
});
export type QuestionOption = z.infer<typeof QuestionOption>;

/**
 * One question for the user. Kept flat rather than a union per type, so its JSON schema stays simple for every
 * provider; the refinement checks that a type's fields fit.
 */
export const Question = z
  .object({
    type: z
      .enum(['choice', 'confirm', 'text'])
      .describe(
        'choice: pick from options (the user can also type their own); confirm: yes or no; text: a typed answer.',
      ),
    prompt: z
      .string()
      .trim()
      .min(1)
      .max(1000)
      .describe(
        'The question itself, in one short sentence. Steps, links, values to copy and other context go in details.',
      ),
    details: z
      .string()
      .trim()
      .max(MAX_DETAILS_CHARS)
      .optional()
      .describe(
        'Markdown shown under the question: what the user needs to answer it or do first, e.g. numbered steps, links, and URLs, paths or credentials in `code`.',
      ),
    options: z
      .array(QuestionOption)
      .min(2)
      .max(MAX_OPTIONS)
      .optional()
      .describe('choice: what the user picks from.'),
    multiple: z
      .boolean()
      .optional()
      .describe('choice: the user may pick several.'),
    /** Project orchestrator: numbered thread titles with “place: prompt” descriptions, where place says where it starts. */
    threadPlan: z.literal(true).optional(),
    recommended: Label.optional().describe(
      "choice: the label of the option you'd pick.",
    ),
    // Tool schemas use draft-07, whose tuple-style `items` array Gemini rejects.
    labels: z
      .array(Label)
      .length(2)
      .optional()
      .describe(
        'confirm: the two buttons, yes first, e.g. ["Keep it", "Replace it"].',
      ),
    placeholder: z
      .string()
      .max(200)
      .optional()
      .describe('text: a hint shown in the empty field.'),
    default: z
      .string()
      .max(MAX_ANSWER_CHARS)
      .optional()
      .describe('text: an answer to start from, which the user can edit.'),
    multiline: z
      .boolean()
      .optional()
      .describe('text: a larger box, for answers longer than a line.'),
  })
  .superRefine((q, ctx) => {
    if (q.type === 'choice') {
      if (!q.options)
        ctx.addIssue({
          code: 'custom',
          message: 'A choice question needs options.',
        });
      const labels = q.options?.map(o => o.label) ?? [];
      if (new Set(labels).size !== labels.length)
        ctx.addIssue({code: 'custom', message: 'Option labels must differ.'});

      if (q.recommended && !labels.includes(q.recommended)) {
        ctx.addIssue({
          code: 'custom',
          message: 'recommended must be one of the option labels.',
        });
      }
    } else if (q.options) {
      ctx.addIssue({
        code: 'custom',
        message: 'Only choice questions take options.',
      });
    }
  });
export type Question = z.infer<typeof Question>;

/**
 * The user's answer to one question: `choices` and `text` (their own option) for choice, `yes` for confirm,
 * `text` for text.
 */
export const QuestionAnswer = z.object({
  choices: z.array(Label).max(MAX_OPTIONS).optional(),
  text: z.string().max(MAX_ANSWER_CHARS).optional(),
  yes: z.boolean().optional(),
});
export type QuestionAnswer = z.infer<typeof QuestionAnswer>;

/** The questions in one line, for clients that show them as text. */
export function describeQuestions(questions: readonly Question[]): string {
  const first = questions[0]?.prompt ?? '';

  return questions.length > 1
    ? `${first} (+${questions.length - 1} more)`
    : first;
}

/** An answer as text, or null when the question went unanswered. */
export function describeAnswer(
  q: Question,
  a: QuestionAnswer | null | undefined,
): string | null {
  if (!a) return null;

  if (q.type === 'confirm') {
    if (a.yes === undefined) return null;

    return q.labels?.[a.yes ? 0 : 1] ?? (a.yes ? 'Yes' : 'No');
  }

  if (q.type === 'text') return a.text?.trim() ? a.text : null;
  const parts = [
    ...(a.choices ?? []),
    ...(a.text?.trim() ? [a.text.trim()] : []),
  ];

  return parts.length ? parts.join(', ') : null;
}
