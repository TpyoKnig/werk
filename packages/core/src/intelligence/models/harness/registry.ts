import type {ModelConfig} from '../model-config.ts';
import {
  composeModelHarness,
  type ModelHarness,
  type ModelHarnessLayer,
  matches,
} from './harness.ts';
import {
  amazonBedrock,
  amazonBedrockCache,
  anthropic,
  base,
  bifrostOpenaiWorkspace,
  deepseek,
  google,
  googleVertex,
  openai,
  openaiCompatible,
  openaiWorkspace,
  openrouter,
  openrouterGemini,
  openrouterWorkspace,
} from './layers.ts';

/**
 * Every layer, broadest first: the base, then adapters, then provider and model families, then single models.
 * A model gets every layer whose rule matches it, in this order, so narrower layers see and refine broader ones.
 * To support a new model's quirks, add a layer here instead of branching in the session.
 */
const MODEL_HARNESS_LAYERS: readonly ModelHarnessLayer[] = [
  base,
  anthropic,
  openai,
  openaiWorkspace,
  bifrostOpenaiWorkspace,
  google,
  googleVertex,
  amazonBedrock,
  amazonBedrockCache,
  openaiCompatible,
  deepseek,
  openrouter,
  openrouterWorkspace,
  openrouterGemini,
];

/** The harness for a model: every layer that matches it, folded together. */
export function modelHarnessFor(
  config: Pick<ModelConfig, 'adapter' | 'providerId' | 'modelId'>,
  layers: readonly ModelHarnessLayer[] = MODEL_HARNESS_LAYERS,
): ModelHarness {
  return composeModelHarness(layers.filter(l => matches(l.match, config)));
}

/** The harness when no model config is known, e.g. a session built straight from a LanguageModel. */
export const baseModelHarness: ModelHarness = composeModelHarness([base]);
