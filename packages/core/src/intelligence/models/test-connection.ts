import {HostError} from '@n8n-werk/protocol/host-api/errors';
import {APICallError, generateText, type LanguageModel} from 'ai';

import {withTimeout} from '../../shared/signal.ts';
import {
  CUSTOM_ENDPOINT_TIMEOUT_MS,
  isCustomEndpointModel,
  type ProviderOptions,
} from './model-config.ts';
import {withUsage} from './usage/meter.ts';

/**
 * The provider's own reason, from the usual `{error: {message, code|type}}` body, made safe to show:
 * anything that looks like a key or token is masked and the text is kept short.
 */
function providerDetail(err: APICallError): {message?: string; code?: string} {
  let body: unknown = err.data;

  if (body === undefined && err.responseBody) {
    try {
      body = JSON.parse(err.responseBody);
    } catch {}
  }

  const obj =
    typeof body === 'object' && body !== null
      ? (body as Record<string, unknown>)
      : undefined;

  const e = obj?.error;
  const inner =
    typeof e === 'object' && e !== null ? (e as Record<string, unknown>) : {};

  const detailObj =
    typeof obj?.detail === 'object' && obj.detail !== null
      ? (obj.detail as Record<string, unknown>)
      : undefined;

  const raw =
    typeof inner.message === 'string'
      ? inner.message
      : typeof e === 'string'
        ? e
        : typeof obj?.detail === 'string'
          ? obj.detail
          : typeof detailObj?.message === 'string'
            ? detailObj.message
            : typeof obj?.message === 'string'
              ? obj.message
              : undefined;

  const code = [
    inner.code,
    inner.type,
    inner.status,
    detailObj?.code,
    obj?.code,
  ].find((v): v is string => typeof v === 'string');

  if (!raw) return {code};

  let message = raw
    .replace(
      /\b(sk|pk|rk|key|xai|gsk|AIza|AKIA|ASIA|ABSK)[-_A-Za-z0-9]{8,}/g,
      '[key]',
    )
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim();

  if (message.length > 200) message = `${message.slice(0, 197)}…`;
  if (!/[.!?…]$/.test(message)) message += '.';

  return {message: message.charAt(0).toUpperCase() + message.slice(1), code};
}

/** Raised when a connection probe fails because the probed model itself is not found or not supported on this account. */
export class ModelUnavailableError extends Error {}

const MODEL_UNAVAILABLE_DETAIL =
  /model.*not found|not supported|does not exist|isn't available|model identifier is invalid|on-demand throughput isn't supported|inference profile/i;

const ACTIONABLE_SUBSCRIPTION_ERROR =
  /could not find claude code|claude update|claude auth login|reconnect your (?:claude|chatgpt) subscription|different (?:account|chatgpt account)|not signed in to a claude plan|did not report its sign-in status|allow n8n werk to use your chatgpt plan/i;

/** A bounded, standalone call: no conversation history, tools, automatic retries or transcript events. */
export async function testModelConnection(opts: {
  model: LanguageModel;
  providerOptions?: ProviderOptions;
  abortSignal?: AbortSignal;
  /** How long the test may take; unless given, 30 seconds, or longer for a custom endpoint. */
  timeoutMs?: number;
  /** True when the model connects via a Claude or ChatGPT subscription rather than an API key. */
  subscription?: boolean;
}): Promise<void> {
  // A caller's signal cancels; it doesn't lift the deadline.
  const signal = withTimeout(
    opts.abortSignal,
    opts.timeoutMs ??
      (isCustomEndpointModel(opts.model) ? CUSTOM_ENDPOINT_TIMEOUT_MS : 30_000),
  );

  try {
    signal.throwIfAborted();
    const result = await withUsage({feature: 'connection-test'}, () =>
      generateText({
        model: opts.model,
        providerOptions: opts.providerOptions,
        prompt: 'Reply with OK.',
        maxOutputTokens: 32,
        maxRetries: 0,
        abortSignal: signal,
      }),
    );

    signal.throwIfAborted();
    if (result.finishReason === 'error')
      throw new Error('Connection test failed.');
  } catch (err) {
    // Provider errors can echo request data, including the key. Only safe, actionable text leaves this call.
    if (signal.aborted)
      throw new Error('The connection test timed out. Try again.');

    if (APICallError.isInstance(err)) {
      const detail = providerDetail(err);
      const quota = /quota|credit|billing|balance|insufficient/i.test(
        `${detail.code ?? ''} ${detail.message ?? ''}`,
      );

      const say = (fallback: string) => {
        throw new Error(
          detail.message ? `${fallback} ${detail.message}` : fallback,
        );
      };

      if (err.statusCode === 429 || err.statusCode === 402)
        say(
          quota
            ? 'Your account is out of credits.'
            : 'The provider is rate-limiting requests. Try again later.',
        );

      switch (err.statusCode) {
        case 401:
        case 403:
          say(
            opts.subscription
              ? "Your subscription session wasn't accepted. Reconnect your subscription in Settings → Models."
              : "The provider didn't accept this API key.",
          );

          break;

        case 404: {
          const fallback = opts.subscription
            ? "This model isn't available on your subscription plan."
            : "This model isn't available with this key.";

          throw new ModelUnavailableError(
            detail.message ? `${fallback} ${detail.message}` : fallback,
          );
        }
      }

      if (err.statusCode && err.statusCode >= 500)
        say('The provider is unavailable right now. Try again.');

      if (
        err.statusCode === 400 &&
        detail.message &&
        MODEL_UNAVAILABLE_DETAIL.test(detail.message)
      ) {
        throw new ModelUnavailableError(
          `The provider refused the request. ${detail.message}`,
        );
      }

      if (detail.message) say('The provider refused the request.');
      if (err.statusCode && err.statusCode >= 400)
        say(`The provider refused the request (HTTP ${err.statusCode}).`);
    }

    if (err instanceof HostError) {
      throw err;
    }

    if (
      err instanceof Error &&
      ACTIONABLE_SUBSCRIPTION_ERROR.test(err.message)
    ) {
      throw err;
    }

    if (
      err instanceof Error &&
      /^Claude upstream request failed:/i.test(err.message)
    ) {
      throw new Error(
        'Could not reach your configured Claude Code endpoint. Check ANTHROPIC_BASE_URL in ~/.claude/settings.json and try again.',
      );
    }

    if (
      err instanceof Error &&
      /could not load the default credentials|application default credentials|GOOGLE_APPLICATION_CREDENTIALS/i.test(
        err.message,
      )
    ) {
      throw new Error(
        'Could not load Google Application Default Credentials. Run `gcloud auth application-default login` or set GOOGLE_APPLICATION_CREDENTIALS.',
      );
    }

    if (
      err instanceof Error &&
      /AWS credential provider failed|Could not load credentials from any providers|AWS SigV4 authentication requires|CredentialsProviderError|Token is expired|SSO session/i.test(
        err.message,
      )
    ) {
      throw new Error(
        'Could not load AWS credentials. Run `aws sso login` or check your AWS profile, keys, and region in Settings → Models.',
      );
    }

    const causeText =
      err instanceof Error && err.cause instanceof Error
        ? ` (cause: ${err.cause.name}: ${err.cause.message})`
        : '';

    const safeReason =
      err instanceof Error
        ? `${err.name}: ${err.message}${causeText}`
            .replace(
              /\b(sk|pk|rk|key|xai|gsk|AIza|AKIA|ASIA|ABSK)[-_A-Za-z0-9]{8,}/g,
              '[key]',
            )
            .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]')
            .slice(0, 500)
        : String(err).slice(0, 300);

    console.error('[connection-test] failed:', safeReason);

    throw new Error(
      "Couldn't complete the connection test. Check your connection and model settings, then try again.",
    );
  }
}
