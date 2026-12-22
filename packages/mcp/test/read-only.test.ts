import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  type Connection,
  connectionTools,
  readOnlyMcpTool,
} from '../src/manager.ts';

const linear = 'https://mcp.linear.app/mcp';
const notion = 'https://mcp.notion.com/mcp';

function fixture(
  endpoint: string | undefined,
  name: string,
  annotations?: Connection['tools'][number]['annotations'],
) {
  const conn: Connection = {
    server: 'linear',
    hash: 'test',
    state: 'connected',
    endpoint,
    tools: [{name, inputSchema: {type: 'object'}, annotations}],
    ready: Promise.resolve(),
    skills: [],
    skillsExtension: false,
    current: () => conn,
    client: {} as Connection['client'],
  };

  const original = connectionTools(conn)[name];
  assert.ok(original);

  return {conn, original, read: readOnlyMcpTool(original, () => true)};
}

test('only native non-destructive reads or exact official service operations qualify', () => {
  assert.ok(fixture(undefined, 'lookup', {readOnlyHint: true}).read);
  assert.ok(
    !fixture(undefined, 'lookup', {readOnlyHint: true, destructiveHint: true})
      .read,
  );

  assert.ok(!fixture(linear, 'get_issue', {readOnlyHint: false}).read);
  assert.ok(!fixture(linear, 'get_issue', {destructiveHint: true}).read);
  assert.ok(!fixture(undefined, 'get_issue').read);
  assert.ok(!fixture(linear + '/other', 'get_issue').read);
  assert.ok(
    !fixture('https://mcp.notion.com.example/mcp', 'notion-fetch').read,
  );

  assert.ok(!fixture(linear, 'notion-fetch').read);
  assert.ok(!fixture(linear, 'get_anything').read);
  assert.ok(!fixture(notion, 'notion-create-pages').read);
  assert.ok(fixture(notion, 'notion-fetch').read);
  assert.ok(fixture(linear, 'get_issue', {openWorldHint: true}).read);
  const {original, read} = fixture(linear, 'get_issue');
  assert.ok(read);
  assert.equal(read.policy.readOnly, original.policy.readOnly);
  assert.ok(!readOnlyMcpTool({...original}, () => true));
});

test('a stale read cannot follow the server name to a replacement connection', async () => {
  const {conn, read} = fixture(linear, 'get_issue');
  assert.ok(read);
  conn.current = () => ({...conn});
  await assert.rejects(
    async () => read.run({}, {} as Parameters<typeof read.run>[1]),
    /no longer available/,
  );
});
