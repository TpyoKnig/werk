import {
  DEFAULT_SMALL_MODELS,
  type ModelConfig,
  type ModelKeys,
  minimalReasoning,
  resolveModel,
  titleModelConfig,
} from '@n8n-werk/core';

import type {AppContext} from './app-context';

type ResolvedModel = ReturnType<typeof resolveModel>;

/**
 * Picks the automatic small model for `connection`. For subscription credentials, verifies that the provider's
 * default small model is actually available on that subscription; otherwise falls back to a cheaper available
 * model on the same subscription or the connection's own model at minimal reasoning.
 */
export function autoSmallModelConfig(
  ctx: {
    settings: Pick<AppContext['settings'], 'models' | 'subscriptionModelIds'>;
    catalog: AppContext['catalog'];
  },
  connection: {config: ModelConfig; keys: ModelKeys},
): ModelConfig {
  const {config, keys} = connection;
  if (!keys.subscription) return titleModelConfig(ctx.catalog, config);

  const smallId =
    config.source === 'catalog'
      ? DEFAULT_SMALL_MODELS[config.providerId]
      : undefined;

  if (!smallId) return minimalReasoning(config);

  const credentialId = config.credentialId;
  const discovered = credentialId
    ? ctx.settings.subscriptionModelIds(credentialId)
    : undefined;

  const smallAvailable =
    discovered && discovered.length > 0
      ? discovered.includes(smallId)
      : ctx.settings.models.some(
          m =>
            m.providerId === config.providerId &&
            m.modelId === smallId &&
            m.credentialId === credentialId,
        );

  if (smallAvailable) return titleModelConfig(ctx.catalog, config);

  const providerCatalog = ctx.catalog[config.providerId]?.models ?? [];
  const inputCost = (modelId: string): number | undefined =>
    providerCatalog.find(m => m.id === modelId)?.cost?.input;

  const baseCost = inputCost(config.modelId);
  let fallback: ModelConfig | undefined;
  let fallbackCost = baseCost;

  if (credentialId && baseCost !== undefined) {
    for (const candidate of ctx.settings.models) {
      if (
        candidate.credentialId !== credentialId ||
        candidate.providerId !== config.providerId ||
        candidate.modelId === config.modelId
      ) {
        continue;
      }

      if (
        discovered &&
        discovered.length > 0 &&
        !discovered.includes(candidate.modelId)
      ) {
        continue;
      }

      const cost = inputCost(candidate.modelId);

      if (
        cost !== undefined &&
        fallbackCost !== undefined &&
        cost < fallbackCost
      ) {
        fallback = candidate;
        fallbackCost = cost;
      }
    }
  }

  return minimalReasoning(
    fallback
      ? {
          ...fallback,
          baseURL: config.baseURL,
          envKey: config.envKey,
          credentialId: config.credentialId,
        }
      : config,
  );
}

/** The model a side task for a thread uses: the subagent model when asked and set, else the thread's own. */
export function threadModel(
  ctx: AppContext,
  threadId: string,
  preferSubagent: boolean,
): ResolvedModel {
  const {store, settings} = ctx;
  const config =
    (preferSubagent
      ? settings.subagentModelFor(store.thread(threadId)?.subagentModelId)
      : undefined) ?? settings.modelFor(store.thread(threadId)?.modelId);

  const connection = config && settings.connection(config.id);
  if (!connection)
    throw new Error('There is no model to use. Add one in Settings.');

  return resolveModel(
    connection.config,
    connection.keys,
    connection.env,
    {},
    {threadId, projectId: store.thread(threadId)?.projectId},
  );
}

/** The model for a quick task (a title, a commit message, a PR draft): the small model the user picked, else the thread provider's own small one; null when there's none. */
export function smallThreadModel(
  ctx: AppContext,
  threadId?: string,
  /** Where usage counts when the thread doesn't exist yet. */
  projectId?: string,
): ResolvedModel | null {
  const {store, settings} = ctx;
  const thread = threadId ? store.thread(threadId) : undefined;
  const chosen = settings.smallModel;
  const config = chosen ?? settings.modelFor(thread?.modelId);

  const connection = config && settings.connection(config.id);
  if (!connection) return null;
  const small = chosen
    ? minimalReasoning(connection.config)
    : autoSmallModelConfig(ctx, connection);

  return resolveModel(
    small,
    connection.keys,
    connection.env,
    {},
    {threadId, projectId: thread?.projectId ?? projectId},
  );
}

/** The model that evaluates risky actions in Auto mode: the user's decision model (always at its lowest effort), else the small model. */
export function decisionThreadModel(
  ctx: AppContext,
  threadId?: string,
): ResolvedModel | null {
  const {store, settings} = ctx;
  const chosen = settings.decisionModel;
  if (!chosen) return smallThreadModel(ctx, threadId);

  const thread = threadId ? store.thread(threadId) : undefined;
  const connection = settings.connection(chosen.id);
  if (!connection) return null;

  return resolveModel(
    minimalReasoning(connection.config),
    connection.keys,
    connection.env,
    {},
    {threadId, projectId: thread?.projectId},
  );
}
