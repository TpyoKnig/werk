import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  otherPlaceNotes,
  type OtherPlace,
  placesWorked,
  projectAppTool,
  type ProjectHost,
} from '../../src/control/capabilities/app/project-tool.ts';

test('writes, working folders and cd targets count; reads and relative cds do not', () => {
  assert.deepEqual(
    placesWorked([
      {tool: 'read_file', input: {path: '/elsewhere/a.ts'}},
      {tool: 'search', input: {pattern: 'x', path: '/elsewhere'}},
      {tool: 'edit_file', input: {path: '/other/a.ts'}},
      {tool: 'write_file', input: {path: '~/p/b.ts'}},
      {tool: 'multi_edit', input: {path: 'src/c.ts'}},
      {
        tool: 'run_command',
        input: {
          command: 'cd "/repo/x" && pnpm test; cd src && ls; git -C ~/y status',
          cwd: '/w',
        },
      },
    ]),
    ['/other/a.ts', '~/p/b.ts', 'src/c.ts', '/w', '/repo/x', '~/y'],
  );
});

const rokura: OtherPlace = {
  kind: 'project',
  path: '/Projects/rokura/a.ts',
  name: 'rokura',
  here: 'the Data project',
};

test('the note names the project and the call to offer the move', async () => {
  const source = otherPlaceNotes({
    placeOf: p => (p.startsWith('/Projects/rokura') ? rokura : undefined),
  });

  const note = await source.check({
    moment: 'step',
    calls: [
      {tool: 'edit_file', input: {path: 'here.ts'}},
      {tool: 'edit_file', input: {path: '/Projects/rokura/a.ts'}},
    ],
  });

  assert.ok(note);
  assert.match(note.text, /user's rokura workspace/);
  assert.match(note.text, /werk_workspace/);
  assert.match(
    note.text,
    /Full access no card is shown, so ask the user first/,
  );

  assert.match(note.text, /don't offer again/);
});

test('a worktree points at werk_worktree switch', async () => {
  const source = otherPlaceNotes({
    placeOf: () => ({
      kind: 'worktree',
      path: '/wt/a.ts',
      name: 'the fix-login worktree',
      to: 'fix-login',
      here: 'your main checkout',
    }),
  });

  const note = await source.check({
    moment: 'step',
    calls: [{tool: 'write_file', input: {path: '/wt/a.ts'}}],
  });

  assert.match(note!.text, /werk_worktree.*"switch".*"fix-login"/);
  assert.match(note!.text, /Ask the user first/);
});

test('told once in a thread, whichever place comes up next', async () => {
  const source = otherPlaceNotes({placeOf: () => rokura});
  const calls = [{tool: 'edit_file', input: {path: '/Projects/rokura/a.ts'}}];

  assert.equal(
    await source.check({moment: 'step', calls, last: 'project'}),
    undefined,
  );

  assert.equal(
    await source.check({moment: 'step', calls, last: 'worktree'}),
    undefined,
  );
});

test('nothing when every path is where the thread works', async () => {
  const source = otherPlaceNotes({placeOf: () => undefined});

  assert.equal(
    await source.check({
      moment: 'step',
      calls: [{tool: 'edit_file', input: {path: '/mine/a.ts'}}],
    }),
    undefined,
  );
});

test('projectAppTool proposes create, allows revising name and move, and applies it', async () => {
  const applied: unknown[] = [];
  const host: ProjectHost = {
    show: () => 'Current: Data',
    plan(input) {
      if (input.action === 'create') {
        return {
          action: 'create',
          from: 'Data',
          to: input.name ?? 'app',
          folders: input.dirs ?? [],
          move: Boolean(input.move),
          canMove: (input.dirs?.length ?? 0) > 0,
        };
      }

      if (input.action === 'update') {
        return {
          action: 'update',
          projectId: 'p1',
          from: 'Data',
          to: input.name ?? 'Data',
          folders: ['/p1'],
          changes: [
            {label: 'Name', before: 'Data', after: input.name ?? 'Data'},
          ],
          update: {name: input.name ?? 'Data'},
        };
      }

      return {
        action: 'move',
        projectId: 'p2',
        from: 'Data',
        to: input.to,
        folders: ['/p2'],
      };
    },
    async apply(proposal) {
      applied.push(proposal);

      return `Applied ${proposal.action} ${proposal.to}`;
    },
    placeOf: () => undefined,
  };

  const tool = projectAppTool(host);
  const input = {
    action: 'create' as const,
    dirs: ['/tmp/app'],
    reason: 'New workspace',
  };

  const approval = await tool.policy.approval?.(input, {} as never);
  assert.ok(approval && approval.action.kind === 'app');
  assert.equal(approval.action.proposal.domain, 'project');
  if (approval.action.proposal.domain !== 'project') return;

  assert.equal(approval.action.proposal.action, 'create');
  assert.equal(approval.action.proposal.to, 'app');
  assert.equal(approval.action.proposal.move, false);

  const revised = approval.revise?.({
    kind: 'app',
    proposal: {
      ...approval.action.proposal,
      to: 'My App',
      move: true,
      folders: ['/hacked'],
    },
  });

  assert.ok(revised && revised.kind === 'app');
  assert.equal(revised.proposal.domain, 'project');
  if (revised.proposal.domain !== 'project') return;
  // Name and move can be edited; folders stay as planned.
  assert.equal(revised.proposal.to, 'My App');
  assert.equal(revised.proposal.move, true);
  assert.deepEqual(revised.proposal.folders, ['/tmp/app']);

  const res = await tool.run(input, {
    approved: revised,
    signal: new AbortController().signal,
  } as never);

  assert.equal(res.ok, true);
  assert.equal(res.summary, 'Added My App and moved there');
  assert.equal(applied.length, 1);
});

test('projectAppTool forwards icon.image in update action', async () => {
  const seen: unknown[] = [];
  const host: ProjectHost = {
    show: () => '',
    async plan(input) {
      seen.push(input);

      return {
        action: 'update',
        projectId: 'p1',
        from: 'Data',
        to: 'Data',
        folders: ['/p1'],
        changes: [{label: 'Icon', after: 'Custom image (logo.svg)'}],
        update: {
          icon: {
            glyph: 'stack',
            color: 'gray',
            image: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
          },
        },
      };
    },
    async apply() {
      return "Updated Data's settings";
    },
    placeOf: () => undefined,
  };

  const tool = projectAppTool(host);
  const input = {
    action: 'update' as const,
    icon: {image: 'public/logo.svg'},
  };

  const approval = await tool.policy.approval?.(input, {} as never);
  assert.ok(approval && approval.action.kind === 'app');
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], {
    action: 'update',
    icon: {image: 'public/logo.svg'},
  });
});

test('projectAppTool forwards scripts and hooks in update action', async () => {
  const seen: unknown[] = [];
  const host: ProjectHost = {
    show: () => '',
    async plan(input) {
      seen.push(input);

      return {
        action: 'update',
        projectId: 'p1',
        from: 'rokura',
        to: 'rokura',
        folders: ['/p1'],
        changes: [
          {label: 'Scripts', after: 'Test: pnpm test'},
          {label: 'Hooks', after: 'On worktree create: pnpm install'},
        ],
        update: {
          scripts: [{name: 'Test', command: 'pnpm test'}],
          hooks: [
            {
              trigger: 'worktree:create',
              command: 'pnpm install',
              enabled: true,
            },
          ],
        },
      };
    },
    async apply() {
      return "Updated rokura's settings";
    },
    placeOf: () => undefined,
  };

  const tool = projectAppTool(host);
  const input = {
    action: 'update' as const,
    scripts: [{name: 'Test', command: 'pnpm test'}],
    hooks: [{trigger: 'worktree:create' as const, command: 'pnpm install'}],
  };

  const approval = await tool.policy.approval?.(input, {} as never);
  assert.ok(approval && approval.action.kind === 'app');
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], {
    action: 'update',
    scripts: [{name: 'Test', command: 'pnpm test'}],
    hooks: [{trigger: 'worktree:create', command: 'pnpm install'}],
  });
});
