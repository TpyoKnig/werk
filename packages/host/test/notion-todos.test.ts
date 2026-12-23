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
  {idle = false} = {},
) {
  const calls: Array<{tool: string; args: Record<string, unknown>}> = [];
  // Like McpService, an idle server lists no tools until a call starts it.
  const started = () => !idle || calls.length > 0;
  const mcp = {
    server: () => ({
      name: 'notion',
      state: started() ? 'connected' : 'idle',
      signedIn: true,
      tools: started() ? tools.map(name => ({name})) : [],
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

/** The page and properties of each status write, in order. */
function updates(calls: Array<{tool: string; args: Record<string, unknown>}>) {
  return calls
    .filter(c => c.tool === 'notion-update-page')
    .map(c => c.args.data as {page_id: string; properties: unknown});
}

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
      : json({
          metadata: {type: 'page'},
          title: 'Page',
          text: '<page></page>',
        }),
  'notion-query-data-sources': (args: Record<string, unknown>) =>
    args.data_source_url === SOURCE
      ? json(ROWS)
      : {ok: false, text: '', error: 'unknown data source'},
};

type Props = Record<string, string | Record<string, unknown>>;

/** A tasks data source with a title, an Assignee and the given property types or schemas. */
function tasksSource(props: Props) {
  return [
    `<data-source url="${SOURCE}">`,
    '<data-source-state>',
    JSON.stringify({
      name: 'Tasks',
      schema: Object.fromEntries(
        Object.entries({Name: 'title', Assignee: 'person', ...props}).map(
          ([k, type]) => [k, typeof type === 'string' ? {type} : type],
        ),
      ),
    }),
    '</data-source-state>',
    '</data-source>',
  ].join('\n');
}

const config: TodoSourceConfig = {
  id: 'notion',
  enabled: true,
  mcpServer: 'notion',
  scope: 'assigned-to-me',
};

/** Syncs one tasks source with the given property types and rows. */
async function syncSource(
  props: Props,
  results: Array<Record<string, unknown>>,
) {
  const {mcp, calls} = fakeMcp({
    ...workspace,
    'notion-fetch': () => json({...DATABASE_FETCH, text: tasksSource(props)}),
    'notion-query-data-sources': () => json({has_more: false, results}),
    'notion-update-page': () => json({}),
  });

  return {mcp, calls, res: await TODO_ADAPTERS.notion.sync(mcp, config)};
}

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

  it('pages through a source until it finds the user’s rows', async () => {
    const other = (n: number) => ({
      url: `https://www.notion.so/${n.toString(16).padStart(32, '0')}`,
      Name: `Other ${n}`,
      Assignee: `["user://${OTHER}"]`,
      Status: 'Not started',
    });

    const {mcp, calls} = fakeMcp({
      ...workspace,
      'notion-query-data-sources': args =>
        args.start_cursor === 'page-2'
          ? json({...ROWS, has_more: false})
          : json({
              has_more: true,
              next_cursor: 'page-2',
              results: Array.from({length: 100}, (_, i) => other(i + 100)),
            }),
    });

    const res = await TODO_ADAPTERS.notion.sync(mcp, config);
    const queries = calls.filter(c => c.tool === 'notion-query-data-sources');

    assert.equal(queries.length, 2);
    assert.equal(queries[1]!.args.start_cursor, 'page-2');
    assert.equal(res.error, undefined);
    assert.equal(res.items.length, 3);
  });

  it('says so when a source has more rows than one sync reads', async () => {
    const {mcp, calls} = fakeMcp({
      ...workspace,
      'notion-query-data-sources': args =>
        json({
          ...ROWS,
          has_more: true,
          next_cursor: `after-${String(args.start_cursor ?? '0')}`,
        }),
    });

    const res = await TODO_ADAPTERS.notion.sync(mcp, config);

    assert.equal(res.connectionState, 'connected');
    assert.equal(res.items.length, 3);
    assert.match(res.error ?? '', /rows/i);
    assert.ok(
      calls.filter(c => c.tool === 'notion-query-data-sources').length <= 5,
    );
  });

  it('reports a failed user lookup as an error, not an empty list', async () => {
    const {mcp} = fakeMcp({
      ...workspace,
      'notion-get-self': () => ({ok: false, text: '', error: 'rate limited'}),
    });

    const res = await TODO_ADAPTERS.notion.sync(mcp, config);

    assert.equal(res.connectionState, 'error');
    assert.equal(res.error, 'rate limited');
  });

  it('reports a failed fallback lookup as an error when the other found no user', async () => {
    const bot = () => json({user: {id: 'bot-id', type: 'bot'}});
    const fail = () => ({ok: false, text: '', error: 'rate limited'});

    for (const [self, users] of [
      [bot, fail],
      [fail, bot],
    ]) {
      const {mcp} = fakeMcp({
        ...workspace,
        'notion-get-self': self,
        'notion-get-users': users,
      });

      const res = await TODO_ADAPTERS.notion.sync(mcp, config);

      assert.equal(res.connectionState, 'error');
      assert.equal(res.error, 'rate limited');
    }
  });

  it('reports a failed database fetch as an error, or needs-auth', async () => {
    for (const [reply, state] of [
      [{ok: false, text: '', error: 'rate limited'}, 'error'],
      [{ok: false, text: '', error: 'sign in', needsAuth: true}, 'needs-auth'],
    ] as const) {
      const {mcp} = fakeMcp({...workspace, 'notion-fetch': () => reply});
      const res = await TODO_ADAPTERS.notion.sync(mcp, config);

      assert.equal(res.connectionState, state);
      assert.deepEqual(res.items, []);
    }
  });

  it('reports a failed rows query as an error, or needs-auth', async () => {
    for (const [reply, state] of [
      [{ok: false, text: '', error: 'rate limited'}, 'error'],
      [{ok: false, text: '', error: 'sign in', needsAuth: true}, 'needs-auth'],
    ] as const) {
      const {mcp} = fakeMcp({
        ...workspace,
        'notion-query-data-sources': () => reply,
      });

      const res = await TODO_ADAPTERS.notion.sync(mcp, config);

      assert.equal(res.connectionState, state);
      assert.deepEqual(res.items, []);
    }
  });

  it('reports an error when one of several sources fails', async () => {
    const second = 'collection://ffffffff-ffff-4fff-8fff-ffffffffffff';
    const text = DATABASE_FETCH.text.replace(
      '</database>',
      DATABASE_FETCH.text
        .split('\n')
        .slice(1, -1)
        .join('\n')
        .replace(SOURCE, second) + '\n</database>',
    );

    const {mcp} = fakeMcp({
      ...workspace,
      'notion-fetch': () => json({...DATABASE_FETCH, text}),
      'notion-query-data-sources': args =>
        args.data_source_url === SOURCE
          ? json(ROWS)
          : {ok: false, text: '', error: 'timed out'},
    });

    const res = await TODO_ADAPTERS.notion.sync(mcp, config);

    assert.equal(res.connectionState, 'error');
    assert.deepEqual(res.items, []);
  });

  it('checks the assignee property, not every person property', async () => {
    const {mcp} = fakeMcp({
      ...workspace,
      'notion-fetch': () =>
        json({
          ...DATABASE_FETCH,
          text: DATABASE_FETCH.text.replace(
            '"Notes":',
            '"Reviewer":{"type":"person"},"Notes":',
          ),
        }),
      'notion-query-data-sources': () =>
        json({
          has_more: false,
          results: [
            ...ROWS.results,
            {
              url: pageUrl(6),
              Name: 'Reviewing only',
              Assignee: `["user://${OTHER}"]`,
              Reviewer: `["user://${ME}"]`,
              Status: 'Not started',
            },
          ],
        }),
    });

    const res = await TODO_ADAPTERS.notion.sync(mcp, config);

    assert.deepEqual(
      res.items.map(i => i.title),
      ['Mine in progress', 'Mine blocked', 'Mine done'],
    );
  });

  it('uses any person property when none is named like an assignee', async () => {
    const {mcp} = fakeMcp({
      ...workspace,
      'notion-fetch': () =>
        json({
          ...DATABASE_FETCH,
          text: DATABASE_FETCH.text.replace('"Assignee"', '"Who"'),
        }),
      'notion-query-data-sources': () =>
        json({
          has_more: false,
          results: ROWS.results.map(({Assignee, ...r}) => ({
            ...r,
            Who: Assignee,
          })),
        }),
    });

    const res = await TODO_ADAPTERS.notion.sync(mcp, config);

    assert.equal(res.items.length, 3);
  });

  it('reads a done checkbox as status, but not any other checkbox', async () => {
    const row = {
      url: pageUrl(1),
      Name: 'Urgent open task',
      Assignee: `["user://${ME}"]`,
      Priority: 'High',
      Urgent: '__YES__',
      Done: '__NO__',
    };

    const run = (props: Record<string, string>) => syncSource(props, [row]);

    const withDone = await run({
      Priority: 'select',
      Urgent: 'checkbox',
      Done: 'checkbox',
    });

    assert.equal(withDone.res.items[0]!.remoteStatus!.id, 'not-started');
    assert.equal(withDone.res.items[0]!.completed, false);

    const urgentOnly = await run({Priority: 'select', Urgent: 'checkbox'});
    assert.deepEqual(urgentOnly.res.items, []);
    assert.match(urgentOnly.res.error ?? '', /tasks database/i);
    assert.ok(
      !urgentOnly.calls.some(c => c.tool === 'notion-query-data-sources'),
    );
  });

  it('reads rows of a source whose schema is unknown by property name', async () => {
    const {mcp} = fakeMcp({
      ...workspace,
      'notion-fetch': () =>
        json({
          ...DATABASE_FETCH,
          text: `<database url="${DB}">\n<data-source url="${SOURCE}">\n</data-source>\n</database>`,
        }),
      'notion-query-data-sources': () =>
        json({
          has_more: false,
          results: [
            ...ROWS.results,
            {
              url: pageUrl(6),
              Name: 'Reviewing only',
              Reviewer: `["user://${ME}"]`,
              Status: 'Not started',
            },
          ],
        }),
    });

    const res = await TODO_ADAPTERS.notion.sync(mcp, config);

    assert.deepEqual(
      res.items.map(i => [i.title, i.remoteStatus!.label]),
      [
        ['Mine in progress', 'In progress'],
        ['Mine blocked', 'Blocked'],
        ['Mine done', 'Done'],
      ],
    );
  });

  it('ignores a user list from notion-get-users that holds other people', async () => {
    const {'notion-get-self': _, ...rest} = workspace;
    const {mcp} = fakeMcp({
      ...rest,
      'notion-get-users': () =>
        json({
          results: [
            {id: OTHER, type: 'person'},
            {id: ME, type: 'person'},
          ],
        }),
    });

    const res = await TODO_ADAPTERS.notion.sync(mcp, config);

    assert.deepEqual(res.items, []);
    assert.match(res.error ?? '', /Notion user/);
  });

  it('reads the status a custom search result carries', async () => {
    const {mcp} = fakeMcp({
      ...workspace,
      'notion-search': () =>
        json({
          results: [
            {
              id: '4'.repeat(32),
              title: 'Shipped page',
              type: 'page',
              properties: {Status: {name: 'Done'}},
            },
          ],
        }),
    });

    const res = await TODO_ADAPTERS.notion.sync(mcp, {...config, scope: 'x'});

    assert.equal(res.items[0]!.remoteStatus!.id, 'done');
    assert.equal(res.items[0]!.completed, true);
  });

  it('starts an idle server before choosing its tools, so its tasks stay', async () => {
    const {mcp} = fakeMcp(workspace, undefined, {idle: true});
    const res = await TODO_ADAPTERS.notion.sync(mcp, config);

    assert.equal(res.connectionState, 'connected');
    assert.equal(res.error, undefined);
    assert.equal(res.items.length, 3);
  });

  it('writes status to the property it was read from', async () => {
    const mine = `["user://${ME}"]`;
    const stage = await syncSource(
      {Stage: {type: 'select', options: ['In progress', 'Done']}},
      [{url: pageUrl(1), Name: 'Staged', Assignee: mine, Stage: 'In progress'}],
    );

    const staged = stage.res.items[0]!;
    assert.equal(staged.remoteStatus!.id, 'in-progress');
    await TODO_ADAPTERS.notion.update!(stage.mcp, config, staged, {
      statusId: 'done',
    });

    await TODO_ADAPTERS.notion.update!(stage.mcp, config, staged, {
      completed: true,
    });

    assert.deepEqual(
      updates(stage.calls).map(d => [d.page_id, d.properties]),
      [
        ['1'.repeat(32), {Stage: 'Done'}],
        ['1'.repeat(32), {Stage: 'Done'}],
      ],
    );

    const box = await syncSource({Resolved: 'checkbox'}, [
      {url: pageUrl(1), Name: 'Boxed', Assignee: mine, Resolved: '__NO__'},
    ]);

    const boxed = box.res.items[0]!;
    // A checkbox holds only open or done.
    assert.deepEqual(
      boxed.statusOptions!.map(s => s.id),
      ['not-started', 'done'],
    );

    const done = await TODO_ADAPTERS.notion.update!(box.mcp, config, boxed, {
      completed: true,
    });

    const reopened = await TODO_ADAPTERS.notion.update!(
      box.mcp,
      config,
      boxed,
      {completed: false},
    );

    // In progress isn't one of a checkbox's options.
    await assert.rejects(
      TODO_ADAPTERS.notion.update!(box.mcp, config, boxed, {
        statusId: 'in-progress',
      }),
    );

    assert.deepEqual(
      updates(box.calls).map(d => d.properties),
      [{Resolved: '__YES__'}, {Resolved: '__NO__'}],
    );

    assert.deepEqual(
      [done, reopened].map(p => [p?.remoteStatus?.id, p?.completed]),
      [
        ['done', true],
        ['not-started', false],
      ],
    );
  });

  it('reads Incomplete and Not done as open, not complete', async () => {
    const mine = `["user://${ME}"]`;
    const {res} = await syncSource({Status: 'status'}, [
      {url: pageUrl(1), Name: 'Half', Assignee: mine, Status: 'Incomplete'},
      {url: pageUrl(2), Name: 'Later', Assignee: mine, Status: 'Not done'},
    ]);

    assert.deepEqual(
      res.items.map(i => [i.title, i.remoteStatus!.type, i.completed]),
      [
        ['Half', 'unstarted', false],
        ['Later', 'unstarted', false],
      ],
    );

    // Its checked box means open, so it can't be read as the done flag.
    const box = await syncSource({Incomplete: 'checkbox'}, [
      {url: pageUrl(1), Name: 'Half', Assignee: mine, Incomplete: '__YES__'},
    ]);

    assert.deepEqual(box.res.items, []);
    assert.match(box.res.error ?? '', /tasks database/i);
  });

  it('reads a Resolved or Status checkbox as the done flag', async () => {
    const mine = `["user://${ME}"]`;

    for (const name of ['Resolved', 'Status']) {
      const {res} = await syncSource({[name]: 'checkbox'}, [
        {url: pageUrl(1), Name: 'Open', Assignee: mine, [name]: '__NO__'},
        {url: pageUrl(2), Name: 'Closed', Assignee: mine, [name]: '__YES__'},
      ]);

      assert.equal(res.error, undefined);
      assert.deepEqual(
        res.items.map(i => [i.title, i.remoteStatus!.id, i.completed]),
        [
          ['Open', 'not-started', false],
          ['Closed', 'done', true],
        ],
      );
    }
  });

  it('reads Resolved, Closed, Finished and Shipped as done, and Won’t do as canceled', async () => {
    const mine = `["user://${ME}"]`;
    const labels = [
      'Resolved',
      'Closed',
      'Finished',
      'Shipped',
      'Won’t do',
      "Won't do",
      'Unresolved',
    ];

    const {res} = await syncSource(
      {Status: 'status'},
      labels.map((label, i) => ({
        url: pageUrl(i + 1),
        Name: label,
        Assignee: mine,
        Status: label,
      })),
    );

    assert.deepEqual(
      res.items.map(i => [i.title, i.remoteStatus!.type, i.completed]),
      [
        ['Unresolved', 'unstarted', false],
        ['Resolved', 'completed', true],
        ['Closed', 'completed', true],
        ['Finished', 'completed', true],
        ['Shipped', 'completed', true],
        ['Won’t do', 'canceled', true],
        ["Won't do", 'canceled', true],
      ],
    );
  });

  it('offers and writes only the options the schema lists for the status', async () => {
    const mine = `["user://${ME}"]`;
    const {mcp, calls, res} = await syncSource(
      {
        Status: {
          type: 'status',
          options: [
            {id: 'o1', name: 'Not started'},
            {id: 'o2', name: 'In progress'},
            {id: 'o3', name: 'Done'},
            {id: 'o4', name: 'Approved'},
          ],
          // Groups name their options, or list their ids.
          groups: [
            {name: 'To-do', optionNames: ['Not started']},
            {name: 'In progress', optionNames: ['In progress']},
            {name: 'Complete', optionIds: ['o3', 'o4']},
          ],
        },
      },
      [{url: pageUrl(1), Name: 'Review', Assignee: mine, Status: 'Approved'}],
    );

    const item = res.items[0]!;
    // The Complete group makes a label done, whatever it says.
    assert.deepEqual(
      [item.remoteStatus, item.completed],
      [{id: 'approved', label: 'Approved', type: 'completed'}, true],
    );

    assert.deepEqual(
      item.statusOptions!.map(s => [s.id, s.type]),
      [
        ['not-started', 'unstarted'],
        ['in-progress', 'started'],
        ['done', 'completed'],
        ['approved', 'completed'],
      ],
    );

    const reopened = await TODO_ADAPTERS.notion.update!(mcp, config, item, {
      statusId: 'in-progress',
    });

    assert.deepEqual(
      [reopened?.remoteStatus?.id, reopened?.completed],
      ['in-progress', false],
    );

    await TODO_ADAPTERS.notion.update!(mcp, config, item, {completed: true});

    // Blocked isn't one of the property's options, so nothing is written.
    await assert.rejects(
      TODO_ADAPTERS.notion.update!(mcp, config, item, {statusId: 'blocked'}),
    );

    assert.deepEqual(
      updates(calls).map(d => d.properties),
      [{Status: 'In progress'}, {Status: 'Done'}],
    );
  });

  it('offers no status change unless the schema confirms the property and its options', async () => {
    const mine = `["user://${ME}"]`;
    const row = {
      url: pageUrl(1),
      Name: 'Read only',
      Assignee: mine,
      Status: 'In progress',
      'Status notes': 'Waiting on legal',
    };

    // The schema names Status a status but lists none of its options.
    const unlisted = await syncSource(
      {Status: 'status', 'Status notes': 'text'},
      [row],
    );

    // No schema at all: status is read by its exact name, never written.
    const unknown = fakeMcp({
      ...workspace,
      'notion-fetch': () =>
        json({...DATABASE_FETCH, text: `<data-source url="${SOURCE}">`}),
      'notion-query-data-sources': () =>
        json({has_more: false, results: [{...row, Status: undefined}]}),
      'notion-update-page': () => json({}),
    });

    const unknownRes = await TODO_ADAPTERS.notion.sync(unknown.mcp, config);

    // A custom search result carries no schema either.
    const search = fakeMcp({
      ...workspace,
      'notion-search': () =>
        json({
          results: [
            {
              id: '4'.repeat(32),
              title: 'Found page',
              type: 'page',
              properties: {Status: {name: 'In progress'}},
            },
          ],
        }),
      'notion-update-page': () => json({}),
    });

    const searchRes = await TODO_ADAPTERS.notion.sync(search.mcp, {
      ...config,
      scope: 'x',
    });

    const cases = [
      {mcp: unlisted.mcp, calls: unlisted.calls, item: unlisted.res.items[0]!},
      {mcp: unknown.mcp, calls: unknown.calls, item: unknownRes.items[0]!},
      {mcp: search.mcp, calls: search.calls, item: searchRes.items[0]!},
    ];

    assert.deepEqual(
      cases.map(c => [c.item.remoteStatus!.label, c.item.statusOptions]),
      [
        ['In progress', []],
        ['Not started', []],
        ['In progress', []],
      ],
    );

    for (const {mcp, calls, item} of cases) {
      assert.equal(item.statusProperty, undefined);
      await assert.rejects(
        TODO_ADAPTERS.notion.update!(mcp, config, item, {completed: true}),
        /status/i,
      );

      await assert.rejects(
        TODO_ADAPTERS.notion.update!(mcp, config, item, {statusId: 'done'}),
      );

      assert.deepEqual(updates(calls), []);
    }

    // A record cached before the property was kept names none, so it isn't written either.
    const {statusProperty: _, ...cached} = {
      ...unlisted.res.items[0]!,
      statusOptions: undefined,
    };

    await assert.rejects(
      TODO_ADAPTERS.notion.update!(unlisted.mcp, config, cached, {
        statusId: 'done',
      }),
    );

    assert.deepEqual(updates(unlisted.calls), []);
  });

  it('matches done checkbox names exactly', async () => {
    const mine = `["user://${ME}"]`;
    const row = {
      url: pageUrl(1),
      Name: 'Report',
      Assignee: mine,
      'Status update sent': '__YES__',
      Done: '__NO__',
    };

    const {mcp, calls, res} = await syncSource(
      {'Status update sent': 'checkbox', Done: 'checkbox'},
      [row],
    );

    const item = res.items[0]!;
    assert.deepEqual(
      [item.remoteStatus!.id, item.completed, item.statusProperty],
      ['not-started', false, {name: 'Done', checkbox: true}],
    );

    await TODO_ADAPTERS.notion.update!(mcp, config, item, {completed: true});
    assert.deepEqual(
      updates(calls).map(d => d.properties),
      [{Done: '__YES__'}],
    );

    // Only a checkbox that merely mentions a done word: not a tasks database.
    const mention = await syncSource({'Status update sent': 'checkbox'}, [row]);
    assert.deepEqual(mention.res.items, []);
    assert.match(mention.res.error ?? '', /tasks database/i);
  });
});
