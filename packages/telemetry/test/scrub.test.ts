import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {scrubError, scrubProperties, scrubString} from '../src/scrub.ts';

describe('telemetry scrubbing', () => {
  it('strips local home directory paths across platforms', () => {
    assert.equal(
      scrubString('ENOENT: open /Users/alice/dev/secret-repo/file.ts'),
      'ENOENT: open <home>/dev/secret-repo/file.ts',
    );

    assert.equal(
      scrubString('Failed at /home/bob/work/app.ts:42'),
      'Failed at <home>/work/app.ts:42',
    );

    assert.equal(
      scrubString('Read C:\\Users\\carol\\proj\\index.ts'),
      'Read <home>\\proj\\index.ts',
    );
  });

  it('redacts secret tokens and bearer headers', () => {
    assert.equal(
      scrubString('Auth failed with Bearer eyJhbGciOiJIUzI1NiJ9.abcdef'),
      'Auth failed with Bearer <redacted>',
    );

    assert.equal(
      scrubString('Key sk-ant-api03-1234567890abcdef rejected'),
      'Key <redacted> rejected',
    );

    assert.equal(
      scrubString('Token ghp_1234567890abcdef1234567890 failed'),
      'Token <redacted> failed',
    );

    assert.equal(
      scrubString('AWS AKIAIOSFODNN7EXAMPLE failed'),
      'AWS <redacted> failed',
    );

    assert.equal(
      scrubString('Stripe rk_live_1234567890abcdefghijklmn failed'),
      'Stripe <redacted> failed',
    );

    assert.equal(
      scrubString(
        'JWT eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U expired',
      ),
      'JWT <redacted> expired',
    );

    assert.equal(
      scrubString('Connect postgres://admin:SuperSecret99@db.corp.local/prod'),
      'Connect postgres://<redacted>@db.corp.local/prod',
    );

    assert.equal(
      scrubString('Connect redis://:longsecretvalue@127.0.0.1:6379'),
      'Connect redis://<redacted>@127.0.0.1:6379',
    );

    assert.equal(
      scrubString(
        'Env AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      ),
      'Env AWS_SECRET_ACCESS_KEY=<redacted>',
    );

    assert.equal(
      scrubString(
        '{"accessToken":"abcdefghijklmnop","clientSecret":"zyxwvutsrqponm"}',
      ),
      '{"accessToken":"<redacted>","clientSecret":"<redacted>"}',
    );

    assert.equal(
      scrubString('password="correct horse battery staple"'),
      'password="<redacted>"',
    );

    assert.equal(
      scrubString('password="abcdefghijkl,moresecret"'),
      'password="<redacted>"',
    );

    assert.equal(
      scrubString('?client_id=abc&client_secret=abcdefghijklmnopqr'),
      '?client_id=abc&client_secret=<redacted>',
    );

    assert.equal(
      scrubString('message="failed with token=abcdefghijklmnopqr"'),
      'message="failed with token=<redacted>"',
    );

    assert.equal(
      scrubString('+https://alice:secretpw@example.org'),
      '+https://<redacted>@example.org',
    );

    assert.equal(
      scrubString(
        '{"dbPassword":"abcdefghijklmnop","githubToken":"abcdefghijklmnop","privateKey":"abcdefghijklmnop"}',
      ),
      '{"dbPassword":"<redacted>","githubToken":"<redacted>","privateKey":"<redacted>"}',
    );

    assert.equal(
      scrubString(
        'private_key=abcdefghijklmnop signing_key=abcdefghijklmnop passphrase="correct horse battery staple"',
      ),
      'private_key=<redacted> signing_key=<redacted> passphrase="<redacted>"',
    );

    assert.equal(
      scrubString('N8N_EXTERNAL_STORAGE_S3_ACCESS_SECRET=abcdefghijklmnop'),
      'N8N_EXTERNAL_STORAGE_S3_ACCESS_SECRET=<redacted>',
    );

    assert.equal(
      scrubString(
        '{"clientKey":"abcdefghijklmnop","sessionKey":"abcdefghijklmnop","refreshKey":"abcdefghijklmnop"}',
      ),
      '{"clientKey":"<redacted>","sessionKey":"<redacted>","refreshKey":"<redacted>"}',
    );

    assert.equal(
      scrubString('password_reset_url=https://example.org/reset'),
      'password_reset_url=https://example.org/reset',
    );

    const longHyphenated = 'token-'.repeat(10_000);
    let fastest = Infinity;

    // A busy machine can hold up any one run.
    for (let i = 0; i < 5 && fastest >= 200; i++) {
      const start = performance.now();
      assert.equal(scrubString(longHyphenated), longHyphenated);
      fastest = Math.min(fastest, performance.now() - start);
    }

    assert.ok(
      fastest < 200,
      'scrubString should stay linear on long hyphenated text',
    );

    const pem = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEA7V5k9zEXAMPLEPRIVATEKEYBODYLINE1234567890abcdef',
      '-----END RSA PRIVATE KEY-----',
    ].join('\n');

    assert.equal(scrubString(`Key:\n${pem}\ndone`), 'Key:\n<redacted>\ndone');

    const truncatedPem = [
      '-----BEGIN ENCRYPTED PRIVATE KEY-----',
      'MIIFLTBXBgkqhkiG9w0BBQ0wSjApBgkqhkiG9w0BBQwwHAQI1234567890abcdef',
    ].join('\n');

    assert.equal(scrubString(truncatedPem), '<redacted>');
  });

  it('drops forbidden property keys and scrubs remaining strings', () => {
    const result = scrubProperties({
      provider: 'anthropic',
      prompt: 'write a secret exploit',
      apiKey: 'sk-1234567890abcdef123456',
      cwd: '/Users/alice/private',
      note: 'at /Users/alice/app.ts',
      duration_ms: 120,
    });

    assert.deepEqual(result, {
      provider: 'anthropic',
      note: 'at <home>/app.ts',
      duration_ms: 120,
    });
  });

  it('scrubs Error message and stack without mutating the original error', () => {
    const original = new Error(
      'Failed reading /Users/alice/.env with sk-1234567890abcdefghij',
    );

    original.stack =
      'Error: Failed reading /Users/alice/.env\n    at /Users/alice/repo/src/index.ts:10:5';

    const safe = scrubError(original);
    assert.equal(safe.message, 'Failed reading <home>/.env with <redacted>');
    assert.ok(safe.stack?.includes('<home>/repo/src/index.ts:10:5'));
    assert.ok(original.message.includes('/Users/alice/.env'));
  });

  it('recursively scrubs nested objects and arrays such as PostHog $exception_list', () => {
    const result = scrubProperties({
      $exception_list: [
        {
          type: 'Error',
          value:
            'Request failed at /Users/riqwan/dev/app.ts with Bearer supersecrettoken123456',
          prompt: 'should be stripped',
          stacktrace: {
            frames: [
              {
                filename:
                  'file:///Users/riqwan/dev/rokura/apps/desktop/index.ts',
                abs_path: '/home/ubuntu/secret/key.ts',
                apiKey: 'sk-ant-api03-1234567890abcdef',
              },
            ],
          },
        },
      ],
    });

    const list = result.$exception_list as Array<Record<string, unknown>>;
    assert.equal(list.length, 1);
    assert.equal(
      list[0]?.value,
      'Request failed at <home>/dev/app.ts with Bearer <redacted>',
    );

    assert.equal('prompt' in (list[0] ?? {}), false);

    const stacktrace = list[0]?.stacktrace as {
      frames: Array<Record<string, unknown>>;
    };

    assert.equal(
      stacktrace.frames[0]?.filename,
      'file://<home>/dev/rokura/apps/desktop/index.ts',
    );

    assert.equal(stacktrace.frames[0]?.abs_path, '<home>/secret/key.ts');
    assert.equal('apiKey' in (stacktrace.frames[0] ?? {}), false);
  });

  it('redacts email addresses in strings and errors', () => {
    assert.equal(
      scrubString('Auth failed for alice.smith+test@example.com on login'),
      'Auth failed for <email> on login',
    );

    const safe = scrubError(new Error('Invalid token for bob@company.co.uk'));
    assert.equal(safe.message, 'Invalid token for <email>');

    assert.equal(
      scrubString(`${'-'.repeat(64)}alice@example.com`),
      `${'-'.repeat(64)}<email>`,
    );
  });

  it('drops PII, person-property, and GeoIP keys', () => {
    const result = scrubProperties({
      provider: 'google',
      email: 'alice@example.com',
      name: 'Alice Smith',
      username: 'alice',
      phone: '+1-555-0100',
      ip: '203.0.113.1',
      ip_address: '203.0.113.2',
      $ip: '203.0.113.3',
      $set: {email: 'alice@example.com'},
      $set_once: {name: 'Alice'},
      $geoip_country_code: 'DE',
      $geoip_city_name: 'Berlin',
      tool_name: 'read_file',
    });

    assert.deepEqual(result, {
      provider: 'google',
      tool_name: 'read_file',
    });
  });

  it('handles circular references safely without throwing', () => {
    const circular: Record<string, unknown> = {
      note: 'at /Users/alice/app.ts',
    };

    circular.self = circular;

    const result = scrubProperties(circular);
    assert.equal(result.note, 'at <home>/app.ts');
    assert.equal(result.self, undefined);
  });
});
