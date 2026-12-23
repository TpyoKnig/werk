import type {JSONObject} from '@ai-sdk/provider';

import {BIFROST_PROVIDER_ID} from '../bifrost.ts';
import type {ModelConfig} from '../model-config.ts';
import type {ModelHarnessLayer} from './harness.ts';
import {markWorkspace} from './prompt-cache.ts';
import {splitSteeredTurns} from './steer-turns.ts';
import {wrapToolTextAsJson} from './tool-json.ts';
import {moveToolMedia} from './tool-media.ts';

/** Anthropic refuses a request with more images than this, or over 32 MB (images in base64, about 24 MB of them). */
const ANTHROPIC_MAX_IMAGES = 100;
const ANTHROPIC_MAX_IMAGE_BYTES = 22 * 1024 * 1024;

/** OpenRouter refuses requests whose inline image payload exceeds 30 MB (base64 adds ~33%, so cap raw bytes under 20 MB). */
const OPENROUTER_MAX_IMAGES = 20;
const OPENROUTER_MAX_IMAGE_BYTES = 20 * 1024 * 1024;

/**
 * Gemini tends to inspect files in tiny 30–80 line slices across many sequential turns. Appended to the static system
 * prompt (so it stays cached) to encourage reading whole files or larger chunks in one step.
 */
const GEMINI_READ_GUIDANCE =
  '\n\nWhen reading files with `read_file`, read the whole file or larger chunks (at least 300–500 lines) rather than stepping through a file in small 30–100 line slices. When you need to inspect or edit multiple independent files, emit all of those tool calls together in a single reply rather than one per turn.';

/**
 * In script mode `read_file` is absent; guide Gemini to batch independent ops into one `run_script` with
 * `Promise.all`, inspect unfamiliar MCP/CLI return shapes before indexing, and keep individual `run_script` payloads
 * small enough not to trip upstream stream idle timeouts while tool arguments buffer.
 */
const GEMINI_SCRIPT_GUIDANCE =
  '\n\nIn script mode, batch independent file reads, searches, small targeted edits, shell checks, and MCP calls into a single `run_script` using `Promise.all` rather than calling `run_script` once per file or step (guard speculative or unverified paths with `.catch(() => null)` so one missing file does not abort the batch, and use `fs.batchEdit` for multi-file edits so one mismatch returns per-file errors without aborting the rest). Keep scripts concise, inspect unfamiliar MCP/CLI return shapes before chaining `.map`/`.slice`, and split large file writes (e.g. big new components, HTML pages, or prototypes) across separate `run_script` calls (one large file per call) rather than packing hundreds of lines of generated code into a single tool call.';

/** Applies to every model. */
export const base: ModelHarnessLayer = {
  name: 'base',
  match: {},
  // OpenAI routes on a prompt cache key; other providers ignore the option.
  request: (options, {cacheKey}) => ({
    ...options,
    openai: {promptCacheKey: cacheKey, ...options.openai},
  }),
};

export const anthropic: ModelHarnessLayer = {
  name: 'anthropic',
  match: {adapter: 'anthropic'},
  // Anthropic only caches when asked. A request-level cache point makes it cache the whole prompt
  // (tools, system, messages) and move the point forward on every call. Not for one-shot requests: writing to the
  // cache costs more than plain input, and nothing would read it back.
  providerOptions: (config, prev, {oneShot, direct}) => ({
    ...prev,
    anthropic: {
      ...prev.anthropic,
      ...(oneShot ? {} : {cacheControl: {type: 'ephemeral'}}),
      ...(direct ? droppingStale(thinking(config)) : thinking(config)),
      ...(config.fast && config.fastMode?.body?.speed === 'fast'
        ? {speed: 'fast'}
        : {}),
    },
  }),
  imageLimits: ({images, bytes}) => ({
    images: Math.min(images, ANTHROPIC_MAX_IMAGES),
    bytes: Math.min(bytes, ANTHROPIC_MAX_IMAGE_BYTES),
  }),
  // Keep steered user messages in their own `user` turn instead of letting @ai-sdk/anthropic merge them into the
  // preceding `tool_result` block, which causes Claude to skip replying and emit more silent tool calls.
  messages: (messages, {oneShot}) => {
    const split = splitSteeredTurns(messages);

    return oneShot
      ? split
      : markWorkspace(split, {anthropic: {cacheControl: {type: 'ephemeral'}}});
  },
  // The tools and system prompt rarely change, so they get a cache point of their own that lasts an hour: after a
  // break longer than the conversation's 5 minutes, only the conversation is cached again. Hour-long points must come
  // before 5-minute ones, which the request-level point at the end always does.
  systemMessage: message => ({
    ...message,
    providerOptions: {
      ...message.providerOptions,
      anthropic: {
        ...message.providerOptions?.anthropic,
        cacheControl: {type: 'ephemeral', ttl: '1h'},
      },
    },
  }),
};

export const openai: ModelHarnessLayer = {
  name: 'openai',
  match: {adapter: 'openai'},
  // Loop owns and resends the full conversation history on every step. Leaving `store` at the SDK default (`true`)
  // makes @ai-sdk/openai emit `{type: 'item_reference', id}` for prior assistant items, which 404s whenever the
  // upstream doesn't persist them (e.g. Bifrost/proxies minting `msg_tmp_*` IDs, OpenAI ZDR orgs, or model switches).
  // When `store: false` is set, @ai-sdk/openai sends items inline and asks OpenAI for `reasoning.encrypted_content`
  // on reasoning models; passing `forceReasoning: true` when the catalog says the model reasons ensures prefixed
  // gateway IDs like `openai/gpt-5.5` get the same treatment.
  providerOptions: ({reasoning, effort, fast, fastMode}, prev) => ({
    ...prev,
    openai: {
      ...prev.openai,
      store: false,
      ...(reasoning?.via === 'effort' && effort
        ? {reasoningEffort: effort, forceReasoning: true}
        : {}),
      ...(fast && typeof fastMode?.body?.service_tier === 'string'
        ? {serviceTier: fastMode.body.service_tier}
        : {}),
    },
  }),
};

// The native OpenAI API accepts explicit cache points from GPT-5.6.
// https://developers.openai.com/api/docs/guides/prompt-caching/
function takesCachePoints(id: string): boolean {
  const version = /^(?:openai\/)?gpt-(\d+)(?:\.(\d+))?(?:[-:]|$)/.exec(id);
  if (!version) return false;
  const major = Number(version[1]);

  return major > 5 || (major === 5 && Number(version[2]) >= 6);
}

const workspaceOnOpenAI: Pick<ModelHarnessLayer, 'messages' | 'request'> = {
  messages: (messages, {oneShot}) =>
    oneShot
      ? messages
      : markWorkspace(messages, {
          openai: {promptCacheBreakpoint: {mode: 'explicit'}},
        }),
  // These models keep a cache per key, so a project's threads share one to read each other's prefix.
  request: (options, {cacheKey, workspaceKey}) =>
    workspaceKey && options.openai?.promptCacheKey === cacheKey
      ? {...options, openai: {...options.openai, promptCacheKey: workspaceKey}}
      : options,
};

export const openaiWorkspace: ModelHarnessLayer = {
  name: 'openai-workspace',
  match: {adapter: 'openai', providerId: 'openai', model: takesCachePoints},
  ...workspaceOnOpenAI,
};

// Bifrost's OpenAI endpoint passes the key and the cache points on as they are.
export const bifrostOpenaiWorkspace: ModelHarnessLayer = {
  name: 'bifrost-openai-workspace',
  match: {
    adapter: 'openai',
    providerId: BIFROST_PROVIDER_ID,
    model: takesCachePoints,
  },
  ...workspaceOnOpenAI,
};

export const google: ModelHarnessLayer = {
  name: 'google',
  match: {adapter: 'google'},
  providerOptions: (config, prev) => {
    const tc = googleThinking(config);
    const serviceTier =
      config.fast && typeof config.fastMode?.body?.serviceTier === 'string'
        ? config.fastMode.body.serviceTier
        : undefined;

    if (!tc && !serviceTier) return prev;

    return {
      ...prev,
      google: {
        ...prev.google,
        ...(tc ? {thinkingConfig: tc} : {}),
        ...(serviceTier ? {serviceTier} : {}),
      },
    };
  },
};

export const googleVertex: ModelHarnessLayer = {
  name: 'google-vertex',
  match: {adapter: 'google-vertex'},
  providerOptions: (config, prev) => {
    const tc = googleThinking(config);

    return tc ? {...prev, google: {...prev.google, thinkingConfig: tc}} : prev;
  },
};

export const openaiCompatible: ModelHarnessLayer = {
  name: 'openai-compatible',
  match: {adapter: 'openai-compatible'},
  // Chat completions' tool results take only text: an image left there would be sent as its base64, a token for every
  // few bytes. Images in a user message are standard, so they go in one right after the results.
  messages: messages => moveToolMedia(messages),
  // Most compatible servers ignore unknown options, and those that support effort use this field.
  providerOptions: ({reasoning, effort, fast, fastMode}, prev) => {
    const extra: JSONObject = {
      ...(reasoning?.via === 'effort' && effort
        ? {reasoningEffort: effort}
        : {}),
      ...(fast && fastMode?.body ? (fastMode.body as JSONObject) : {}),
    };

    return Object.keys(extra).length > 0
      ? {
          ...prev,
          openaiCompatible: {...prev.openaiCompatible, ...extra},
        }
      : prev;
  },
};

export const openrouter: ModelHarnessLayer = {
  name: 'openrouter',
  match: {
    adapter: 'openai-compatible',
    providerId: 'openrouter',
  },
  providerOptions: (config, prev) => {
    const reasoning = openrouterReasoning(config);
    const extra: JSONObject = {
      ...(reasoning ? {reasoning} : {}),
      ...(config.fast && config.fastMode?.body
        ? (config.fastMode.body as JSONObject)
        : {}),
    };

    return Object.keys(extra).length > 0
      ? {
          ...prev,
          openrouter: {...prev.openrouter, ...extra},
        }
      : prev;
  },
  // OpenRouter's `user` field is a sticky-routing hint that keeps consecutive steps on the same upstream provider
  // instance so its prompt cache stays warm across the turn.
  request: (options, {cacheKey}) => ({
    ...options,
    openrouter: {user: cacheKey, ...options.openrouter},
  }),
  imageLimits: ({images, bytes}) => ({
    images: Math.min(images, OPENROUTER_MAX_IMAGES),
    bytes: Math.min(bytes, OPENROUTER_MAX_IMAGE_BYTES),
  }),
};

// OpenRouter keeps a session's requests on one upstream provider and under one cache there, and passes cache points
// on. https://openrouter.ai/docs/guides/best-practices/prompt-caching
// Only for the upstreams measured to read more of the cache that way: xAI's read less, and the others no more.
const OPENROUTER_SHARING = /^(?:anthropic\/claude-|google\/gemini-|deepseek\/)/;

export const openrouterWorkspace: ModelHarnessLayer = {
  name: 'openrouter-workspace',
  match: {
    adapter: 'openai-compatible',
    providerId: 'openrouter',
    // OpenAI's earlier models route on the key, so a project's threads would crowd one.
    model: id =>
      OPENROUTER_SHARING.test(id) ||
      (id.startsWith('openai/') && takesCachePoints(id)),
  },
  messages: (messages, {workspaceKey, oneShot}) =>
    workspaceKey && !oneShot
      ? markWorkspace(messages, {
          openrouter: {cache_control: {type: 'ephemeral'}},
        })
      : messages,
  request: (options, {cacheKey, workspaceKey}) => {
    const {user, ...rest} = options.openrouter ?? {};
    if (!workspaceKey || user !== cacheKey) return options;

    return {...options, openrouter: {...rest, session_id: workspaceKey}};
  },
};

export const gemini: ModelHarnessLayer = {
  name: 'gemini',
  match: {model: /gemini/i},
  system: prompt =>
    prompt.includes('# Script mode')
      ? `${prompt}${GEMINI_SCRIPT_GUIDANCE}`
      : `${prompt}${GEMINI_READ_GUIDANCE}`,
};

export const openrouterGemini: ModelHarnessLayer = {
  name: 'openrouter-gemini',
  match: {
    adapter: 'openai-compatible',
    providerId: 'openrouter',
    model: /gemini/i,
  },
  // OpenRouter's Gemini translator extracts `{key: value}` snippets from plain-text tool results and drops the rest.
  messages: messages => wrapToolTextAsJson(messages),
};

function thinking({reasoning, effort, maxOutput}: ModelConfig): JSONObject {
  if (!reasoning || !effort) return {};

  if (reasoning.via === 'effort') {
    // Models that offer xhigh/max are the ones with adaptive thinking; older effort models don't accept it.
    const adaptive =
      reasoning.levels.includes('xhigh') || reasoning.levels.includes('max');

    return {effort, ...(adaptive ? {thinking: {type: 'adaptive'}} : {})};
  }

  if (reasoning.via === 'budget') {
    const budget = reasoning.budgets?.[reasoning.levels.indexOf(effort)];
    // Anthropic rejects a budget that isn't below the output cap.
    if (budget && (maxOutput === 0 || budget < maxOutput))
      return {thinking: {type: 'enabled', budgetTokens: budget}};

    return {};
  }

  return {thinking: {type: effort === 'on' ? 'adaptive' : 'disabled'}};
}

/**
 * Has Anthropic leave out thinking signed against a prompt that has since changed (an app update, other tools, an edited
 * message) instead of refusing the request; newer thinking stays. Only its own API is known to take the option, and the
 * SDK only sends it with adaptive thinking; elsewhere a refused call is made again without thinking (see
 * `staleThinking`).
 */
function droppingStale(options: JSONObject): JSONObject {
  const thinking = options.thinking as JSONObject | undefined;
  if (thinking?.type !== 'adaptive') return options;

  return {
    ...options,
    thinking: {
      ...thinking,
      blockBinding: {prefixMismatchBehavior: 'drop_block'},
    },
    anthropicBeta: ['thinking-binding-controls-2026-08-01'],
  };
}

function googleThinking({
  reasoning,
  effort,
}: ModelConfig): JSONObject | undefined {
  if (!reasoning || !effort) return undefined;

  if (reasoning.via === 'effort') {
    if (effort === 'none' || effort === 'off') {
      return {thinkingBudget: 0};
    }

    return {thinkingLevel: effort, includeThoughts: true};
  }

  if (reasoning.via === 'budget') {
    const budget = reasoning.budgets?.[reasoning.levels.indexOf(effort)];

    if (budget !== undefined) {
      return {thinkingBudget: budget, includeThoughts: budget > 0};
    }

    return undefined;
  }

  return effort === 'on' ? {includeThoughts: true} : {thinkingBudget: 0};
}

function openrouterReasoning({
  reasoning,
  effort,
}: ModelConfig): JSONObject | undefined {
  if (!reasoning || !effort) return undefined;

  if (reasoning.via === 'effort') {
    if (effort === 'off') return {effort: 'none'};
    if (effort === 'max') return {effort: 'xhigh'};

    return {effort};
  }

  if (reasoning.via === 'budget') {
    const budget = reasoning.budgets?.[reasoning.levels.indexOf(effort)];

    if (budget !== undefined) {
      return budget > 0 ? {max_tokens: budget} : {enabled: false};
    }

    return undefined;
  }

  return {enabled: effort === 'on'};
}
