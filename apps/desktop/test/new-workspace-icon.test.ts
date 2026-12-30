import assert from 'node:assert/strict';
import test, {mock} from 'node:test';

import type {WorkspaceIcon} from '@n8n-werk/protocol/host-api/types';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

interface NewWorkspaceIcon {
  icon: WorkspaceIcon | null;
  setIcon: (icon: WorkspaceIcon | null) => void;
  iconFor: (clone?: string | null) => Promise<WorkspaceIcon | null>;
}

const suggest = mock.fn<(folder: string) => Promise<string | null>>(
  async () => null,
);

mock.module('@/lib/host', {
  namedExports: {host: {suggestWorkspaceIcon: suggest}},
});

// Loaded through a variable so tsconfig.node.json doesn't pull renderer aliases into its program.
const hookModule =
  '../src/renderer/src/features/workspaces/use-new-workspace-icon.ts';

const LOGO = 'data:image/png;base64,AAAA';

/** The hook as the form has it when Create is clicked, after `picks`, each made in a render of its own. */
async function formWith(
  folder: string | null | undefined,
  ...picks: (WorkspaceIcon | null)[]
) {
  const {useNewWorkspaceIcon} = await import(hookModule);
  let form!: NewWorkspaceIcon;

  function Form() {
    form = useNewWorkspaceIcon(folder);
    if (picks.length > 0) form.setIcon(picks.shift()!);

    return null;
  }

  renderToStaticMarkup(createElement(Form));
  suggest.mock.resetCalls();

  return form;
}

test('a workspace is made with the logo found for it, asked for once', async () => {
  suggest.mock.mockImplementation(async () => LOGO);
  const form = await formWith('/work/app');
  // Nothing random is shown while that isn't known.
  assert.equal(form.icon, null);
  assert.equal((await form.iconFor('/work/app'))?.image, LOGO);
  await form.iconFor();
  assert.deepEqual(
    suggest.mock.calls.map(c => c.arguments),
    [['/work/app']],
  );
});

test('a clone gets the logo that is in it', async () => {
  suggest.mock.mockImplementation(async () => LOGO);
  const form = await formWith(undefined);
  assert.equal(form.icon, null);
  assert.equal((await form.iconFor('/clones/app'))?.image, LOGO);
});

test('with no logo, or none to be had, it is one random icon throughout', async () => {
  for (const answer of [
    async () => null,
    async () => Promise.reject(new Error('gone')),
  ]) {
    suggest.mock.mockImplementation(answer);
    const form = await formWith(undefined);
    const icon = await form.iconFor('/clones/app');
    assert.ok(icon?.glyph);
    assert.equal(icon.image, undefined);
    assert.deepEqual(await form.iconFor(), icon);
  }

  // An empty folder yet to be made, or a repository with no folder here, has nothing to look in.
  const form = await formWith(null);
  assert.ok((await form.iconFor())?.glyph);
  assert.equal(suggest.mock.callCount(), 0);
});

test('what the user picks is used as it is, the default included', async () => {
  suggest.mock.mockImplementation(async () => LOGO);
  const rocket: WorkspaceIcon = {glyph: 'rocket', color: 'blue'};

  for (const pick of [rocket, null]) {
    const form = await formWith('/work/app', pick);
    assert.deepEqual(form.icon, pick);
    assert.deepEqual(await form.iconFor(), pick);
    assert.equal(suggest.mock.callCount(), 0);
  }
});
