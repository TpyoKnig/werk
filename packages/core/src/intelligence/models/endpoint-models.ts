import {
  bifrostModelLookup,
  fetchFailure,
  isBifrostChatModel,
} from './bifrost.ts';
import {
  type AdapterId,
  baseURLProblem,
  type Catalog,
  type CatalogModel,
  defaultEffort,
} from './catalog.ts';
import type {ModelConfig} from './model-config.ts';

/** Custom endpoints that speak the OpenAI API, and so can list their models at `GET {baseURL}/models`. */
export function canListEndpointModels(endpoint: {
  providerId: string;
  adapter?: AdapterId;
  baseURL?: string;
}): boolean {
  return (
    endpoint.providerId === 'custom' &&
    (endpoint.adapter === 'openai-compatible' ||
      endpoint.adapter === 'openai') &&
    Boolean(endpoint.baseURL)
  );
}

/** What an endpoint model gets when the catalog doesn't know it. */
const DEFAULT_ENDPOINT_CONTEXT = 128_000;
const DEFAULT_CONTEXT_LIMIT = 200_000;

function leafName(modelId: string): string {
  return modelId.slice(modelId.lastIndexOf('/') + 1) || modelId;
}

/**
 * Asks a custom OpenAI-compatible endpoint, such as a LiteLLM proxy, for the chat models it serves at
 * `GET {baseURL}/models`, enriched with catalog metadata where the catalog knows a model. Error messages never
 * include the key or the response body.
 */
export async function discoverEndpointModels(
  baseURL: string,
  apiKey: string | undefined,
  catalog: Catalog,
  opts: {fetch?: typeof fetch; timeoutMs?: number} = {},
): Promise<CatalogModel[]> {
  const root = baseURL.trim().replace(/\/+$/, '');
  const problem = baseURLProblem(root);
  if (problem) throw new Error(problem);

  const doFetch = opts.fetch ?? fetch;
  let res: Response;

  try {
    res = await doFetch(`${root}/models`, {
      method: 'GET',
      headers: {
        ...(apiKey ? {Authorization: `Bearer ${apiKey}`} : {}),
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    });
  } catch (err) {
    throw new Error(`Could not reach the endpoint: ${fetchFailure(err)}`);
  }

  if (res.status === 401 || res.status === 403)
    throw new Error("The endpoint didn't accept this API key.");
  if (res.status === 404 || res.status === 405 || res.status === 501)
    throw new Error(
      "This endpoint doesn't list its models. Add a model by its ID.",
    );
  if (!res.ok)
    throw new Error(
      `The endpoint returned HTTP ${res.status} when listing models.`,
    );

  let payload: unknown;

  try {
    payload = await res.json();
  } catch {
    payload = undefined;
  }

  const rawList =
    payload &&
    typeof payload === 'object' &&
    Array.isArray((payload as {data?: unknown}).data)
      ? (payload as {data: unknown[]}).data
      : undefined;

  if (!rawList)
    throw new Error(
      "The endpoint's model list isn't in the OpenAI format. Add a model by its ID.",
    );

  const seen = new Set<string>();
  const models: CatalogModel[] = [];

  for (const item of rawList) {
    const id =
      item && typeof (item as {id?: unknown}).id === 'string'
        ? (item as {id: string}).id.trim()
        : '';

    // Embedding models, such as `mxbai-embed-large`, can't answer a chat.
    if (!id || seen.has(id) || !isBifrostChatModel(id) || /embed/i.test(id))
      continue;
    seen.add(id);

    const {model: match, lab} = bifrostModelLookup(catalog, id);
    models.push({
      id,
      name: match?.name ?? leafName(id),
      providerId: 'custom',
      contextWindow: match?.contextWindow ?? DEFAULT_ENDPOINT_CONTEXT,
      maxOutput: match?.maxOutput ?? 0,
      reasoning: match?.reasoning ?? null,
      releaseDate: match?.releaseDate ?? '',
      input: match?.input ?? ['image'],
      ...(lab ? {lab} : {}),
    });
  }

  models.sort(
    (a, b) =>
      b.releaseDate.localeCompare(a.releaseDate) ||
      a.name.localeCompare(b.name),
  );

  return models;
}

/**
 * The config for a model a custom endpoint listed, under the id `custom/{credentialId}/{modelId}`. It speaks the
 * endpoint's adapter and takes its name, context window and reasoning from the catalog when the catalog knows it.
 */
export function configFromEndpointModel(
  credentialId: string,
  adapter: AdapterId,
  modelId: string,
  catalog: Catalog,
): ModelConfig {
  const {model: match} = bifrostModelLookup(catalog, modelId);
  const contextWindow = match?.contextWindow ?? DEFAULT_ENDPOINT_CONTEXT;
  const reasoning = match?.reasoning ?? null;

  return {
    id: `custom/${credentialId}/${modelId}`,
    source: 'catalog',
    providerId: 'custom',
    providerName: 'Custom endpoint',
    modelId,
    name: match?.name ?? leafName(modelId),
    adapter,
    contextWindow,
    ...(contextWindow > DEFAULT_CONTEXT_LIMIT
      ? {contextLimit: DEFAULT_CONTEXT_LIMIT}
      : {}),
    maxOutput: match?.maxOutput ?? 0,
    reasoning,
    effort: defaultEffort(reasoning),
    credentialId,
  };
}
