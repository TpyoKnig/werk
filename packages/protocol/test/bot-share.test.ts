import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  BOT_SHARE_FORMAT,
  LEGACY_BOT_SHARE_FORMAT,
  BOT_SHARE_VERSION,
  botShareFilename,
  exportBotShare,
  formatBotShareJson,
  parseBotShare,
} from '../src/host-api/bot-share.ts';
import type {Bot} from '../src/host-api/bots.ts';

function sampleBot(extra: Record<string, unknown> = {}): Bot {
  return {
    id: 'bot-123',
    projectId: 'proj-bot-123',
    threadId: 'thread-456',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_500_000,
    name: 'Mira',
    job: 'Keep my calendar sane and brief me each morning.',
    face: 'lagoon',
    shape: 'cushion',
    icon: {glyph: 'sparkles', color: 'teal', background: true},
    mcpServers: ['linear', 'slack', 'linear'],
    access: {
      linear: 'ask',
      slack: 'read',
      browser: 'auto',
      staleApp: 'auto',
    },
    folders: ['/Users/alice/secret-repo'],
    rules: [
      {
        decision: 'allow',
        match: {kind: 'exec', command: 'git status'},
      },
    ],
    policy: 'yolo',
    model: 'anthropic/claude-sonnet-4-5',
    canCreateBots: true,
    routines: [
      {
        id: 'rtn-1',
        prompt: 'Brief me on today.',
        schedule: {kind: 'weekdays', time: '09:00'},
        enabled: true,
        nextRunAt: 1_700_100_000_000,
        lastRunAt: 1_700_050_000_000,
      },
    ],
    triggers: [
      {
        id: 'trg-1',
        when: {
          source: 'loop',
          event: 'thread.finished',
          match: {
            status: ['failed'],
            project: ['local-proj-id-999'],
          },
        },
        prompt: 'Summarize why the thread failed.',
        enabled: true,
        gather: 15,
        lastFiredAt: 1_700_060_000_000,
        fired: 4,
      },
      {
        id: 'private',
        when: {
          source: 'mcp',
          name: 'linear',
          account: 'local',
          event: 'issue',
          arguments: {team: 'private'},
        },
        prompt: 'Report.',
        enabled: true,
        lastFiredAt: null,
        fired: 0,
      },
      {
        id: 'trg-2',
        when: {
          source: 'loop',
          event: 'thread.created',
          match: {project: ['local-proj-id-999']},
        },
        prompt: 'Check Linear for an issue.',
        enabled: false,
        lastFiredAt: null,
        fired: 0,
      },
    ],
    ...extra,
  } as Bot;
}

test('exportBotShare strips machine-local, runtime, sensitive, and extra fields', () => {
  const bot = sampleBot({
    parentId: 'bot-parent-1',
    secretToken: 'sk-should-never-appear',
  });

  const doc = exportBotShare(bot);
  assert.ok(doc);
  assert.equal(doc.format, BOT_SHARE_FORMAT);
  assert.equal(doc.version, BOT_SHARE_VERSION);

  const exported = doc.bot as unknown as Record<string, unknown>;

  for (const forbidden of [
    'id',
    'projectId',
    'threadId',
    'createdAt',
    'updatedAt',
    'folders',
    'rules',
    'policy',
    'canCreateBots',
    'parentId',
    'secretToken',
  ]) {
    assert.equal(forbidden in exported, false, `should strip ${forbidden}`);
  }

  assert.deepEqual(doc.bot.mcpServers, ['linear', 'slack']);
  assert.deepEqual(doc.bot.access, {
    linear: 'ask',
    slack: 'read',
    browser: 'auto',
  });

  assert.deepEqual(doc.bot.routines, [
    {
      prompt: 'Brief me on today.',
      schedule: {kind: 'weekdays', time: '09:00'},
      enabled: true,
    },
  ]);

  assert.deepEqual(doc.bot.triggers, [
    {
      when: {
        source: 'loop',
        event: 'thread.finished',
        match: {status: ['failed']},
      },
      prompt: 'Summarize why the thread failed.',
      enabled: true,
      gather: 15,
    },
    {
      when: {
        source: 'loop',
        event: 'thread.created',
      },
      prompt: 'Check Linear for an issue.',
      enabled: false,
    },
  ]);
});

test('export -> parseBotShare round-trip preserves portable config and defaults policy to ask', () => {
  const json = formatBotShareJson(sampleBot());
  assert.ok(json);
  const parsed = parseBotShare(json);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  assert.deepEqual(parsed.warnings, []);
  assert.equal(parsed.bot.policy, 'ask');
  assert.equal(parsed.bot.name, 'Mira');
  assert.equal(
    parsed.bot.job,
    'Keep my calendar sane and brief me each morning.',
  );

  assert.equal(parsed.bot.face, 'lagoon');
  assert.equal(parsed.bot.shape, 'cushion');
  assert.deepEqual(parsed.bot.icon, {
    glyph: 'sparkles',
    color: 'teal',
    background: true,
  });

  assert.deepEqual(parsed.bot.mcpServers, ['linear', 'slack']);
  assert.deepEqual(parsed.bot.access, {
    linear: 'ask',
    slack: 'read',
    browser: 'auto',
  });

  assert.equal(parsed.bot.model, 'anthropic/claude-sonnet-4-5');
  assert.equal(parsed.bot.routines.length, 1);
  assert.equal(parsed.bot.triggers?.length, 2);
  assert.equal(parsed.bot.folders, undefined);
  assert.equal(parsed.bot.rules, undefined);
  assert.equal(parsed.bot.canCreateBots, undefined);
  assert.equal(parsed.bot.parentId, undefined);
  assert.equal(parsed.bot.routines[0]?.id, undefined);
});

test('parseBotShare tolerates future/dev extra fields, unknown face/shape, and unsupported trigger events', () => {
  const futureJson = JSON.stringify({
    format: BOT_SHARE_FORMAT,
    version: BOT_SHARE_VERSION,
    exportedBy: 'dev-build-999',
    bot: {
      name: 'Scout',
      job: 'Watch PRs.',
      face: 'ultraviolet-future',
      shape: 'hexagon-future',
      parentId: 'bot-manager-1',
      policy: 'yolo',
      folders: ['/etc/passwd'],
      canCreateBots: true,
      mcpServers: ['github'],
      routines: [
        {
          id: 'old-id',
          prompt: 'Check PRs',
          schedule: {kind: 'hourly', minute: 30},
          enabled: true,
          futureMeta: true,
        },
      ],
      triggers: [
        {
          when: {source: 'webhook', event: 'github.pr.opened'},
          prompt: 'Review PR',
          enabled: true,
        },
        {
          when: {
            source: 'loop',
            event: 'thread.finished',
            match: {status: ['failed'], project: ['proj-other-machine']},
          },
          prompt: 'Inspect failure',
          enabled: true,
        },
      ],
    },
  });

  const parsed = parseBotShare(futureJson);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  assert.equal(parsed.bot.name, 'Scout');
  assert.equal(parsed.bot.policy, 'ask');
  assert.equal(parsed.bot.face, undefined);
  assert.equal(parsed.bot.shape, undefined);
  assert.equal(parsed.bot.folders, undefined);
  assert.equal(parsed.bot.canCreateBots, undefined);
  assert.equal(parsed.bot.parentId, undefined);
  assert.equal(parsed.bot.routines[0]?.id, undefined);
  assert.deepEqual(parsed.bot.triggers, [
    {
      when: {
        source: 'loop',
        event: 'thread.finished',
        match: {status: ['failed']},
      },
      prompt: 'Inspect failure',
      enabled: true,
    },
  ]);

  assert.ok(parsed.warnings.some(w => w.includes('parentId')));
  assert.ok(parsed.warnings.some(w => w.includes('ultraviolet-future')));
  assert.ok(parsed.warnings.some(w => w.includes('hexagon-future')));
  assert.ok(parsed.warnings.some(w => w.includes('github.pr.opened')));
  assert.ok(parsed.warnings.some(w => w.includes('project filters')));
});

test('parseBotShare rejects malformed JSON, wrong format, unsupported version, and invalid schema', () => {
  const cases: [string, RegExp][] = [
    ['{not valid json', /Invalid JSON/],
    ['[]', /JSON object/],
    [JSON.stringify({format: 'other', version: 1, bot: {name: 'A'}}), /format/],
    [
      JSON.stringify({format: BOT_SHARE_FORMAT, version: 2, bot: {name: 'A'}}),
      /Unsupported bot share version 2/,
    ],
    [
      JSON.stringify({format: BOT_SHARE_FORMAT, version: 1}),
      /missing its "bot"/,
    ],
    [
      JSON.stringify({
        format: BOT_SHARE_FORMAT,
        version: 1,
        bot: {name: '   ', job: 'hi'},
      }),
      /Bot name/,
    ],
    [
      JSON.stringify({
        format: BOT_SHARE_FORMAT,
        version: 1,
        bot: {name: 'A', job: 123},
      }),
      /Bot job/,
    ],
    [
      JSON.stringify({
        format: BOT_SHARE_FORMAT,
        version: 1,
        bot: {name: 'A', job: '', mcpServers: [123]},
      }),
      /mcpServers/,
    ],
    [
      JSON.stringify({
        format: BOT_SHARE_FORMAT,
        version: 1,
        bot: {name: 'A', job: '', access: {github: 'root'}},
      }),
      /Bot access/,
    ],
    [
      JSON.stringify({
        format: BOT_SHARE_FORMAT,
        version: 1,
        bot: {
          name: 'A',
          job: '',
          routines: [
            {
              prompt: '',
              schedule: {kind: 'daily', time: '09:00'},
              enabled: true,
            },
          ],
        },
      }),
      /Routine #1/,
    ],
  ];

  for (const [input, pattern] of cases) {
    const res = parseBotShare(input);
    assert.equal(res.ok, false, `expected failure for ${input}`);

    if (!res.ok) {
      assert.match(res.error, pattern);
    }
  }
});

test('an unsupported stored trigger cannot crash the share dialog', () => {
  assert.equal(
    formatBotShareJson(
      sampleBot({
        triggers: [
          {
            when: {source: 'loop', event: 'removed'},
            prompt: 'Check',
            enabled: true,
          },
        ],
      }),
    ),
    null,
  );
});

test('parseBotShare accepts legacy n8n-loop-bot format for backwards compatibility', () => {
  const legacyJson = JSON.stringify({
    format: LEGACY_BOT_SHARE_FORMAT,
    version: 1,
    bot: {name: 'Legacy Bot', job: 'Helps out.'},
  });

  const parsed = parseBotShare(legacyJson);

  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.bot.name, 'Legacy Bot');
  assert.equal(parsed.bot.job, 'Helps out.');
});

test('botShareFilename slugifies bot names safely', () => {
  assert.equal(botShareFilename('Mira'), 'mira.werkbot.json');
  assert.equal(
    botShareFilename('Chief of Staff (v2)!'),
    'chief-of-staff-v2.werkbot.json',
  );

  assert.equal(botShareFilename('   !!!   '), 'bot.werkbot.json');
});
