import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {DeviceStore} from '../src/devices';

test('ten wrong pairing codes in a row cancel every live one', t => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-devices-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const warn = t.mock.method(console, 'warn', () => {});
  const devices = new DeviceStore(dir);
  const guess = (times: number) => {
    for (let i = 0; i < times; i++)
      assert.equal(devices.pair('wrong', 'Guess'), undefined);
  };

  // A right code ends the run of wrong ones.
  const first = devices.newPairingCode();
  const second = devices.newPairingCode();
  guess(9);
  assert.ok(devices.pair(first.code, 'Laptop'));
  guess(9);
  assert.ok(devices.pair(second.code, 'Tablet'));

  const third = devices.newPairingCode();
  const fourth = devices.newPairingCode();
  guess(10);
  assert.equal(devices.pair(third.code, 'Late'), undefined);
  assert.equal(devices.pair(fourth.code, 'Later'), undefined);
  assert.equal(warn.mock.callCount(), 1);

  // A new code starts the count again.
  const fifth = devices.newPairingCode();
  guess(9);
  assert.ok(devices.pair(fifth.code, 'Phone'));
});
