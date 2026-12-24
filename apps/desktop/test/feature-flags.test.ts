import assert from 'node:assert/strict';
import {mock, test} from 'node:test';
import {setImmediate as settle} from 'node:timers/promises';

const off = {scriptMode: false, board: false};
let push: (s: {featureFlags: Record<string, boolean>}) => void = () => {};
const host = {
  onSettingsChanged: (listener: typeof push) => {
    push = listener;

    return () => {};
  },
  getSettings: async () => ({featureFlags: off}),
  updateSettings: async ({
    featureFlags,
  }: {
    featureFlags: Record<string, boolean>;
  }) => {
    if ('scriptMode' in featureFlags)
      throw new Error('Script mode stays off here.');

    return {featureFlags: {...off, ...featureFlags}};
  },
};

mock.module('../src/renderer/src/lib/host.ts', {exports: {host}});
// The flags' store is all there is to see: read it without React.
mock.module('react', {
  exports: {
    useCallback: (fn: unknown) => fn,
    useSyncExternalStore: (
      subscribe: (listener: () => void) => void,
      get: () => unknown,
    ) => {
      subscribe(() => {});

      return get();
    },
  },
});

test('a switch the host refuses goes back off, with its reason', async () => {
  // Imported once the mocks are in place, which a static import would run ahead of.
  const {useFeatureFlags: flagsNow} =
    await import('../src/renderer/src/features/feature-flags/feature-flags.ts');
  flagsNow();
  await settle();

  await assert.rejects(flagsNow().set('scriptMode', true), /stays off here/);
  assert.equal(flagsNow().enabled('scriptMode'), false);

  await flagsNow().set('board', true);
  assert.equal(flagsNow().enabled('board'), true);

  // Flipped twice before the host answers: neither was taken, so it stays where the host has it.
  await Promise.all(
    [true, false].map(on =>
      assert.rejects(flagsNow().set('scriptMode', on), /stays off here/),
    ),
  );
  assert.equal(flagsNow().enabled('scriptMode'), false);

  // Turned on elsewhere while this window's refusal is on its way: the host's word stands.
  const refused = flagsNow().set('scriptMode', true);
  push({featureFlags: {...off, scriptMode: true}});
  await assert.rejects(refused, /stays off here/);
  assert.equal(flagsNow().enabled('scriptMode'), true);
});
