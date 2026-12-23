import {generateText, Output, type LanguageModel} from 'ai';
import {z} from 'zod';

import {withTimeout} from '../../shared/signal.ts';
import type {ProviderOptions} from './model-config.ts';
import {ASK_SYSTEM, FINDINGS_SYSTEM, GUIDE_SYSTEM} from './review-prompts.ts';
import {withUsage} from './usage/meter.ts';

/** Review's calls, recorded in the usage ledger as its own. */
const review: typeof generateText = opts =>
  withUsage({feature: 'review-guide'}, () => generateText(opts));

const GuideOutput = z.object({
  steps: z.array(
    z.object({
      title: z.string(),
      why: z.string(),
      supporting: z.boolean(),
      files: z.array(z.object({path: z.string(), note: z.string()})),
    }),
  ),
});

export type ReviewGuideSteps = z.infer<typeof GuideOutput>['steps'];

/** The changed files grouped into steps in reading order, core change first. */
export async function generateReviewGuideSteps(opts: {
  model: LanguageModel;
  providerOptions?: ProviderOptions;
  conversation: string;
  diff: string;
  paths: string[];
}): Promise<{steps: ReviewGuideSteps}> {
  const {output} = await review({
    model: opts.model,
    providerOptions: opts.providerOptions,
    system: GUIDE_SYSTEM,
    prompt: `<conversation>\n${opts.conversation}\n</conversation>\n\n<diff>\n${opts.diff}\n</diff>\n\nChanged files:\n${opts.paths.join('\n')}`,
    output: Output.object({
      name: 'review_guide',
      schema: GuideOutput,
    }),
    abortSignal: AbortSignal.timeout(180_000),
  });

  return {steps: output.steps};
}

const FindingsOutput = z.object({
  summary: z.string(),
  findings: z.array(
    z.object({
      path: z.string(),
      startLine: z.number(),
      endLine: z.number(),
      severity: z.enum(['must', 'should', 'nit', 'good']),
      title: z.string(),
      comment: z.string(),
      suggestion: z.string(),
    }),
  ),
});

type ReviewFindingsOutput = z.infer<typeof FindingsOutput>;

/** A code review of the change: bugs and risks on the lines they're in, and a summary. */
export async function generateReviewFindings(opts: {
  model: LanguageModel;
  providerOptions?: ProviderOptions;
  conversation: string;
  /** Numbered hunks, as `numberedDiff` makes them. */
  diff: string;
  paths: string[];
}): Promise<ReviewFindingsOutput> {
  const {output} = await review({
    model: opts.model,
    providerOptions: opts.providerOptions,
    system: FINDINGS_SYSTEM,
    prompt: `<conversation>\n${opts.conversation}\n</conversation>\n\n<diff>\n${opts.diff}\n</diff>\n\nChanged files:\n${opts.paths.join('\n')}`,
    output: Output.object({name: 'code_review', schema: FindingsOutput}),
    abortSignal: AbortSignal.timeout(300_000),
  });

  return output;
}

/** A short answer to a reviewer's question about a change. */
export async function answerReviewQuestion(opts: {
  model: LanguageModel;
  providerOptions?: ProviderOptions;
  conversation: string;
  diff: string;
  about: string;
  question: string;
  /** Earlier questions and answers in the same thread, oldest first, for a follow-up. */
  earlier?: {question: string; answer: string}[];
  abortSignal?: AbortSignal;
}): Promise<string> {
  const earlier = opts.earlier?.length
    ? `<earlier>\n${opts.earlier.map(e => `Question: ${e.question}\nAnswer: ${e.answer}`).join('\n\n')}\n</earlier>\n\nThis is a follow-up: answer it in light of the earlier exchange, without repeating it.\n\n`
    : '';

  const {text} = await review({
    model: opts.model,
    providerOptions: opts.providerOptions,
    system: ASK_SYSTEM,
    prompt: `<conversation>\n${opts.conversation}\n</conversation>\n\n<diff>\n${opts.diff}\n</diff>\n\n<about>\n${opts.about}\n</about>\n\n${earlier}Question: ${opts.question}`,
    abortSignal: withTimeout(opts.abortSignal, 120_000),
  });

  return text.trim();
}
