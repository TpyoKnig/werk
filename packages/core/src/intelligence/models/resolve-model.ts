import {wrapLanguageModel} from 'ai';

import {memoryLimits} from '../memory/observer.ts';
import {adapterFor} from './adapters/registry.ts';
import {
  BIFROST_PROVIDER_ID,
  bifrostAdapterForModel,
  bifrostEndpointForAdapter,
} from './bifrost.ts';
import {validEffort} from './catalog.ts';
import type {ModelUse} from './harness/harness.ts';
import {modelHarnessFor} from './harness/registry.ts';
import {providerHeadersFor} from './headers.ts';
import {
  effectiveContextWindow,
  findApiKey,
  markSubscriptionModel,
  type ModelConfig,
  type ModelKeys,
  type ResolvedModel,
  SUBSCRIPTION_CAPABILITIES,
} from './model-config.ts';
import {requestNormalizationMiddleware} from './request-middleware.ts';
import {meteringMiddleware, type UsageTags} from './usage/meter.ts';

/**
 * Builds the callable model for a config. Throws a user-readable error when no key can be found. `use` says how it
 * will be called, when not for a thread's turns. Every call to it is recorded in the usage ledger, tagged with `tags`
 * and then the scope it's called in (see `withUsage`): give the thread a model is built for, so its calls are the
 * thread's wherever they're made.
 */
export function resolveModel(
  config: ModelConfig,
  keys: ModelKeys = {},
  env: NodeJS.ProcessEnv = process.env,
  use: ModelUse = {},
  tags: UsageTags = {},
): ResolvedModel {
  const found = findApiKey(config, keys, env);

  if (!found) {
    throw new Error(
      config.adapter === 'google-vertex'
        ? `No API key or Google Cloud project/location for ${config.providerName}.`
        : `No API key for ${config.providerName}.`,
    );
  }

  const isBifrost = config.providerId === BIFROST_PROVIDER_ID;
  const effectiveAdapter = isBifrost
    ? bifrostAdapterForModel(config.modelId)
    : config.adapter;

  const effectiveConfig =
    effectiveAdapter === config.adapter
      ? config
      : {...config, adapter: effectiveAdapter};

  const adapter = adapterFor(effectiveAdapter, effectiveConfig.providerId);
  const effort = validEffort(effectiveConfig.reasoning, effectiveConfig.effort);
  const rawBaseURL = keys.baseURL || effectiveConfig.baseURL;
  const baseURL =
    isBifrost && rawBaseURL
      ? bifrostEndpointForAdapter(rawBaseURL, effectiveAdapter)
      : rawBaseURL;

  const modeHeaders =
    effectiveConfig.fast && effectiveConfig.fastMode?.headers
      ? Object.fromEntries(
          Object.entries(effectiveConfig.fastMode.headers).filter(
            // @ai-sdk/anthropic adds the fast-mode beta header itself when `speed: 'fast'` is set.
            ([k, v]) =>
              !(
                effectiveAdapter === 'anthropic' &&
                k.toLowerCase() === 'anthropic-beta' &&
                v === 'fast-mode-2026-02-01'
              ),
          ),
        )
      : undefined;

  const combinedHeaders: Record<string, string> = {
    ...modeHeaders,
    ...providerHeadersFor(effectiveConfig.providerId, {
      apiKey: found.key,
      tags,
    }),
  };

  const headers =
    Object.keys(combinedHeaders).length > 0 ? combinedHeaders : undefined;

  // @ai-sdk/google only prepends `models/` when the modelId has no slash, so provider-prefixed Bifrost IDs
  // like `vertex/gemini-4-neon` need `models/` explicit to hit `/genai/v1beta/models/{model}:streamGenerateContent`.
  const adapterModelId =
    isBifrost &&
    effectiveAdapter === 'google' &&
    !effectiveConfig.modelId.startsWith('models/')
      ? `models/${effectiveConfig.modelId}`
      : effectiveConfig.modelId;

  // @ai-sdk/openai drops service_tier for gateway-prefixed IDs (e.g. `openai/gpt-5.4`) not in its static table.
  const extraBody =
    isBifrost &&
    effectiveAdapter === 'openai' &&
    effectiveConfig.fast &&
    effectiveConfig.fastMode?.body
      ? effectiveConfig.fastMode.body
      : undefined;

  const subscription = 'subscription' in found ? found.subscription : undefined;

  const model = wrapLanguageModel({
    model: adapter.create(adapterModelId, {
      apiKey: found.key,
      project: 'project' in found ? found.project : undefined,
      location: 'location' in found ? found.location : undefined,
      subscription,
      baseURL,
      headers,
      extraBody,
      providerName: effectiveConfig.providerName,
    }),
    middleware: [
      requestNormalizationMiddleware(effectiveConfig),
      meteringMiddleware(effectiveConfig, {
        ...tags,
        ...(subscription ? {subscription: true} : {}),
      }),
    ],
  });

  if (subscription) {
    markSubscriptionModel(model, subscription.kind);
  }

  const fastAllowed =
    !subscription ||
    SUBSCRIPTION_CAPABILITIES[subscription.kind].supportsFastMode;

  const modelHarness = modelHarnessFor(effectiveConfig);
  const options = modelHarness.providerOptions(
    {
      ...effectiveConfig,
      effort,
      ...(!fastAllowed && effectiveConfig.fast ? {fast: false} : {}),
    },
    {...use, direct: !baseURL && !subscription},
  );

  return {
    model,
    label: `${config.providerName}: ${config.name}`,
    contextWindow: effectiveContextWindow(config),
    modelHarness: {
      ...modelHarness,
      compactionLimits: memoryLimits({...effectiveConfig, effort}),
    },
    ...(Object.keys(options).length > 0 ? {providerOptions: options} : {}),
    ...(subscription ? {subscription: true} : {}),
  };
}
