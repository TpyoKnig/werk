import assert from 'node:assert/strict';
import {test} from 'node:test';

import {serverCloudProvider} from '../src/env.ts';

test('the local sandbox gives each workspace a folder of its own', () => {
  const provider = serverCloudProvider({sandbox: 'local'}, '/data');
  assert.ok(provider?.forWorkspace);

  assert.notEqual(
    provider.forWorkspace('one').workdir,
    provider.forWorkspace('two').workdir,
  );
});
