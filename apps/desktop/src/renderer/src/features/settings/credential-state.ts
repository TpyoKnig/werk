import type {
  CredentialSummary,
  ModelSummary,
} from '@n8n-werk/protocol/host-api/types';

import type {StatusTone as Tone} from '@/components/status-dot';
import {local} from '@/lib/host';

export function isSubscriptionCredential(c: CredentialSummary): boolean {
  return (
    c.authKind === 'claude-subscription' ||
    c.authKind === 'chatgpt-subscription'
  );
}

export function isClaudeCliConfigCredential(c: CredentialSummary): boolean {
  return c.authKind === 'claude-cli-config';
}

export function subscriptionProviderFor(
  c: CredentialSummary,
): 'anthropic' | 'openai' | null {
  if (c.authKind === 'claude-subscription') return 'anthropic';
  if (c.authKind === 'chatgpt-subscription') return 'openai';

  return null;
}

export function subscriptionLabel(c: CredentialSummary): string | null {
  if (c.authKind === 'claude-subscription') return 'Claude subscription';
  if (c.authKind === 'chatgpt-subscription') return 'ChatGPT subscription';

  return null;
}

/**
 * Short billing/auth badge for a model in pickers when it runs on a subscription
 * or when its provider has multiple credentials (e.g. both subscription and API key).
 */
export function isLocalProviderId(providerId: string): boolean {
  return providerId === 'ollama' || providerId === 'lmstudio';
}

export function isKeylessCredential(c: CredentialSummary): boolean {
  return (
    c.adapter === 'openai-compatible' &&
    Boolean(c.baseURL) &&
    (c.providerId === 'custom' || isLocalProviderId(c.providerId))
  );
}

export function modelAuthBadge(
  model: Pick<ModelSummary, 'credentialId' | 'providerId' | 'isLocal'>,
  credentials: readonly CredentialSummary[],
): string | null {
  if (model.isLocal) return 'Local';
  if (!model.credentialId) return null;
  const cred = credentials.find(c => c.id === model.credentialId);
  if (!cred) return null;

  if (cred.isLocal) return 'Local';
  if (cred.authKind === 'claude-subscription') return 'Claude plan';
  if (cred.authKind === 'claude-cli-config') return 'Claude Code';
  if (cred.authKind === 'chatgpt-subscription') return 'ChatGPT plan';

  const sameProviderCount = credentials.filter(
    c => c.providerId === cred.providerId,
  ).length;

  if (sameProviderCount > 1) {
    if (cred.authKind === 'bedrock-profile') return 'AWS profile';
    if (cred.authKind === 'bedrock-iam') return 'IAM keys';

    return 'API key';
  }

  return null;
}

/**
 * Group label for a model in pickers so subscription-backed models ("Claude plan", "ChatGPT plan")
 * are visually separated from API-key models ("Anthropic (API key)", "OpenAI (API key)").
 */
export function modelGroupLabel(
  model: Pick<ModelSummary, 'credentialId' | 'providerId' | 'providerName'>,
  credentials?: readonly CredentialSummary[],
): string {
  if (!credentials?.length || !model.credentialId) return model.providerName;
  const cred = credentials.find(c => c.id === model.credentialId);
  if (!cred) return model.providerName;

  if (cred.authKind === 'claude-subscription') return 'Claude plan';
  if (cred.authKind === 'claude-cli-config')
    return 'Claude Code (local config)';
  if (cred.authKind === 'chatgpt-subscription') return 'ChatGPT plan';

  const hasSiblingSubscription = credentials.some(
    c =>
      c.providerId === cred.providerId &&
      (isSubscriptionCredential(c) || isClaudeCliConfigCredential(c)),
  );

  if (hasSiblingSubscription) return `${model.providerName} (API key)`;

  return model.providerName;
}

/**
 * Short auth badge for a credential row in Settings so subscription plans and API keys
 * for the same provider are immediately distinct.
 */
export function credentialAuthBadge(
  cred: CredentialSummary,
  credentials: readonly CredentialSummary[],
): string | null {
  if (cred.isLocal) return 'Local';
  if (cred.authKind === 'claude-subscription') return 'Claude plan';
  if (cred.authKind === 'claude-cli-config') return 'Claude Code';
  if (cred.authKind === 'chatgpt-subscription') return 'ChatGPT plan';

  const hasSiblingSubscription = credentials.some(
    c =>
      c.providerId === cred.providerId &&
      (isSubscriptionCredential(c) || isClaudeCliConfigCredential(c)),
  );

  return hasSiblingSubscription ? 'API key' : null;
}

export function hasCredentialAuth(c: CredentialSummary): boolean {
  return (
    c.hasKey ||
    (c.adapter === 'google-vertex' && Boolean(c.project && c.location)) ||
    (c.adapter === 'amazon-bedrock' &&
      c.authKind === 'bedrock-profile' &&
      Boolean(c.region) &&
      Boolean(local())) ||
    isKeylessCredential(c)
  );
}

/** What a credential's connection check says, in words and as a tone. */
export function credentialStatus(c: CredentialSummary): {
  tone: Tone;
  label: string;
  pulse?: boolean;
} {
  if (!hasCredentialAuth(c)) {
    return {
      tone: 'warn',
      label: isSubscriptionCredential(c)
        ? 'Reconnect required'
        : isClaudeCliConfigCredential(c) ||
            (c.authKind === 'bedrock-profile' && !local())
          ? 'Desktop only'
          : c.adapter === 'google-vertex' || c.adapter === 'amazon-bedrock'
            ? 'Not configured'
            : 'No key',
    };
  }

  switch (c.status) {
    case 'checking':
      return {tone: 'idle', label: 'Checking connection…', pulse: true};
    case 'connected':
      return {tone: 'good', label: 'Connected'};
    case 'error':
      return {tone: 'bad', label: c.statusMessage ?? 'Connection failed'};
    default:
      return {tone: 'idle', label: 'Not checked yet'};
  }
}
