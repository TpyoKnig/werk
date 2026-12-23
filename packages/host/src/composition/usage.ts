import {
  type AiCallObservation,
  type AiCallObserver,
  type Catalog,
  priceCall,
  setAiObserver,
  setUsageMeter,
  type UsageMeter,
} from '@n8n-werk/core';
import type {UsageRecord} from '@n8n-werk/protocol';
import {HostError} from '@n8n-werk/protocol/host-api/errors';
import type {TelemetryClient} from '@n8n-werk/telemetry';

import type {AppContext} from '../app-context';
import type {Bots} from '../bots/bots';
import type {HostEvents} from '../events';
import type {Dreamer} from '../memory/dreaming';
import {modelPrice} from '../model-price';
import type {SettingsStore} from '../stores/settings-store';
import type {WorkspaceStore} from '../stores/workspace-store';
import type {ThreadRegistry} from '../threads/thread-registry';
import {threadUsage} from '../usage';
import {
  type BotOf,
  importedRecord,
  type PricedModel,
  UsageLedger,
} from '../usage-ledger';

/**
 * The usage ledger, recording every model call the app makes from now on, and pushing a thread's spend to clients as
 * its calls end.
 */
/**
 * Forwards failed model calls to error telemetry without reading prompt/reply content or emitting AI traces.
 */
const EXPECTED_MODEL_NETWORK_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EPIPE',
]);

const EXPECTED_PROVIDER_ERROR_CODES = new Set([
  'rate_limit_exceeded',
  'rate_limit_error',
  'insufficient_quota',
  'billing_hard_limit_reached',
  'authentication_error',
  'permission_error',
  'invalid_api_key',
  'invalid_grant',
  'overloaded_error',
  'server_error',
  'api_error',
]);

const EXPECTED_MODEL_ERROR_PATTERNS = [
  /\b(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|EPIPE|UND_ERR_)\b/i,
  /\b(?:fetch failed|socket hang up|network error|network timeout|connection reset|connection refused|timed out|request timeout|gateway timeout|bad gateway|service unavailable|overloaded_error)\b/i,
  /\b(?:invalid[_\s-]?api[_\s-]?key|incorrect api key|api key not valid|authentication_error|unauthorized|invalid_grant|token expired|oauth.*expired|session expired|sign in again|reconnect your|not logged in|missing api key|no api key)\b/i,
  /\b(?:insufficient[_\s-]?(?:quota|credits|funds|balance)|credit balance is too low|billing|quota exceeded|rate[_\s-]?limit|too many requests|exceeded your current quota)\b/i,
  /\b(?:byok|organization is not authorized|workspace.*restrict|access denied|permission_error)\b/i,
  /\bno models? loaded\b/i,
];

function extractErrorHttpStatus(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const rec = err as {statusCode?: unknown; status?: unknown; cause?: unknown};
  if (typeof rec.statusCode === 'number') return rec.statusCode;
  if (typeof rec.status === 'number') return rec.status;
  if (rec.cause && rec.cause !== err) return extractErrorHttpStatus(rec.cause);

  return undefined;
}

function hasHostError(err: unknown, depth = 0): boolean {
  if (!err || depth > 4) return false;
  if (err instanceof HostError) return true;

  if (
    err instanceof Error &&
    (err.name === 'HostError' || err.name === 'ClaudeCliError')
  ) {
    return true;
  }

  if (typeof err === 'object' && 'cause' in err) {
    return hasHostError((err as {cause?: unknown}).cause, depth + 1);
  }

  return false;
}

function hasTransientNetworkCode(err: unknown, depth = 0): boolean {
  if (!err || typeof err !== 'object' || depth > 4) return false;
  const rec = err as {code?: unknown; cause?: unknown};

  if (
    typeof rec.code === 'string' &&
    (EXPECTED_MODEL_NETWORK_CODES.has(rec.code) ||
      rec.code.startsWith('UND_ERR_'))
  ) {
    return true;
  }

  return rec.cause ? hasTransientNetworkCode(rec.cause, depth + 1) : false;
}

function hasExpectedProviderErrorCode(err: unknown, depth = 0): boolean {
  if (!err || typeof err !== 'object' || depth > 4) return false;
  const rec = err as {
    code?: unknown;
    type?: unknown;
    cause?: unknown;
    error?: unknown;
    data?: unknown;
  };

  if (
    typeof rec.code === 'string' &&
    EXPECTED_PROVIDER_ERROR_CODES.has(rec.code.toLowerCase())
  ) {
    return true;
  }

  if (
    typeof rec.type === 'string' &&
    EXPECTED_PROVIDER_ERROR_CODES.has(rec.type.toLowerCase())
  ) {
    return true;
  }

  if (
    rec.error &&
    rec.error !== err &&
    hasExpectedProviderErrorCode(rec.error, depth + 1)
  ) {
    return true;
  }

  if (
    rec.data &&
    rec.data !== err &&
    hasExpectedProviderErrorCode(rec.data, depth + 1)
  ) {
    return true;
  }

  if (
    rec.cause &&
    rec.cause !== err &&
    hasExpectedProviderErrorCode(rec.cause, depth + 1)
  ) {
    return true;
  }

  return false;
}

function extractErrorMessage(err: unknown, depth = 0): string {
  if (depth > 4) return '';
  if (typeof err === 'string') return err;
  if (err instanceof Error) return err.message;
  if (!err || typeof err !== 'object') return '';
  const rec = err as {message?: unknown; error?: unknown};
  if (typeof rec.message === 'string') return rec.message;
  if (rec.error && rec.error !== err)
    return extractErrorMessage(rec.error, depth + 1);

  return '';
}

/**
 * User-config, credential/billing/quota (401/402/403/429), upstream transient 5xx/network errors, and expected
 * HostErrors should not page error telemetry. Keeps 400-class payload/schema bugs and unexpected client exceptions.
 */
export function isExpectedModelCallError(
  obs: Pick<AiCallObservation, 'error' | 'httpStatus'>,
): boolean {
  const err = obs.error;
  if (hasHostError(err)) return true;

  const status = obs.httpStatus ?? extractErrorHttpStatus(err);

  if (
    status === 401 ||
    status === 402 ||
    status === 403 ||
    status === 429 ||
    (status !== undefined && status >= 500 && status < 600)
  ) {
    return true;
  }

  if (
    err instanceof Error &&
    (err.name === 'AbortError' || err.name === 'TimeoutError')
  ) {
    return true;
  }

  if (hasTransientNetworkCode(err) || hasExpectedProviderErrorCode(err)) {
    return true;
  }

  const message = extractErrorMessage(err);

  if (message && EXPECTED_MODEL_ERROR_PATTERNS.some(p => p.test(message))) {
    return true;
  }

  return false;
}

export function createTelemetryAiObserver(
  telemetry: TelemetryClient,
): AiCallObserver {
  const observer: AiCallObserver = obs => {
    if (
      obs.status === 'error' &&
      obs.error !== undefined &&
      !isExpectedModelCallError(obs)
    ) {
      telemetry.captureError(obs.error, {
        error_source: 'model_call',
        handled: true,
        provider: obs.providerId,
        model: obs.apiModel,
      });
    }
  };

  observer.wantsContent = () => false;

  return observer;
}

export function composeUsage(
  ctx: Pick<
    AppContext,
    'env' | 'settings' | 'store' | 'catalog' | 'storage' | 'telemetry'
  > & {
    events: HostEvents;
  },
  later: () => {
    threads: ThreadRegistry;
    dreamer: Dreamer;
    /** Made after the ledger, so absent for calls made before then. */
    bots: Bots | undefined;
  },
): UsageLedger {
  const ledger = new UsageLedger(
    ctx.env.dataDir,
    () => {
      const {threads, dreamer} = later();

      return legacyRecords(
        ctx.settings,
        ctx.store,
        ctx.catalog,
        id => threads.peekEvents(id),
        dreamer,
      );
    },
    () => botOwner(later().bots?.all() ?? [], id => ctx.store.thread(id)),
    ctx.storage,
  );

  setUsageMeter(ledger.meter(livePrice(() => ctx.catalog, ctx.settings)));
  setAiObserver(createTelemetryAiObserver(ctx.telemetry));
  ledger.onSpend((spend, call) => {
    ctx.events.push('threadSpendChanged', {...spend, call});
  });

  return ledger;
}

/**
 * Prices each call when it ends, at its model's rates then: the catalog is refreshed from models.dev after launch, and a
 * custom model's price can be changed while a thread runs on it, so neither is read from the config the call was made
 * with.
 */
export function livePrice(
  catalog: () => Catalog,
  settings: Pick<SettingsStore, 'model'>,
): UsageMeter['priceOf'] {
  return config => {
    const live = settings.model(config.id) ?? config;

    return modelPrice(catalog(), {...live, fast: config.fast});
  };
}

/**
 * Which bot a call is for: one in a bot's place (its conversation), or in a thread a bot started for itself. A thread the
 * user has taken over is theirs from then on; calls it made before keep the bot they were stamped with.
 */
export function botOwner(
  bots: readonly {id: string; projectId: string; threadId: string}[],
  thread: (id: string) => {privateTo?: string} | undefined,
): BotOf {
  const byProject = new Map(bots.map(b => [b.projectId, b.id]));
  const byThread = new Map(bots.map(b => [b.threadId, b.id]));

  return ({threadId, projectId}) =>
    (projectId && byProject.get(projectId)) ||
    (threadId && (byThread.get(threadId) ?? thread(threadId)?.privateTo)) ||
    undefined;
}

/**
 * What threads' logs and dreaming's state recorded of model calls from before the ledger, as ledger lines: a line per
 * thread, day and model, priced at the rates of the thread's model now (memory's, at its own model's).
 */
async function legacyRecords(
  settings: SettingsStore,
  store: WorkspaceStore,
  catalog: Catalog,
  events: (
    threadId: string,
  ) =>
    | Parameters<typeof threadUsage>[1]
    | Promise<Parameters<typeof threadUsage>[1]>,
  dreamer?: Pick<Dreamer, 'legacyUsage'>,
): Promise<UsageRecord[]> {
  await store.refreshAsync();
  const records: UsageRecord[] = [];

  const byId = (id: string | undefined): PricedModel => {
    const added = id ? settings.model(id) : undefined;
    // An id that isn't added any more still names its catalog model, e.g. "anthropic/claude-haiku-4-5".
    const slash = id?.indexOf('/') ?? -1;
    const providerId =
      added?.providerId ?? (slash > 0 ? id!.slice(0, slash) : 'unknown');

    const apiModel =
      added?.modelId ?? (slash > 0 ? id!.slice(slash + 1) : (id ?? 'unknown'));

    const listed = catalog[providerId]?.models.find(m => m.id === apiModel);

    return {
      modelId: added?.id ?? id ?? 'unknown',
      modelName: added?.name ?? listed?.name ?? id ?? 'Unknown model',
      providerId,
      apiModel,
      price: added ? modelPrice(catalog, added) : (listed?.cost ?? null),
    };
  };

  for (const meta of store.threads) {
    let logged;

    try {
      logged = threadUsage(meta, await events(meta.id));
    } catch (err) {
      console.warn(
        `Couldn't read thread ${meta.id}'s usage: ${(err as Error).message}`,
      );

      continue;
    }

    const own = settings.modelFor(meta.modelId);

    for (const u of logged) {
      const model = u.memory && u.model ? byId(u.model) : byId(own?.id);
      records.push(
        importedRecord(
          {
            at: u.at,
            feature: u.memory ? 'memory.observer' : 'agent',
            threadId: u.threadId,
            projectId: u.projectId,
          },
          model,
          u.usage,
          u.calls,
          priceCall,
        ),
      );
    }
  }

  for (const d of (await dreamer?.legacyUsage()) ?? []) {
    const [y, m, day] = d.day.split('-').map(Number);
    records.push(
      importedRecord(
        {
          at: new Date(y!, m! - 1, day!, 12).getTime(),
          feature: 'memory.dream',
        },
        byId(d.model),
        d.usage,
        d.calls,
        priceCall,
      ),
    );
  }

  return records;
}
