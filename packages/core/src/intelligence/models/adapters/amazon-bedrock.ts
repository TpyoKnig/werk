import {createAmazonBedrock} from '@ai-sdk/amazon-bedrock';
import {fromNodeProviderChain} from '@aws-sdk/credential-providers';

import {DEFAULT_BEDROCK_REGION} from '../bedrock-auth.ts';
import type {Adapter} from './adapter.ts';
import {guardedFetch} from './request-guard.ts';

export const amazonBedrock: Adapter = {
  create: (id, {apiKey, baseURL, headers, bedrock}) => {
    const region = bedrock?.region || DEFAULT_BEDROCK_REGION;

    if (bedrock?.kind === 'iam') {
      return createAmazonBedrock({
        // Pass empty string so @ai-sdk/amazon-bedrock does not silently fall back
        // to an unrelated AWS_BEARER_TOKEN_BEDROCK environment variable.
        apiKey: '',
        region,
        accessKeyId: bedrock.accessKeyId,
        secretAccessKey: bedrock.secretAccessKey,
        ...(bedrock.sessionToken ? {sessionToken: bedrock.sessionToken} : {}),
        baseURL,
        headers,
        fetch: guardedFetch,
      })(id);
    }

    if (bedrock?.kind === 'profile') {
      return createAmazonBedrock({
        apiKey: '',
        region,
        credentialProvider: fromNodeProviderChain(
          bedrock.profile ? {profile: bedrock.profile} : {},
        ),
        baseURL,
        headers,
        fetch: guardedFetch,
      })(id);
    }

    const token = bedrock?.kind === 'api-key' ? bedrock.apiKey : apiKey;

    return createAmazonBedrock({
      apiKey: token,
      region,
      baseURL,
      headers,
      fetch: guardedFetch,
    })(id);
  },
};
