import assert from 'node:assert/strict';
import {test} from 'node:test';

import {machineEnv} from '../src/env.ts';

test('machineEnv preserves Windows essential env vars regardless of casing and strips secrets', () => {
  const env = machineEnv({
    Path: 'C:\\Windows\\System32',
    SystemRoot: 'C:\\Windows',
    ComSpec: 'C:\\Windows\\System32\\cmd.exe',
    USERPROFILE: 'C:\\Users\\Alice',
    APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
    TEMP: 'C:\\Users\\Alice\\AppData\\Local\\Temp',
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    ANTHROPIC_API_KEY: 'sk-ant-secret',
    DATABASE_URL: 'postgres://secret',
  });

  assert.equal(env.Path, 'C:\\Windows\\System32');
  assert.equal(env.SystemRoot, 'C:\\Windows');
  assert.equal(env.ComSpec, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(env.USERPROFILE, 'C:\\Users\\Alice');
  assert.equal(env.APPDATA, 'C:\\Users\\Alice\\AppData\\Roaming');
  assert.equal(env.LOCALAPPDATA, 'C:\\Users\\Alice\\AppData\\Local');
  assert.equal(env.TEMP, 'C:\\Users\\Alice\\AppData\\Local\\Temp');
  assert.equal(env.PATHEXT, '.COM;.EXE;.BAT;.CMD');
  assert.equal('ANTHROPIC_API_KEY' in env, false);
  assert.equal('DATABASE_URL' in env, false);
});
