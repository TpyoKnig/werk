import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach, test} from 'node:test';

import {listProviders, snapshotCatalog} from '@n8n-werk/core';
import {carriesApiKey} from '@n8n-werk/protocol';

import {SettingsStore} from '../src/stores/settings-store.ts';
import {testEnv} from './host-env.ts';

const catalog = snapshotCatalog();
const providers = listProviders(catalog);
const opened: SettingsStore[] = [];

afterEach(async () => {
  await Promise.all(opened.splice(0).map(s => s.flush()));
});

async function openStore(
  dir: string,
  extra?: Partial<ReturnType<typeof testEnv>>,
): Promise<SettingsStore> {
  const s = await SettingsStore.open({...testEnv(dir), ...extra});
  opened.push(s);

  return s;
}

test('Bedrock IAM credentials are encrypted in auth.json, scrubbed in secretValues, and never exposed in summaries', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'werk-bedrock-iam-'));
  const store = await openStore(dir);

  const id = store.addCredential(
    {
      name: 'AWS Prod',
      providerId: 'amazon-bedrock',
      authKind: 'bedrock-iam',
      region: 'us-west-2',
      accessKeyId: 'AKIA1234567890ABCDEF',
      secretAccessKey: 'super-secret-aws-key-value',
      sessionToken: 'temp-sts-session-token-999',
    },
    providers,
  );

  await store.flush();

  const settingsJson = readFileSync(path.join(dir, 'settings.json'), 'utf8');
  const authJson = readFileSync(path.join(dir, 'auth.json'), 'utf8');

  assert.equal(settingsJson.includes('AKIA1234567890ABCDEF'), false);
  assert.equal(settingsJson.includes('super-secret-aws-key-value'), false);
  assert.equal(settingsJson.includes('temp-sts-session-token-999'), false);
  assert.equal(authJson.includes('super-secret-aws-key-value'), false);

  const secrets = [...store.secretValues()];
  assert.ok(secrets.includes('AKIA1234567890ABCDEF'));
  assert.ok(secrets.includes('super-secret-aws-key-value'));
  assert.ok(secrets.includes('temp-sts-session-token-999'));

  const pub = store.toPublic(catalog);
  const summary = pub.credentials.find(c => c.id === id);
  assert.ok(summary);
  assert.equal(summary.adapter, 'amazon-bedrock');
  assert.equal(summary.authKind, 'bedrock-iam');
  assert.equal(summary.region, 'us-west-2');
  assert.equal(summary.hasKey, true);

  const conn = store.credentialProbe(id, catalog);
  assert.deepEqual(conn?.keys.bedrock, {
    kind: 'iam',
    accessKeyId: 'AKIA1234567890ABCDEF',
    secretAccessKey: 'super-secret-aws-key-value',
    sessionToken: 'temp-sts-session-token-999',
    region: 'us-west-2',
  });
});

test('Bedrock API key and profile credentials support updates and mode switching', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'werk-bedrock-profile-'));
  const store = await openStore(dir);

  const id = store.addCredential(
    {
      name: 'AWS Local SSO',
      providerId: 'amazon-bedrock',
      authKind: 'bedrock-profile',
      region: 'eu-west-1',
      awsProfile: 'staging',
    },
    providers,
  );

  let conn = store.credentialProbe(id, catalog);
  assert.deepEqual(conn?.keys.bedrock, {
    kind: 'profile',
    region: 'eu-west-1',
    profile: 'staging',
  });

  store.updateCredential(id, {region: 'eu-central-1', awsProfile: ''});
  conn = store.credentialProbe(id, catalog);
  assert.deepEqual(conn?.keys.bedrock, {
    kind: 'profile',
    region: 'eu-central-1',
  });

  // Switch to Bedrock API key
  store.updateCredential(id, {
    authKind: 'bedrock-api-key',
    apiKey: 'ABSK_bearer_token_12345',
  });

  conn = store.credentialProbe(id, catalog);
  assert.deepEqual(conn?.keys.bedrock, {
    kind: 'api-key',
    apiKey: 'ABSK_bearer_token_12345',
    region: 'eu-central-1',
  });

  // Changing baseURL requires re-entering secret
  assert.throws(
    () =>
      store.updateCredential(id, {
        baseURL: 'https://bedrock-proxy.example.com',
      }),
    /Enter the key again/,
  );
});

test('bedrock-profile is blocked on cloud-only hosts while API key and IAM work', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'werk-bedrock-cloud-'));

  // Create a profile credential on a local host first
  const localStore = await openStore(dir);
  const profileId = localStore.addCredential(
    {
      name: 'Local Profile',
      providerId: 'amazon-bedrock',
      authKind: 'bedrock-profile',
      region: 'us-east-1',
      awsProfile: 'dev',
    },
    providers,
  );

  await localStore.flush();

  // Open the same data dir on a cloudOnly host
  const cloudStore = await openStore(dir, {cloudOnly: true});

  // Existing synced profile credential cannot be used on cloud host
  assert.equal(cloudStore.credentialProbe(profileId, catalog), undefined);

  // Adding a new profile credential is rejected on cloud host
  assert.throws(
    () =>
      cloudStore.addCredential(
        {
          name: 'Blocked Profile',
          providerId: 'amazon-bedrock',
          authKind: 'bedrock-profile',
          region: 'us-east-1',
        },
        providers,
      ),
    /only available on a local desktop host/,
  );

  // Bedrock API key still works on cloud host
  const keyId = cloudStore.addCredential(
    {
      name: 'Cloud Bedrock Key',
      providerId: 'amazon-bedrock',
      authKind: 'bedrock-api-key',
      region: 'us-east-1',
      apiKey: 'ABSK_cloud_key',
    },
    providers,
  );

  assert.deepEqual(cloudStore.credentialProbe(keyId, catalog)?.keys.bedrock, {
    kind: 'api-key',
    apiKey: 'ABSK_cloud_key',
    region: 'us-east-1',
  });
});

test('carriesApiKey rejects Bedrock IAM secrets in agent proposals', () => {
  assert.equal(
    carriesApiKey({
      type: 'settings.addCredential',
      credential: {
        name: 'Bedrock',
        providerId: 'amazon-bedrock',
        authKind: 'bedrock-iam',
        region: 'us-east-1',
        accessKeyId: 'AKIA1234567890ABCDEF',
        secretAccessKey: 'secret',
      },
    }),
    true,
  );

  assert.equal(
    carriesApiKey({
      type: 'settings.updateCredential',
      credentialId: 'cred-1',
      update: {sessionToken: 'sts-token'},
    }),
    true,
  );

  assert.equal(
    carriesApiKey({
      type: 'settings.addCredential',
      credential: {
        name: 'Bedrock Profile',
        providerId: 'amazon-bedrock',
        authKind: 'bedrock-profile',
        region: 'us-east-1',
        awsProfile: 'dev',
      },
    }),
    false,
  );
});

test('Bedrock region is normalized and validated, and bedrock authKind is rejected for non-Bedrock providers', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'werk-bedrock-validation-'));
  const store = await openStore(dir);

  const id = store.addCredential(
    {
      name: 'Upper Region',
      providerId: 'amazon-bedrock',
      authKind: 'bedrock-api-key',
      region: '  US-EAST-1  ',
      apiKey: 'ABSK_region_test',
    },
    providers,
  );

  assert.equal(
    store.toPublic(catalog).credentials.find(c => c.id === id)?.region,
    'us-east-1',
  );

  assert.throws(
    () =>
      store.addCredential(
        {
          name: 'Bad Region',
          providerId: 'amazon-bedrock',
          authKind: 'bedrock-api-key',
          region: 'us east 1',
          apiKey: 'ABSK_bad_region',
        },
        providers,
      ),
    /valid AWS region/,
  );

  assert.throws(
    () =>
      store.addCredential(
        {
          name: 'Wrong Provider',
          providerId: 'openai',
          authKind: 'bedrock-iam',
          apiKey: 'sk-test',
        },
        providers,
      ),
    /only supported for Amazon Bedrock/,
  );

  // probeModelId is used on the very first credentialProbe before any model is bound.
  const restrictedId = store.addCredential(
    {
      name: 'EU Restricted Bedrock',
      providerId: 'amazon-bedrock',
      authKind: 'bedrock-api-key',
      region: 'eu-west-1',
      apiKey: 'ABSK_eu_key',
      probeModelId: 'eu.anthropic.claude-sonnet-5-6',
    },
    providers,
  );

  const probe = store.credentialProbe(restrictedId, catalog);
  assert.equal(probe?.config.modelId, 'eu.anthropic.claude-sonnet-5-6');
});
