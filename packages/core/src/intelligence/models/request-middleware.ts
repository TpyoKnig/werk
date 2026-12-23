import type {
  LanguageModelV4CallOptions,
  LanguageModelV4Message,
  LanguageModelV4Middleware,
  LanguageModelV4Prompt,
  SharedV4ProviderOptions,
} from '@ai-sdk/provider';

import type {ModelConfig} from './model-config.ts';

const CLAUDE_MODEL = /claude-/i;

/**
 * Claude 4.7+ and 5.x+ models reject custom sampling parameters (`temperature`, `top_p`, `top_k`) even when
 * thinking is off. Matches bare IDs (`claude-sonnet-5-5`) and gateway-prefixed IDs (`anthropic/claude-sonnet-5-5`).
 */
const CLAUDE_NO_SAMPLING =
  /claude-(?:(?:opus|sonnet|haiku)-4-[7-9]|(?:opus|sonnet|haiku|fable)-(?:[5-9]|\d{2,})(?:[.-]|$))/i;

const JSON_WORD = /json/i;
const JSON_HINT = 'Respond with valid JSON.';
const ONLY_THOUGHT = '(no reply)';

type OptionsMap = Record<string, Record<string, unknown> | undefined>;
type SignatureOwner = 'anthropic' | 'google' | 'vertex' | 'openrouter';

function isClaudeModel(modelId: string): boolean {
  return CLAUDE_MODEL.test(modelId);
}

function rejectsCustomSampling(
  config: Pick<ModelConfig, 'adapter' | 'modelId'>,
): boolean {
  return CLAUDE_NO_SAMPLING.test(config.modelId);
}

function hasThinkingEnabled(
  providerOptions: SharedV4ProviderOptions | undefined,
  config: Pick<ModelConfig, 'adapter' | 'modelId'>,
): boolean {
  if (!providerOptions) return false;

  const anthropic = providerOptions.anthropic as
    | {thinking?: {type?: unknown}}
    | undefined;

  const thinkingType = anthropic?.thinking?.type;

  if (
    thinkingType === 'enabled' ||
    thinkingType === 'adaptive' ||
    thinkingType === 'between_tools'
  ) {
    return true;
  }

  if (config.adapter !== 'anthropic' && !isClaudeModel(config.modelId)) {
    return false;
  }

  const openrouter = providerOptions.openrouter as
    | {reasoning?: {enabled?: unknown; effort?: unknown; max_tokens?: unknown}}
    | undefined;

  if (openrouter?.reasoning && typeof openrouter.reasoning === 'object') {
    const {enabled, effort, max_tokens: maxTokens} = openrouter.reasoning;
    const disabled =
      enabled === false ||
      effort === 'none' ||
      effort === 'off' ||
      maxTokens === 0;

    if (!disabled) return true;
  }

  const compat = providerOptions.openaiCompatible as
    | {reasoningEffort?: unknown}
    | undefined;

  if (
    typeof compat?.reasoningEffort === 'string' &&
    compat.reasoningEffort !== '' &&
    compat.reasoningEffort !== 'none' &&
    compat.reasoningEffort !== 'off'
  ) {
    return true;
  }

  return false;
}

/**
 * Strips `temperature`, `topP`, and `topK` when Anthropic thinking is enabled or when the target Claude model
 * rejects custom sampling parameters.
 */
export function stripUnsupportedSampling(
  params: LanguageModelV4CallOptions,
  config: Pick<ModelConfig, 'adapter' | 'modelId'>,
): LanguageModelV4CallOptions {
  if (
    params.temperature === undefined &&
    params.topP === undefined &&
    params.topK === undefined
  ) {
    return params;
  }

  if (
    !rejectsCustomSampling(config) &&
    !hasThinkingEnabled(params.providerOptions, config)
  ) {
    return params;
  }

  return {
    ...params,
    temperature: undefined,
    topP: undefined,
    topK: undefined,
  };
}

function promptHasJsonInInputMessages(prompt: LanguageModelV4Prompt): boolean {
  for (const message of prompt) {
    if (message.role === 'system') continue;
    if (message.role === 'tool') continue;

    for (const part of message.content) {
      if (part.type === 'text' && JSON_WORD.test(part.text)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Ensures non-system input messages contain the word "JSON" whenever a call requests JSON output.
 * Both OpenAI's Responses API (`text.format: {type: 'json_object'}`) and Chat Completions / OpenAI-compatible
 * endpoints (`response_format: {type: 'json_object'}`) reject requests whose input messages omit the word "json".
 */
export function ensureJsonPrompt(
  params: LanguageModelV4CallOptions,
): LanguageModelV4CallOptions {
  if (params.responseFormat?.type !== 'json') return params;
  if (promptHasJsonInInputMessages(params.prompt)) return params;

  const prompt = [...params.prompt];
  let lastUserIdx = -1;

  for (let i = prompt.length - 1; i >= 0; i--) {
    if (prompt[i]?.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }

  if (lastUserIdx === -1) {
    prompt.push({
      role: 'user',
      content: [{type: 'text', text: JSON_HINT}],
    });

    return {...params, prompt};
  }

  const userMsg = prompt[lastUserIdx]!;
  if (userMsg.role !== 'user') return params;

  const content = [...userMsg.content];
  const lastPart = content.at(-1);

  if (lastPart?.type === 'text') {
    content[content.length - 1] = {
      ...lastPart,
      text: lastPart.text ? `${lastPart.text}\n\n${JSON_HINT}` : JSON_HINT,
    };
  } else {
    content.push({type: 'text', text: JSON_HINT});
  }

  prompt[lastUserIdx] = {...userMsg, content};

  return {...params, prompt};
}

function signatureOwnerFor(
  config: Pick<ModelConfig, 'adapter' | 'providerId'>,
): SignatureOwner | null {
  if (config.providerId === 'openrouter') return 'openrouter';

  switch (config.adapter) {
    case 'anthropic':
      return 'anthropic';
    case 'google':
      return 'google';
    case 'google-vertex':
      return 'vertex';
    default:
      return null;
  }
}

function isNonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function hasIncompatibleOrMalformedReasoning(
  options: OptionsMap | undefined,
  owner: SignatureOwner | null,
): boolean {
  if (!options) return false;

  if (options.anthropic !== undefined) {
    if (owner !== 'anthropic') return true;
    const {signature, redactedData} = options.anthropic;

    if (
      signature !== undefined &&
      !isNonEmptyString(signature) &&
      !isNonEmptyString(redactedData)
    ) {
      return true;
    }
  }

  if (options.google?.thoughtSignature !== undefined) {
    if (
      owner !== 'google' ||
      !isNonEmptyString(options.google.thoughtSignature)
    ) {
      return true;
    }
  }

  if (options.vertex?.thoughtSignature !== undefined) {
    if (
      owner !== 'vertex' ||
      !isNonEmptyString(options.vertex.thoughtSignature)
    ) {
      return true;
    }
  }

  if (options.openrouter?.reasoning_details !== undefined) {
    if (owner !== 'openrouter') return true;
  }

  return false;
}

function stripIncompatibleOptions(
  options: SharedV4ProviderOptions | undefined,
  owner: SignatureOwner | null,
): {value: SharedV4ProviderOptions | undefined; changed: boolean} {
  if (!options) return {value: options, changed: false};
  const map = options as OptionsMap;

  const dropAnthropic = owner !== 'anthropic' && map.anthropic !== undefined;
  const dropGoogle =
    map.google?.thoughtSignature !== undefined &&
    (owner !== 'google' || !isNonEmptyString(map.google.thoughtSignature));

  const dropVertex =
    map.vertex?.thoughtSignature !== undefined &&
    (owner !== 'vertex' || !isNonEmptyString(map.vertex.thoughtSignature));

  const dropOpenRouter =
    owner !== 'openrouter' && map.openrouter?.reasoning_details !== undefined;

  if (!dropAnthropic && !dropGoogle && !dropVertex && !dropOpenRouter) {
    return {value: options, changed: false};
  }

  const next: OptionsMap = {...map};

  if (dropAnthropic) {
    delete next.anthropic;
  }

  if (dropGoogle && next.google) {
    const {thoughtSignature: _drop, ...rest} = next.google;
    if (Object.keys(rest).length > 0) next.google = rest;
    else delete next.google;
  }

  if (dropVertex && next.vertex) {
    const {thoughtSignature: _drop, ...rest} = next.vertex;
    if (Object.keys(rest).length > 0) next.vertex = rest;
    else delete next.vertex;
  }

  if (dropOpenRouter && next.openrouter) {
    const {reasoning_details: _drop, ...rest} = next.openrouter;
    if (Object.keys(rest).length > 0) next.openrouter = rest;
    else delete next.openrouter;
  }

  return {
    value:
      Object.keys(next).length > 0
        ? (next as SharedV4ProviderOptions)
        : undefined,
    changed: true,
  };
}

/**
 * Strips provider-signed thinking blocks and thought signatures that belong to a different provider/adapter or carry
 * empty/malformed signatures before a request is serialized.
 */
export function stripIncompatibleSignatures(
  params: LanguageModelV4CallOptions,
  config: Pick<ModelConfig, 'adapter' | 'providerId'>,
): LanguageModelV4CallOptions {
  const owner = signatureOwnerFor(config);
  let promptOut: LanguageModelV4Message[] | undefined;

  for (let i = 0; i < params.prompt.length; i++) {
    const message = params.prompt[i]!;
    if (message.role !== 'assistant') continue;

    const msgOpts = stripIncompatibleOptions(message.providerOptions, owner);
    let contentChanged = false;
    const kept: typeof message.content = [];

    for (const part of message.content) {
      const partOpts = part.providerOptions as OptionsMap | undefined;

      if (
        part.type === 'reasoning' &&
        hasIncompatibleOrMalformedReasoning(partOpts, owner)
      ) {
        contentChanged = true;
        continue;
      }

      const stripped = stripIncompatibleOptions(part.providerOptions, owner);

      if (stripped.changed) {
        contentChanged = true;
        const {providerOptions: _old, ...rest} = part;
        kept.push(
          (stripped.value
            ? {...rest, providerOptions: stripped.value}
            : rest) as (typeof message.content)[number],
        );
      } else {
        kept.push(part);
      }
    }

    if (!msgOpts.changed && !contentChanged) continue;

    promptOut ??= [...params.prompt];
    const {providerOptions: _old, ...rest} = message;
    promptOut[i] = {
      ...rest,
      ...(msgOpts.value ? {providerOptions: msgOpts.value} : {}),
      content: kept.length > 0 ? kept : [{type: 'text', text: ONLY_THOUGHT}],
    };
  }

  return promptOut ? {...params, prompt: promptOut} : params;
}

/**
 * Shared request-normalization middleware applied to every resolved model before the provider adapter serializes the
 * request: ensures JSON prompts include "JSON", strips unsupported sampling parameters on Anthropic models, and drops
 * cross-provider or malformed thinking signatures.
 */
export function requestNormalizationMiddleware(
  config: Pick<ModelConfig, 'adapter' | 'providerId' | 'modelId'>,
): LanguageModelV4Middleware {
  return {
    specificationVersion: 'v4',
    transformParams: async ({params}) => {
      let next = ensureJsonPrompt(params);
      next = stripUnsupportedSampling(next, config);
      next = stripIncompatibleSignatures(next, config);

      return next;
    },
  };
}
