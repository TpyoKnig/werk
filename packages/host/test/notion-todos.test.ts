import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {McpService} from '@n8n-werk/mcp';
import type {TodoSourceConfig} from '@n8n-werk/protocol/host-api/todos';

import {TODO_ADAPTERS} from '../src/todos/adapters';

const ME = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const DB = 'https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SOURCE = 'collection://bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function pageUrl(n: number) {
  return `https://www.notion.so/Row-${String(n).repeat(32)}`;
}

const SEARCH = {
  type: 'workspace_search',
  results: [
    {
      id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      title: 'Tasks',
      url: DB,
      type: 'database',
    },
    {
      id: 'cccccccccccccccccccccccccccccccc',
      title: 'Notes about task planning',
      url: 'https://www.notion.so/cccccccccccccccccccccccccccccccc',
      type: 'page',
    },
    {
      id: '33333333333333333333333333333333',
      title: 'Assigned row',
      url: pageUrl(3),
      type: 'page',
    },
  ],
};

// notion-fetch returns Notion-flavoured text with the data source's schema in JSON.
const DATABASE_FETCH = {
  metadata: {type: 'database'},
  title: 'Tasks',
  url: DB,
  text: [
    `<database url="${DB}">`,
    `<data-source url="${SOURCE}">`,
    '<data-source-state>',
    JSON.stringify({
      name: 'Tasks',
      schema: {
        Name: {type: 'title'},
        Assignee: {type: 'person'},
        Status: {type: 'status'},
        'Created by': {type: 'created_by'},
        Notes: {type: 'text'},
      },
    }),
    '</data-source-state>',
    '</data-source>',
    '</database>',
  ].join('\n'),
};

const ROWS = {
  has_more: false,
  results: [
    {
      url: pageUrl(1),
      Name: 'Mine in progress',
      Assignee: `["user://${ME}"]`,
      Status: 'In progress',
    },
    {
      url: pageUrl(2),
      Name: 'Someone else',
      Assignee: `["user://${OTHER}"]`,
      Status: 'Not started',
      'Created by': `["user://${ME}"]`,
      Notes: `Ask user://${ME} later`,
    },
    {
      url: pageUrl(3),
      Name: 'Mine done',
      Assignee: [`user://${ME}`, `user://${OTHER}`],
      Status: 'Done',
    },
    {
      url: pageUrl(4),
      Name: 'Mine blocked',
      Assignee: `["user://${ME}"]`,
      Status: 'Blocked',
    },
    {
      url: pageUrl(5),
      Name: 'Unassigned',
      Assignee: '[]',
      Status: 'Not started',
    },
  ],
};

interface Reply {
  ok: boolean;
  text: string;
  error?: string;
  needsAuth?: boolean;
}

function fakeMcp(
  replies: Partial<Record<string, (args: Record<string, unknown>) => Reply>>,
  tools = Object.keys(replies),
) {
  const calls: Array<{tool: string; args: Record<string, unknown>}> = [];
  const mcp = {
    server: () => ({
      name: 'notion',
      state: 'connected',
      signedIn: true,
      tools: tools.map(name => ({name})),
    }),
    async callToolRaw(
      _server: string,
      tool: string,
      args: Record<string, unknown>,
    ): Promise<Reply> {
      calls.push({tool, args});
      const reply = replies[tool];

      return reply ? reply(args) : {ok: false, text: '', error: 'no tool'};
    },
  } as unknown as McpService;

  return {mcp, calls};
}

const json = (v: unknown): Reply => ({ok: true, text: JSON.stringify(v)});

const workspace = {
  'notion-get-self': () =>
    json({
      workspace: {id: 'w', name: 'W'},
      user: {id: ME, type: 'person'},
    }),
  'notion-search': () => json(SEARCH),
  'notion-fetch': (args: Record<string, unknown>) =>
    args.id === DB || args.id === 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
      ? json(DATABASE_FETCH)
      : json({metadata: {type: 'page'}, title: 'Page', text: '<page></page>'}),
  'notion-query-data-sources': (args: Record<string, unknown>) =>
    args.data_source_url === SOURCE
      ? json(ROWS)
      : {ok: false, text: '', error: 'unknown data source'},
};

const config: TodoSourceConfig = {
  id: 'notion',
  enabled: true,
  mcpServer: 'notion',
  scope: 'assigned-to-me',
};

describe('notion todo sync', () => {
  it('returns only database rows assigned to the connected user', async () => {
    const {mcp} = fakeMcp(workspace);
    const res = await TODO_ADAPTERS.notion.sync(mcp, config);

    assert.equal(res.connectionState, 'connected');
    assert.equal(res.error, undefined);
    assert.deepEqual(
      res.items.map(i => i.title),
      ['Mine in progress', 'Mine blocked', 'Mine done'],
    );

    assert.deepEqual(
      res.items.map(i => i.externalId),
      ['1'.repeat(32), '4'.repeat(32), '3'.repeat(32)],
    );

    assert.equal(res.items[0]!.url, pageUrl(1));
  });

  it('reads each row’s real status', async () => {
    const {mcp} = fakeMcp(workspace);
    const res = await TODO_ADAPTERS.notion.sync(mcp, config);
    const byTitle = new Map(res.items.map(i => [i.title, i]));

    assert.deepEqual(byTitle.get('Mine in progress')!.remoteStatus, {
      id: 'in-progress',
      label: 'In progress',
      type: 'started',
    });

    assert.equal(byTitle.get('Mine in progress')!.completed, false);
    assert.equal(byTitle.get('Mine done')!.remoteStatus!.id, 'done');
    assert.equal(byTitle.get('Mine done')!.completed, true);
    assert.deepEqual(byTitle.get('Mine blocked')!.remoteStatus, {
      id: 'blocked',
      label: 'Blocked',
      type: 'unstarted',
    });
  });

  it('reads rows without a keyword search and fetches only databases', async () => {
    const {mcp, calls} = fakeMcp(workspace);
    await TODO_ADAPTERS.notion.sync(mcp, config);

    const query = calls.find(c => c.tool === 'notion-query-data-sources');
    assert.equal(query?.args.data_source_url, SOURCE);
    assert.equal(query?.args.mode, 'rows');
    assert.ok(!('query' in (query?.args ?? {})));
    assert.deepEqual(
      calls.filter(c => c.tool === 'notion-fetch').map(c => c.args.id),
      [DB],
    );
  });

  it('fetches untyped search results to find the tasks database', async () => {
    const {mcp} = fakeMcp({
      ...workspace,
      'notion-search': () =>
        json({
          results: SEARCH.results.map(({type: _, ...rest}) => rest),
        }),
    });

    const res = await TODO_ADAPTERS.notion.sync(mcp, config);

    assert.deepEqual(
      res.items.map(i => i.title),
      ['Mine in progress', 'Mine blocked', 'Mine done'],
    );
  });

  it('skips databases without a people property', async () => {
    const {mcp} = fakeMcp({
      ...workspace,
      'notion-fetch': () =>
        json({
          ...DATABASE_FETCH,
          text: DATABASE_FETCH.text.replace('"person"', '"text"'),
        }),
    });

    const res = await TODO_ADAPTERS.notion.sync(mcp, config);

    assert.equal(res.connectionState, 'connected');
    assert.deepEqual(res.items, []);
    assert.match(res.error ?? '', /tasks database/i);
  });

  it('uses notion-get-users when notion-get-self is missing', async () => {
    const {'notion-get-self': _, ...rest} = workspace;
    const {mcp, calls} = fakeMcp({
      ...rest,
      'notion-get-users': () => json({id: ME, type: 'person', name: 'Me'}),
    });

    const res = await TODO_ADAPTERS.notion.sync(mcp, config);

    assert.deepEqual(calls.find(c => c.tool === 'notion-get-users')?.args, {
      user_id: 'self',
    });

    assert.equal(res.items.length, 3);
  });

  it('clears items with a message when the user cannot be resolved', async () => {
    const {mcp, calls} = fakeMcp({
      ...workspace,
      'notion-get-self': () =>
        json({user: {id: 'bot-id', type: 'bot'}, workspace: {id: 'w'}}),
    });

    const res = await TODO_ADAPTERS.notion.sync(mcp, config);

    assert.equal(res.connectionState, 'connected');
    assert.deepEqual(res.items, []);
    assert.match(res.error ?? '', /Notion user/);
    assert.ok(!calls.some(c => c.tool === 'notion-query-data-sources'));
  });

  it('clears items with a message when rows cannot be listed', async () => {
    const {'notion-query-data-sources': _, ...rest} = workspace;
    const {mcp} = fakeMcp(rest);
    const res = await TODO_ADAPTERS.notion.sync(mcp, config);

    assert.equal(res.connectionState, 'connected');
    assert.deepEqual(res.items, []);
    assert.ok(res.error);
  });

  it('reports needs-auth when Notion asks for sign-in', async () => {
    const {mcp} = fakeMcp({
      ...workspace,
      'notion-get-self': () => ({
        ok: false,
        text: '',
        needsAuth: true,
        error: 'sign in',
      }),
    });

    const res = await TODO_ADAPTERS.notion.sync(mcp, config);

    assert.equal(res.connectionState, 'needs-auth');
  });

  it('queries only the data sources a database lists, each with its own schema', async () => {
    const notes = 'collection://dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const projects = 'collection://eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const state = (name: string, schema: Record<string, unknown>) => [
      '<data-source-state>',
      JSON.stringify({name, schema}),
      '</data-source-state>',
    ];

    const text = [
      `<database url="${DB}">`,
      `<data-source url="${SOURCE}">`,
      ...state('Tasks', {
        Name: {type: 'title'},
        Assignee: {type: 'person'},
        Status: {type: 'status'},
        Project: {type: 'relation', data_source_url: projects},
      }),
      '</data-source>',
      `<data-source url="${notes}">`,
      ...state('Notes', {Name: {type: 'title'}, Tags: {type: 'select'}}),
      '</data-source>',
      '</database>',
    ].join('\n');

    const {mcp, calls} = fakeMcp({
      ...workspace,
      'notion-fetch': () => json({...DATABASE_FETCH, text}),
    });

    const res = await TODO_ADAPTERS.notion.sync(mcp, config);

    assert.deepEqual(
      calls
        .filter(c => c.tool === 'notion-query-data-sources')
        .map(c => c.args.data_source_url),
      [SOURCE],
    );

    assert.equal(res.items.length, 3);
  });

  it('reads rows from at most three data sources per sync', async () => {
    const dbs = [1, 2, 3, 4, 5].map(n => ({
      url: `https://www.notion.so/${String(n).repeat(32)}`,
      source: `collection://${String(n).repeat(8)}-0000-4000-8000-000000000000`,
    }));

    const {mcp, calls} = fakeMcp({
      ...workspace,
      'notion-search': () =>
        json({
          results: dbs.map((d, i) => ({
            id: String(i + 1).repeat(32),
            title: `Tasks ${i + 1}`,
            url: d.url,
            type: 'database',
          })),
        }),
      'notion-fetch': args => {
        const db = dbs.find(d => d.url === args.id)!;

        return json({
          ...DATABASE_FETCH,
          text: DATABASE_FETCH.text.replaceAll(SOURCE, db.source),
        });
      },
      'notion-query-data-sources': () => json(ROWS),
    });

    const res = await TODO_ADAPTERS.notion.sync(mcp, config);

    assert.equal(
      calls.filter(c => c.tool === 'notion-query-data-sources').length,
      3,
    );

    assert.equal(res.connectionState, 'connected');
  });

  it('keeps open rows ahead of done ones when the list is capped', async () => {
    const row = (n: number, status: string) => ({
      url: `https://www.notion.so/${n.toString(16).padStart(32, '0')}`,
      Name: `${status} ${n}`,
      Assignee: `["user://${ME}"]`,
      Status: status,
    });

    const results = [
      ...Array.from({length: 60}, (_, i) => row(i + 1, 'Done')),
      ...Array.from({length: 40}, (_, i) => row(i + 61, 'In progress')),
    ];

    const {mcp} = fakeMcp({
      ...workspace,
      'notion-query-data-sources': () => json({has_more: false, results}),
    });

    const res = await TODO_ADAPTERS.notion.sync(mcp, config);

    assert.equal(res.items.length, 50);
    assert.equal(res.items.filter(i => !i.completed).length, 40);
    assert.equal(res.items[0]!.title, 'In progress 61');
  });

  it('keeps a custom search but drops databases from it', async () => {
    const {mcp, calls} = fakeMcp(workspace);
    const res = await TODO_ADAPTERS.notion.sync(mcp, {
      ...config,
      scope: 'roadmap',
    });

    assert.equal(calls[0]!.tool, 'notion-search');
    assert.equal(calls[0]!.args.query, 'roadmap');
    assert.deepEqual(
      res.items.map(i => i.title),
      ['Notes about task planning', 'Assigned row'],
    );
  });
});
