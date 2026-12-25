import assert from 'node:assert/strict';
import {test} from 'node:test';

import {serverCloudProvider} from '../src/env.ts';

test('the local sandbox gives each project a folder of its own', () => {
  const provider = serverCloudProvider({sandbox: 'local'}, '/data');
  assert.ok(provider?.forProject);

  assert.notEqual(
    provider.forProject('one').workdir,
    provider.forProject('two').workdir,
  );
});
