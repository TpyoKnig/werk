import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {AiCallObservation} from '@n8n-werk/core';
import {HostError} from '@n8n-werk/protocol/host-api/errors';
import {
  createTelemetryClient,
  type TelemetryAdapter,
} from '@n8n-werk/telemetry';

import {
  createTelemetryAiObserver,
  isExpectedModelCallError,
} from '../src/composition/usage';

function makeRecorder(): {
  adapter: TelemetryAdapter;
  events: Array<{event: string; properties: Record<string, unknown>}>;
  errors: Array<{error: Error; properties: Record<string, unknown>}>;
} {
  const events: Array<{event: string; properties: Record<string, unknown>}> =
    [];

  const errors: Array<{error: Error; properties: Record<string, unknown>}> = [];

  const adapter: TelemetryAdapter = {
    name: 'test-recorder',
    capture(event, properties) {
      events.push({event, properties});
    },
    captureException(error, properties) {
      errors.push({error, properties});
    },
    identify() {},
    reset() {},
    setSuperProperties() {},
    setEnabled() {},
    async flush() {},
    async shutdown() {},
  };

  return {adapter, events, errors};
}

describe('createTelemetryAiObserver', () => {
  it('captures 400-class schema/payload and unexpected model_call errors without emitting AI traces', () => {
    const {adapter, events, errors} = makeRecorder();
    const telemetry = createTelemetryClient({
      adapter,
      enabled: true,
      defaultDistinctId: 'host_1',
    });

    const observer = createTelemetryAiObserver(telemetry);
    assert.equal(observer.wantsContent?.(), false);

    const schemaError = new Error(
      "Invalid parameter: 'response_format' json_object requires 'json' in messages",
    );

    const baseObs: AiCallObservation = {
      traceId: 'trace-err',
      sessionId: 'thread-1',
      spanId: 'span-err',
      spanName: 'agent',
      feature: 'agent',
      providerId: 'openai',
      apiModel: 'gpt-5-mini',
      modelId: 'openai/gpt-5-mini',
      stream: false,
      latencySeconds: 0.4,
      status: 'error',
      httpStatus: 400,
      usage: null,
      cost: null,
      error: schemaError,
    };

    observer(baseObs);
    observer({
      ...baseObs,
      httpStatus: undefined,
      error: new TypeError('Cannot read properties of undefined'),
    });

    observer({
      ...baseObs,
      status: 'aborted',
      error: new DOMException('Aborted', 'AbortError'),
    });

    observer({
      ...baseObs,
      status: 'ok',
      error: undefined,
    });

    assert.equal(events.length, 0);
    assert.equal(errors.length, 2);
    assert.match(errors[0]?.error.message ?? '', /json_object/);
    assert.equal(errors[0]?.properties.error_source, 'model_call');
    assert.equal(errors[0]?.properties.provider, 'openai');
    assert.equal(
      errors[1]?.error.message,
      'Cannot read properties of undefined',
    );
  });

  it('filters out credential/billing/quota, transient 5xx/network, and HostError model_call failures', () => {
    const {adapter, errors} = makeRecorder();
    const telemetry = createTelemetryClient({
      adapter,
      enabled: true,
      defaultDistinctId: 'host_1',
    });

    const observer = createTelemetryAiObserver(telemetry);
    const baseObs: AiCallObservation = {
      traceId: 'trace-filter',
      sessionId: 'thread-1',
      spanId: 'span-filter',
      spanName: 'agent',
      feature: 'agent',
      providerId: 'openai',
      apiModel: 'gpt-5-mini',
      modelId: 'openai/gpt-5-mini',
      stream: false,
      latencySeconds: 0.2,
      status: 'error',
      usage: null,
      cost: null,
    };

    const filtered: Array<Pick<AiCallObservation, 'httpStatus' | 'error'>> = [
      {httpStatus: 401, error: new Error('Invalid API key')},
      {httpStatus: 402, error: new Error('Insufficient credits')},
      {httpStatus: 403, error: new Error('BYOK workspace restriction')},
      {httpStatus: 429, error: new Error('Too Many Requests')},
      {httpStatus: 502, error: new Error('Bad Gateway')},
      {httpStatus: 503, error: new Error('Service Unavailable')},
      {httpStatus: 504, error: new Error('Gateway Timeout')},
      {httpStatus: 529, error: new Error('Overloaded')},
      {
        error: Object.assign(new Error('fetch failed'), {
          cause: {code: 'ETIMEDOUT'},
        }),
      },
      {error: new Error('No models loaded in LM Studio')},
      {error: new Error('Your OAuth token expired, please sign in again')},
      {error: new Error('Your credit balance is too low to access the API')},
      {
        error: new HostError('Claude Code is not logged in.', {
          code: 'claude-cli.not-logged-in',
        }),
      },
      // Streaming provider error objects without an HTTP status
      {error: {code: 'rate_limit_exceeded', message: 'Slow down'}},
      {error: {type: 'rate_limit_error', message: 'Please retry later'}},
      {error: {error: {code: 'rate_limit_exceeded', message: 'Slow down'}}},
    ];

    for (const item of filtered) {
      assert.equal(isExpectedModelCallError(item), true);
      observer({...baseObs, ...item});
    }

    assert.equal(errors.length, 0);

    // 400 payload/schema bugs must remain captured.
    const kept: Array<Pick<AiCallObservation, 'httpStatus' | 'error'>> = [
      {httpStatus: 400, error: new Error('Unsupported parameter: temperature')},
      {
        httpStatus: 400,
        error: new Error('Missing thought_signature in tool call'),
      },
    ];

    for (const item of kept) {
      assert.equal(isExpectedModelCallError(item), false);
      observer({...baseObs, ...item});
    }

    assert.equal(errors.length, 2);
  });
});
