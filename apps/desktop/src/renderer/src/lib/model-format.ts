import type {ModelSummary} from '@n8n-werk/protocol';
import type {ModelReasoning} from '@n8n-werk/protocol/host-api/types';

/** The level a model runs at: its own pick when the model offers it, else the model's setting. */
export function effectiveEffort(
  model: ModelSummary | undefined,
  effort: string | null,
): string | null {
  if (!model?.reasoning) return null;

  return effort && model.reasoning.levels.includes(effort)
    ? effort
    : model.effort;
}

/** 1_050_000 -> "1.05M", 200_000 -> "200K" */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(2)}M`;

  return `${Math.round(n / 1000)}K`;
}

/** Step between offered context-window sizes. */
const CONTEXT_STEP = 200_000;

/**
 * Context-window sizes to offer for a model, smallest first: increments of 200K below the model's window
 * (skipping a trailing step within half a step of the full window, e.g. 1M when the window is 1.05M), the full
 * window, and `current` if it's something else (e.g. set by the agent).
 */
export function contextLimitOptions(
  contextWindow: number,
  current?: number,
): number[] {
  const sizes = new Set([contextWindow]);

  for (let n = CONTEXT_STEP; n < contextWindow; n += CONTEXT_STEP) {
    if (n > CONTEXT_STEP && contextWindow - n < CONTEXT_STEP / 2) break;
    sizes.add(n);
  }

  if (current && current < contextWindow) sizes.add(current);

  return [...sizes].sort((a, b) => a - b);
}

export const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** "low -> max", or "On/off" for a toggle; null when the model has no reasoning control. */
export function reasoningSummary(r: ModelReasoning | null): string | null {
  if (!r) return null;
  if (r.via === 'toggle') return 'Reasoning on/off';

  return `Reasoning ${r.levels[0]}–${r.levels[r.levels.length - 1]}`;
}

/** How many of three signal bars a level lights: the lowest level lights one, the highest three. A toggle's "off" lights none. */
export function effortBars(r: ModelReasoning, effort: string): 0 | 1 | 2 | 3 {
  if (r.via === 'toggle') return effort === 'on' ? 3 : 0;
  const i = Math.max(0, r.levels.indexOf(effort));
  const last = Math.max(1, r.levels.length - 1);

  return (1 + Math.round((i / last) * 2)) as 1 | 2 | 3;
}

/**
 * Matches a model search query across one or more fields, ignoring punctuation separators
 * so queries like "gpt 6.3", "gpt-6.3", "gpt6.3", or "sonnet 4.6" all match.
 */
export function matchesModelSearch(
  query: string,
  ...fields: (string | null | undefined)[]
): boolean {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return true;

  const tokens = trimmed.split(/[\s\-_/:]+/).filter(Boolean);
  if (tokens.length === 0) return true;

  const haystack = fields.filter(Boolean).join(' ').toLowerCase();
  const normalized = haystack.replace(/[-_/:]+/g, ' ');
  const dotted = normalized.replace(/\./g, ' ');
  const compact = haystack.replace(/[\s\-_/:]+/g, '');

  return tokens.every(
    token =>
      normalized.includes(token) ||
      dotted.includes(token.replace(/\./g, ' ')) ||
      compact.includes(token),
  );
}

const ROUTE_NAMES: Record<string, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  openrouter: 'OpenRouter',
  vertex: 'Vertex',
  'google-vertex': 'Vertex',
  gemini: 'Gemini',
  google: 'Google',
  bedrock: 'Bedrock',
  azure: 'Azure',
  xai: 'xAI',
  deepseek: 'DeepSeek',
  mistral: 'Mistral',
  groq: 'Groq',
  cerebras: 'Cerebras',
  cohere: 'Cohere',
  perplexity: 'Perplexity',
  fireworks: 'Fireworks',
  together: 'Together',
  huggingface: 'Hugging Face',
  ollama: 'Ollama',
  vllm: 'vLLM',
};

/** The upstream provider of a Bifrost model, from its ID prefix (e.g. "vertex/…" -> "Vertex"); null for other models. */
export function bifrostRoute(
  model: Pick<ModelSummary, 'providerId' | 'modelId'>,
): string | null {
  if (model.providerId !== 'bifrost') return null;
  const slash = model.modelId.indexOf('/');
  if (slash <= 0) return null;
  const prefix = model.modelId.slice(0, slash).toLowerCase();

  return ROUTE_NAMES[prefix] ?? capitalize(prefix);
}
