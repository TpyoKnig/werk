# Open in n8n Werk: thread import

Use `seed project demo` first. The dev build does not register `loop:` with the OS. In the isolated Electron main
process, stub the DevHub download with raw `.loopthread` bytes (`application/octet-stream`) and emit `open-url`
with a synthetic link like the one in `apps/desktop/test/devhub-import.test.ts`. Never use a real signed link in
commands or evidence. The native file picker is a different entry point.

- Hide the window and emit `second-instance` with just `['n8n Werk']`: the window shows without an import.
- Expired link: `snapshot` shows the instruction to go back to DevHub. Emit a valid link without reloading.
- For a local error, remove the isolated profile's fake models after preview. Import should suggest Settings, not
  DevHub. Add a fake model and retry in the same dialog without another download.
- `wait-for button Import`, then `snapshot`: check the title and `button "Workspace"` before confirming.
- `click button Cancel`, then `call getWorkspace`: no new thread. Open the same link again.
- `click button Import`, `wait-settle`, `reload`: the imported thread and its history persist in the chosen
  workspace, with no new worktree. `requests --last 3` should show no model calls on a fresh run.
- Workspace choice: seed two projects, give each repo a different `origin` (then relaunch without `--fresh`, which
  refreshes repo identities), and import from the inactive one. `button "Workspace <name>"` should name the workspace
  whose remote matches. A bundle with no `remote` in `manifest.repos` opens on `button "Workspace Choose…"` with
  `button "Import" (disabled)` until one is picked.
- Export: `click button "Thread actions"`, `wait-for menuitem "Report a problem…"` (clicking before the menu opens
  fails), click it, `wait-for button "Export…"`, `snapshot --root dialog`. With a server `origin` on the first folder,
  Included lists `Repository: <host/owner/repo>` without credentials; a local-path origin lists none. `call
  prepareThreadExport` then `call readThreadExport` gives the file's bytes, to read `manifest.repos`.
- werkctl can't reach the main process. Add `--inspect=<port>` to `LOOPCTL_ELECTRON_ARGS`, then `Runtime.evaluate`
  with `includeCommandLineAPI: true` to stub `globalThis.fetch` and `require('electron').app.emit('second-instance', …)`.
