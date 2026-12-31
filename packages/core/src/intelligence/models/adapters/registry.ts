import type {AdapterId} from '@n8n-werk/protocol';

import type {Adapter} from './adapter.ts';
import {amazonBedrock} from './amazon-bedrock.ts';
import {anthropic} from './anthropic.ts';
import {deepseek} from './deepseek.ts';
import {googleVertex} from './google-vertex.ts';
import {google} from './google.ts';
import {openaiCompatible} from './openai-compatible.ts';
import {openai} from './openai.ts';
import {openrouter} from './openrouter.ts';

export const adapters: Record<AdapterId, Adapter> = {
  anthropic,
  openai,
  google,
  'google-vertex': googleVertex,
  'amazon-bedrock': amazonBedrock,
  'openai-compatible': openaiCompatible,
};

/** Picks the provider-specific adapter when one exists (e.g. OpenRouter's native SDK for `reasoning_details`). */
export function adapterFor(adapterId: AdapterId, providerId?: string): Adapter {
  if (adapterId === 'openai-compatible' && providerId === 'openrouter') {
    return openrouter;
  }

  if (adapterId === 'openai-compatible' && providerId === 'deepseek') {
    return deepseek;
  }

  return adapters[adapterId];
}
