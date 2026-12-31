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

/** Minimum context limit the host accepts, in tokens. */
const MIN_CONTEXT_LIMIT = 1_000;

/**
 * Minimum suggested context limit in the picker: below this, the default system prompt, tool definitions,
 * and a first user message would immediately hit context-full on an empty thread.
 */
const MIN_SUGGESTED_CONTEXT_LIMIT = 10_000;

/**
 * Picks a clean `{1, 2, 5} × 10^k` step size (at least 1K) so the picker shows
 * roughly 3–5 options across any context window, from small local models (16K–32K)
 * up to multi-million token models (1M–10M+).
 */
function contextStep(contextWindow: number): number {
  let magnitude = MIN_CONTEXT_LIMIT;

  for (;;) {
    for (const mult of [1, 2, 5]) {
      const step = mult * magnitude;
      if (contextWindow / step <= 6) return step;
    }

    magnitude *= 10;
  }
}

/**
 * Formats one context-window option for a picker: uses `formatTokens`, falling back to the exact
 * token count when another option in `options` would otherwise render with the same short label
 * (e.g. a saved `1,048,576` limit next to a `1,050,000` full window).
 */
export function formatContextOption(
  n: number,
  options: readonly number[],
): string {
  const short = formatTokens(n);
  const collides = options.some(o => o !== n && formatTokens(o) === short);

  return collides ? n.toLocaleString('en-US') : short;
}

/**
 * Context-window sizes to offer for a model, smallest first: scale-adaptive round increments below the model's
 * window (skipping steps too small for a first request or too close to the full window, e.g. 1M when the window
 * is 1.05M), the full window, and `current` if it's something else (e.g. set by the agent or saved earlier).
 */
export function contextLimitOptions(
  contextWindow: number,
  current?: number,
): number[] {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return [];

  const step = contextStep(contextWindow);
  const fullLabel = formatTokens(contextWindow);
  const stepsByLabel = new Map<string, number>();

  for (let n = step; n < contextWindow; n += step) {
    if (n < MIN_SUGGESTED_CONTEXT_LIMIT) continue;
    if (contextWindow - n < step * 0.35) break;
    const label = formatTokens(n);
    if (label === fullLabel) break;
    stepsByLabel.set(label, n);
  }

  const sizes = new Set<number>([contextWindow, ...stepsByLabel.values()]);

  if (current && current >= MIN_CONTEXT_LIMIT && current < contextWindow) {
    // Replace a generated step that shares the same short label, but always keep both current and contextWindow.
    const label = formatTokens(current);
    const collidingStep = stepsByLabel.get(label);
    if (collidingStep !== undefined) sizes.delete(collidingStep);
    sizes.add(current);
  }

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
  'amazon-bedrock': 'Bedrock',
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
  lmstudio: 'LM Studio',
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
