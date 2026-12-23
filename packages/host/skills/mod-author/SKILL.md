---
name: mod-author
description: Build, edit, reload, and debug n8n Werk mods (custom sidebar panels, icon-rail pages, status pills, thread badges/menus, Cmd+K commands, bot integrations, and automations). Use whenever the user asks to create, customize, or fix an n8n Werk mod or custom UI panel/sidebar.
---

A **mod** is a folder containing a `mod.json` manifest and a `host.ts` entrypoint (plus optional HTML files for custom UI). No build step or `package.json` is needed — n8n Werk strips TypeScript types and loads `host.ts` directly on Node.

## Workflow (on-demand reload, no file watcher)

1. Call `werk_mods` (in the tool catalog's `werk` namespace) with `action: "list"` first. This gives you the exact `userDir` path on this machine and lists existing mods, their ids, folders, statuses, and errors.
2. Create or edit files in:
   - **User mod** (personal, active across all workspaces): `<userDir>/<id>/`
   - **Workspace mod** (shared in a repo): `<workspace>/.n8n-werk/mods/<id>/` (legacy `.n8n-loop/mods/<id>/` is also scanned; stays in `needs-review` until the user approves it in Settings → Mods).
3. Call `werk_mods` with `action: "reload"` (and optional `id`) right after writing or editing files. n8n Werk rescans disk, hot-reloads changed or previously errored mods, and returns the live status, registered UI slots, and any load/runtime error.
4. If the mod is `disabled`, call `werk_mods` with `action: "enable"` and `id` (for user mods; workspace mods require user approval in Settings → Mods).
5. Smoke-test any RPC handler with `werk_mods` `action: "rpc"` (`id`, `method`, `payload`). If reload or RPC reports an error, fix the file and reload again in the same turn.

## Manifest (`mod.json`)

```json
{
  "id": "rig-panel",
  "name": "Local n8n Rig",
  "description": "Start, stop, and inspect local n8n instances from a sidebar panel.",
  "icon": "terminal",
  "group": "Workspace",
  "host": "host.ts",
  "permissions": ["ui.slots", "workspace.read"],
  "secrets": [
    {
      "key": "API_TOKEN",
      "label": "API token",
      "placeholder": "Optional token",
      "required": false
    }
  ]
}
```

- `id`: lowercase kebab-case (`/^[a-z0-9][a-z0-9-]{0,63}$/`).
- `permissions`: declare everything the mod uses — **enforced at runtime**. Valid values: `ui.slots`, `workspace.read`, `threads.events`, `threads.deliver`, `threads.draft`, `threads.approvals`, `threads.attachments`, `bots.read`, `bots.events`, `bots.prompt`, `network`.
- `secrets`: keys must match `/^[A-Z][A-Z0-9_]{0,63}$/`. **Never** ask the user to paste secrets into chat or hardcode them in files. Declare them in `mod.json`, read them via `ctx.secrets.get('KEY')`, and tell the user to enter them in **Settings → Mods** (where they are stored encrypted).

## Host entrypoint (`host.ts`)

Export a default object with `onStart(ctx)` and optional `onStop()`. Always clean up timers, child processes, and subscriptions in `onStop()`. Standard Node built-ins (`node:child_process`, `node:fs`, `node:path`, `fetch`, etc.) are available.

```ts
export default {
  async onStart(ctx) {
    // Persistent key-value state (scoped to this mod)
    const saved = ctx.storage.get('count') ?? 0;
    ctx.storage.set('count', saved);

    // RPC methods callable from ViewSpec buttons, sandboxed HTML, or werk_mods
    ctx.rpc.handle('ping', async payload => {
      ctx.emit('updated', {at: Date.now()});
      return {ok: true, payload};
    });

    // Right/bottom sidebar panel tab
    ctx.ui.registerPanel({
      id: 'main',
      title: 'Rig',
      icon: 'terminal',
      when: 'always', // 'always' | 'thread' | 'git'
      render: async context => ({
        title: 'Local n8n Rig',
        icon: 'code',
        spec: {
          root: 'stack',
          elements: {
            stack: {type: 'Stack', props: {}, children: ['stats', 'btn']},
            stats: {
              type: 'Stats',
              props: {
                items: [{label: 'Status', value: 'Running', tone: 'good'}],
              },
            },
            btn: {
              type: 'Button',
              props: {label: 'Refresh'},
              on: {
                press: {action: 'rpc', params: {method: 'ping'}},
              },
            },
          },
        },
      }),
    });

    // Status pill in 'windowbar' | 'composer' | 'sidebar-footer'
    ctx.ui.setStatusPill('status', {
      slot: 'windowbar',
      label: 'n8n :5678',
      detail: 'Click to ping',
      icon: 'terminal',
      tone: 'good', // 'neutral' | 'good' | 'warn' | 'bad'
      rpcMethod: 'ping',
    });

    // Cmd+K command
    ctx.ui.registerCommand({
      id: 'refresh',
      title: 'Refresh Rig Status',
      icon: 'terminal',
      run: async () => {
        ctx.emit('updated', {at: Date.now()});
      },
    });
  },
  onStop() {
    // Clean up intervals, watchers, or child processes here
  },
};
```

## Available `ctx` API

- `ctx.storage`: `get(key)`, `set(key, val)`, `delete(key)`, `all()`
- `ctx.secrets`: `get(key)`, `has(key)`
- `ctx.rpc.handle(method, fn)`: register an RPC handler
- `ctx.emit(event, data?)`: push a live update to mounted UI slots (automatically re-renders declarative `render()` panels and delivers to `window.n8nWerkMod.onEvent` in HTML slots)
- `ctx.ui`:
  - `registerPanel({id, title, icon?, badge?, order?, when?, render? | htmlFile? | renderHtml?})`
  - `registerRailPage({id, title, icon?, badge?, order?, render? | htmlFile? | renderHtml?})`
  - `registerCommand({id, title, subtitle?, icon?, group?, run})`
  - `registerThreadMenu({id, label, icon?, run})`
  - `setThreadBadge(threadId, {id?, label, icon?, tone?, tooltip?} | null)`
  - `setStatusPill(id, {slot, label, detail?, icon?, tone?, rpcMethod?, rpcPayload?} | null)`
- `ctx.workspace`: `projects()` (id, name, dirs), `threads(projectId?)` (id, title, projectId, branch, running, updatedAt)
- `ctx.onThreadEvent(fn)`, `ctx.onTurnFinished(fn)`, `ctx.onBotEvent(fn)`, `ctx.extendBotPrompt(fn)`
- `ctx.bots`: `all()`, `get(id)`, `ofThread(threadId)`, `deliver(threadId, {text, attachments?, external?})`
- `ctx.threads`: `events(threadId)`, `running(threadId)`, `owner(threadId)`, `respondApproval(threadId, msg)`, `saveAttachment(threadId, input)`, `workspaceDirs(threadId)`, `draft({prompt, projectId?, threadId?})` (needs `threads.draft`: opens a new thread's page with `prompt` in its box; the user reads, edits and sends it, so it runs with their usual model and access. Pass the command/menu `context.threadId` to open it where that thread works, or a `projectId` for that workspace's main checkout. Only works while handling a command, menu item or RPC call. It returns nothing, as no thread exists until the user sends. Does nothing in the CLI)
- `ctx.log`: `info(...)`, `warn(...)`, `error(...)`

## Choosing between ViewSpec and sandboxed HTML

- **Prefer declarative `render(context)` (ViewSpec)** for compact status panels, KPIs, lists, and action buttons — it matches n8n Werk's native chrome automatically. Buttons invoke mod RPC via element-level `on: {press: {action: 'rpc', params: {method: '...', payload: ...}}}`.
- **Use `htmlFile: 'panel.html'` or `renderHtml(context)`** when you need custom layouts, dense multi-pane dashboards (like a tmux-style sidebar or interactive controls), or live streaming updates without full re-renders.
  - n8n Werk injects `window.n8nWerkMod` (with `window.n8nLoopMod` kept as a legacy alias) with:
    - `window.n8nWerkMod.context` (`{projectId, threadId, workspacePath, branch}`)
    - `await window.n8nWerkMod.rpc(method, payload)`
    - `window.n8nWerkMod.onEvent((event, data) => { ... })`
  - Style using n8n Werk's injected CSS variables so light and dark themes work automatically: `--color-canvas`, `--color-floor`, `--color-surface`, `--color-surface-soft`, `--color-ink`, `--color-muted`, `--color-muted-ink`, `--color-muted-soft`, `--color-hairline`, `--color-hairline-soft`, `--color-primary`, `--color-on-primary`, `--color-accent`, `--color-accent-ink`, `--color-success-ink`, `--color-success-soft`, `--color-warning-ink`, `--color-warning-soft`, `--color-error-ink`, `--color-error-soft`, `--font-sans`, `--font-mono`. Never hardcode light-only or dark-only colours.

## Good practices

- Keep `host.ts` resilient: wrap shell/CLI calls in `try/catch` with timeouts so a missing binary shows a clear status message instead of throwing (mods auto-disable after 3 unhandled runtime errors).
- When running local CLIs (e.g. `rig`, `git`, `docker`), prefer `execFile` over `exec` with shell interpolation.
- After editing a mod, always call `werk_mods` `action: "reload"` and verify `status === "active"` before reporting back to the user.
