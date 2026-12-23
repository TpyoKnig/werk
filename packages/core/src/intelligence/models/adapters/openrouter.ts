import {createOpenRouter} from '@openrouter/ai-sdk-provider';

import type {Adapter} from './adapter.ts';
import {guardedFetch} from './request-guard.ts';

export const openrouter: Adapter = {
  create(id, {apiKey, baseURL, headers, extraBody}) {
    return createOpenRouter({
      apiKey,
      baseURL,
      headers,
      extraBody,
      fetch: guardedFetch,
    })(id);
  },
};
