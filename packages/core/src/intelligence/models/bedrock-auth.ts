import {z} from 'zod';

/** Default AWS region when none is specified for Amazon Bedrock. */
export const DEFAULT_BEDROCK_REGION = 'us-east-1';

const AWS_REGION_RE = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;

/** Validates and normalizes an AWS region string (e.g. `us-east-1`, `eu-west-1`, `us-gov-west-1`). */
export function normalizeBedrockRegion(raw: string | undefined): string {
  const region = (raw?.trim() || DEFAULT_BEDROCK_REGION).toLowerCase();

  if (!AWS_REGION_RE.test(region)) {
    throw new Error('Enter a valid AWS region (e.g. us-east-1, eu-west-1).');
  }

  return region;
}

/**
 * AWS IAM access key payload stored as encrypted JSON in `auth.credentials[id]`
 * for `bedrock-iam` credentials. Never stored in plain text in `settings.json`.
 */
export const bedrockIamAuthSchema = z.object({
  accessKeyId: z.string().min(1),
  secretAccessKey: z.string().min(1),
  sessionToken: z.string().min(1).optional(),
});
export type BedrockIamAuth = z.infer<typeof bedrockIamAuthSchema>;

/** Resolved authentication settings for a single Amazon Bedrock model call. */
export type BedrockAuth =
  | {kind: 'api-key'; apiKey: string; region: string}
  | {
      kind: 'iam';
      accessKeyId: string;
      secretAccessKey: string;
      sessionToken?: string;
      region: string;
    }
  | {kind: 'profile'; region: string; profile?: string};

export function parseBedrockIamAuth(
  raw: string | undefined,
): BedrockIamAuth | undefined {
  if (!raw || !raw.startsWith('{')) return undefined;

  try {
    const parsed = bedrockIamAuthSchema.safeParse(JSON.parse(raw));

    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function serializeBedrockIamAuth(auth: BedrockIamAuth): string {
  const clean: BedrockIamAuth = {
    accessKeyId: auth.accessKeyId.trim(),
    secretAccessKey: auth.secretAccessKey.trim(),
    ...(auth.sessionToken?.trim()
      ? {sessionToken: auth.sessionToken.trim()}
      : {}),
  };

  return JSON.stringify(clean);
}
