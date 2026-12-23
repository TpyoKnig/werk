# PR Review: Three Tabs and Native Diagram Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace archify with a diagram the agent reports as data and our React components draw interactively, and
fold Understand into Overview (video) and Code review (summary, file notes).

**Architecture:** A `PrDiagram` zod schema plus a pure `sanitizeDiagram` live in protocol. The host's diagram run
gets read/search tools and a `report_pr_diagram` tool (no shell, no writes, network off) and stores the sanitized
diagram on `ReviewState`. The renderer lays it out with `elkjs` and draws SVG with pan/zoom, hover focus, a node
panel, flow step-through and export, all under `features/pr-review/diagram/`.

**Tech Stack:** TypeScript, zod 4, React 19 + Tailwind, `elkjs` (already in `apps/desktop/package.json`), Node test
runner via `tsx`.

**Spec:** `docs/superpowers/specs/2026-12-21-pr-review-mode-design.md` §7 (and the rest of the spec for context).

## Global Constraints

- Tabs: **Overview · Architecture · Code review**. Understand is removed.
- `PrDiagram` limits: groups ≤ 12, nodes ≤ 40, edges ≤ 80, steps ≤ 20 (`flow` only), node `paths` ≤ 10.
- Node `type`: `ui` | `service` | `module` | `store` | `external` | `test`. Edge `type`: `calls` | `data` | `event` |
  `imports`. `change`: `added` | `changed` | `removed` | `context`. `kind`: `architecture` | `flow`.
- Diagram run, for every PR (fork or not): read and search tools plus `report_pr_diagram` and `report_pr_slot`; no
  `run_command`, no writes, no `spawn_agent`, network off; saved allow rules dropped (existing `denyRulesOnly`).
- Components live in `apps/desktop/src/renderer/src/features/pr-review/diagram/` (user named `src/main`; spec §7
  explains why not).
- Layout: `architecture` left→right, `flow` top→bottom, groups drawn as boxes around their nodes.
- Reduced motion (`prefers-reduced-motion`) gets highlighting without the travelling dot.
- Remove: `packages/host/skills/archify/`, archify parts of `packages/host/skills/pr-review/SKILL.md`,
  `allowArchifyOnly`, the diagram's `SlotPage` use. Keep the video page's sandbox and CSP.
- Copy in sentence case; app tokens for colors; light and dark mode.
- Never post to GitHub, never click Record e2e video, never touch the user's running dev app.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **A hostile or broken diagram report** (fork PR prompt injection): duplicate ids, edges to unknown nodes, 10k
   nodes, labels of 50 KB, paths outside the PR — must be sanitized/capped, never crash layout or the window.
   Test in Task 1.
2. **Empty or tiny diagrams** (one node, no edges, all nodes in no group) must lay out and render. Test in Task 3.
3. **Huge-but-valid diagrams** (40 nodes, 80 edges) must lay out in well under a second and stay pannable.
   Test in Task 3 (timing assertion with generous bound).
4. **Switching PRs mid-layout** must not draw the old PR's diagram on the new one. Covered in Task 4 (layout keyed
   by thread + SHA).
5. **Labels are untrusted text** — rendered as SVG text nodes only, never HTML. Checked in Task 4 review.

---

## File Structure

- `packages/protocol/src/host-api/pr-diagram.ts` (create): `PrDiagram` schema, limits, `sanitizeDiagram`.
- `packages/protocol/src/host-api/review.ts` (modify): `ReviewState.prDiagram?: {sha: string; diagram: PrDiagram}`.
- `packages/host/src/pr-review/pr-roles.ts`, `pr-reviews.ts` (modify): diagram tools, prompt, `report_pr_diagram`.
- `packages/host/skills/archify/` (delete), `packages/host/skills/pr-review/SKILL.md` (rewrite for data diagrams).
- `apps/desktop/src/renderer/src/features/pr-review/diagram/` (create): `layout.ts`, `view-math.ts`, `focus.ts`,
  `steps.ts`, `export.ts`, `diagram-view.tsx`, `node-panel.tsx`, `legend.tsx`, `flow-controls.tsx`, `index.ts`.
- `features/pr-review/` (modify): `architecture-tab.tsx`, `overview-tab.tsx`, `code-review-tab.tsx`,
  `pr-review-page.tsx`, `pr-review-logic.ts`; delete `understand-tab.tsx`.
- Tests: `packages/protocol/test/pr-diagram.test.ts`, host `pr-roles.test.ts` / `pr-reviews.test.ts` /
  `pr-review-composition.test.ts`, `packages/core/test/skills/skills.test.ts`, desktop
  `apps/desktop/test/pr-diagram-layout.test.ts`, `apps/desktop/test/pr-diagram-math.test.ts`.

---

### Task 1: `PrDiagram` schema and sanitizer

**Files:** Create `packages/protocol/src/host-api/pr-diagram.ts`; modify `review.ts`; test
`packages/protocol/test/pr-diagram.test.ts`.

**Interfaces:**

- Produces:
  - `DIAGRAM_LIMITS = {groups: 12, nodes: 40, edges: 80, steps: 20, paths: 10, label: 80, note: 400}`
  - `PrDiagram` (zod) with the fields in spec §7; `type PrDiagram`.
  - `PrDiagramInput` (zod, lenient: arrays up to 10× limits, strings up to 10× lengths) for the tool's input.
  - `sanitizeDiagram(input: PrDiagramInput, changedPaths: readonly string[]): {diagram: PrDiagram; dropped: string[]}`
    — truncates labels/notes to limits, drops duplicate ids (first wins), edges/steps pointing at unknown ids,
    unknown group refs (node keeps no group), paths not in `changedPaths`, steps when `kind !== 'flow'`, then caps
    each array; `dropped` lists human-readable reasons (≤ 20).
  - `ReviewState.prDiagram?: {sha: string; diagram: PrDiagram}`.

- [ ] **Step 1: Write failing tests**

```ts
test('sanitizeDiagram drops what does not hold together', () => {
  const {diagram, dropped} = sanitizeDiagram(
    {
      kind: 'architecture',
      groups: [{id: 'g', label: 'Host'}],
      nodes: [
        {
          id: 'a',
          label: 'A',
          type: 'service',
          change: 'changed',
          group: 'g',
          paths: ['src/a.ts', '/etc/passwd'],
        },
        {id: 'a', label: 'dup', type: 'ui', change: 'added'},
        {id: 'b', label: 'B', type: 'store', change: 'context', group: 'nope'},
      ],
      edges: [
        {from: 'a', to: 'b', type: 'calls', change: 'added'},
        {from: 'a', to: 'zzz', type: 'data', change: 'added'},
      ],
      steps: [{node: 'a', note: 'x'}],
    },
    ['src/a.ts'],
  );
  assert.deepEqual(
    diagram.nodes.map(n => n.id),
    ['a', 'b'],
  );
  assert.deepEqual(diagram.nodes[0].paths, ['src/a.ts']);
  assert.equal(diagram.nodes[1].group, undefined);
  assert.equal(diagram.edges.length, 1);
  assert.equal(diagram.steps, undefined);
  assert.ok(dropped.length >= 4);
});

test('sanitizeDiagram caps sizes', () => {
  const nodes = Array.from({length: 400}, (_, i) => ({
    id: `n${i}`,
    label: 'x'.repeat(800),
    type: 'module',
    change: 'context',
  }));
  const {diagram} = sanitizeDiagram({kind: 'flow', nodes, edges: []}, []);
  assert.equal(diagram.nodes.length, 40);
  assert.equal(diagram.nodes[0].label.length, 80);
});

test('old reviews without prDiagram still parse', () => {
  assert.ok(ReviewState.safeParse(EMPTY_REVIEW).success);
});
```

- [ ] **Step 2:** `pnpm --filter @n8n-werk/protocol test` — FAIL (module missing).
- [ ] **Step 3:** Implement the Produces list.
- [ ] **Step 4:** Same command — PASS; `pnpm turbo typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(protocol): PR diagram data with a sanitizer`

---

### Task 2: Host diagram run reports data; archify removed

**Files:** Modify `packages/host/src/pr-review/pr-roles.ts`, `pr-reviews.ts`, `packages/host/skills/pr-review/SKILL.md`,
`packages/core/test/skills/skills.test.ts`, lint/format ignore entries for archify; delete
`packages/host/skills/archify/`. Tests: `pr-roles.test.ts`, `pr-reviews.test.ts`, `pr-review-composition.test.ts`.

**Interfaces:**

- Consumes: `PrDiagramInput`, `sanitizeDiagram`, `ReviewState.prDiagram` (Task 1).
- Produces:
  - `REPORT_PR_DIAGRAM = 'report_pr_diagram'` tool in the slot runner's tools (diagram runners only): input
    `PrDiagramInput`; host runs `sanitizeDiagram(input, session changed paths)`, writes `prDiagram = {sha: head,
    diagram}`, sets `prSlots.diagram = {state: 'done', sha: head}`, pushes `reviewChanged`, returns a short text that
    includes `dropped` reasons so the model can see what was cut.
  - Diagram runner tools: `read_file`, `list_files`, `search`, `report_pr_diagram`, `report_pr_slot` — nothing else
    (no `run_command`, `write_file`, `show_page`, `spawn_agent`, browser, MCP). Policy `read-only`, approver
    `refuse`, network off.
  - `diagramPrompt(pr, changes)` rewritten: load the `pr-review` skill, read the diff and files, report one diagram
    with `report_pr_diagram` (pick `architecture` or `flow`), then report the video verdict with `report_pr_slot`
    (`video` not-needed with reason when not visual or already has a video). Keeps the `hasPrVideo` hint and the
    PR description via `prContext`.
  - `pr-review/SKILL.md` rewritten: how to choose `kind`, keep ≤ 40 nodes, one node per meaningful part (not per
    file), `change` values, `paths` only from the PR's changed files, notes ≤ 2 sentences, `steps` for `flow` in
    order.
  - Delete `allowArchifyOnly`, `askedRunCommand` if only the diagram used it (keep if anything else imports it),
    `DIAGRAM_TOOLS`' run_command wrapping, `lastShownPage` use for the diagram (keep for video).
  - `regenerate` / `retrySlot('diagram')` clear `prDiagram` for the old SHA only when the new one lands (stale stays
    visible until then).

- [ ] **Step 1: Write failing tests** (adapt existing ones that assert archify behaviour):

```ts
test('the diagram runner can read and report, nothing else', () => {
  const s = slotRunnerSession('diagram', true, {worktreeDir: '/wt'});
  assert.deepEqual(Object.keys(s.tools).sort(), [
    'list_files',
    'read_file',
    'search',
  ]);
});

test('report_pr_diagram stores a sanitized diagram at the session head', async () => {
  const h = await prHarness(); // existing harness
  const s = await h.prReviews.open('p1', 1);
  await h.callTool(s.threadId, 'report_pr_diagram', {
    kind: 'architecture',
    nodes: [
      {id: 'a', label: 'A', type: 'ui', change: 'added', paths: ['nope.ts']},
    ],
    edges: [],
  });
  const r = await h.review(s.threadId);
  assert.equal(r.prDiagram?.sha, s.pr.headSha);
  assert.deepEqual(r.prDiagram?.diagram.nodes[0].paths, []);
  assert.equal(r.prSlots?.diagram?.state, 'done');
});
```

Plus in `pr-review-composition.test.ts`: through the full composition, the diagram runner has no command, write,
agent, browser or MCP tool, and network is off. In `skills.test.ts`: the shipped list is
`['canvas', 'mod-author', 'pr-review', 'prototype']`.

- [ ] **Step 2:** `cd packages/host && node --import tsx --import ./raw-loader.mjs --test test/pr-roles.test.ts test/pr-reviews.test.ts test/pr-review-composition.test.ts` — FAIL.
- [ ] **Step 3:** Implement; delete archify; update skill text and ignores.
- [ ] **Step 4:** Focused tests PASS; `pnpm --filter @n8n-werk/host test` (known env failures: ripgrep, zsh);
      core skills test PASS; `pnpm turbo typecheck` PASS.
- [ ] **Step 5: Commit** in two commits: `feat(host): the PR diagram run reports data` and
      `chore(host): remove vendored archify`.

---

### Task 3: Layout (pure, elkjs)

**Files:** Create `features/pr-review/diagram/layout.ts`; test `apps/desktop/test/pr-diagram-layout.test.ts`.

**Interfaces:**

- Consumes: `PrDiagram`.
- Produces: `layoutDiagram(d: PrDiagram, measure?: (text: string) => number): Promise<DiagramLayout>` where
  `DiagramLayout = {width, height, nodes: {id, x, y, w, h}[], groups: {id, x, y, w, h}[], edges: {id: string, from,
  to, points: {x, y}[], labelAt?: {x, y}}[]}`. Edge `id` is `${index}`. Uses `elkjs/lib/elk.bundled.js`,
  `elk.algorithm: layered`, direction `RIGHT` for `architecture`, `DOWN` for `flow`, groups as compound nodes,
  `measure` defaults to `text.length * 7 + 24` (node width min 120, height 44).

- [ ] **Step 1: Write failing tests**

```ts
test('one node, no edges, no groups lays out', async () => {
  const l = await layoutDiagram(diagram({nodes: [node('a')]}));
  assert.equal(l.nodes.length, 1);
  assert.ok(Number.isFinite(l.width) && l.width > 0);
});

test('grouped nodes sit inside their group box', async () => {
  const l = await layoutDiagram(
    diagram({
      groups: [{id: 'g', label: 'G'}],
      nodes: [node('a', 'g'), node('b', 'g')],
      edges: [edge('a', 'b')],
    }),
  );
  const g = l.groups[0];
  for (const n of l.nodes) assert.ok(n.x >= g.x && n.x + n.w <= g.x + g.w);
});

test('architecture flows right, flow flows down', async () => {
  const a = await layoutDiagram(
    diagram({nodes: [node('a'), node('b')], edges: [edge('a', 'b')]}),
  );
  assert.ok(pos(a, 'b').x > pos(a, 'a').x);
  const f = await layoutDiagram(
    diagram({
      kind: 'flow',
      nodes: [node('a'), node('b')],
      edges: [edge('a', 'b')],
    }),
  );
  assert.ok(pos(f, 'b').y > pos(f, 'a').y);
});

test('a full-size diagram lays out quickly', async () => {
  const t = performance.now();
  await layoutDiagram(fullSize()); // 40 nodes, 80 edges, 12 groups
  assert.ok(performance.now() - t < 2000);
});
```

- [ ] **Step 2:** `cd apps/desktop && node --import tsx --import @n8n-werk/host/raw-loader --experimental-test-module-mocks --test test/pr-diagram-layout.test.ts` — FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** PASS; `pnpm turbo typecheck` PASS.
- [ ] **Step 5: Commit** `feat(desktop): lay out a PR diagram`

---

### Task 4: Interactive diagram components

**Files:** Create in `features/pr-review/diagram/`: `view-math.ts`, `focus.ts`, `steps.ts`, `export.ts`,
`diagram-view.tsx`, `node-panel.tsx`, `legend.tsx`, `flow-controls.tsx`, `index.ts`; test
`apps/desktop/test/pr-diagram-math.test.ts`.

**Interfaces:**

- Consumes: `PrDiagram`, `layoutDiagram`, `DiagramLayout`.
- Produces:
  - `view-math.ts`: `type View = {x, y, k}`; `fitView(layout, box: {w, h}, pad = 24): View` (k clamped 0.2–2);
    `zoomAt(v: View, factor: number, at: {x, y}): View` (k clamped 0.2–4, point under cursor stays put);
    `panBy(v, dx, dy): View`.
  - `focus.ts`: `neighbourhood(d: PrDiagram, id: string): {nodes: Set<string>; edges: Set<string>}`.
  - `steps.ts`: `stepAt(d: PrDiagram, i: number): {nodes: Set<string>; edges: Set<string>; note: string} | null`;
    `nextStep(i, count)`, `prevStep(i, count)` (no wrap).
  - `export.ts`: `diagramSvg(svg: SVGSVGElement): string` (inline computed colors, standalone, no external refs);
    `svgToPng(svg: string, scale = 2): Promise<Blob>`.
  - `DiagramView({diagram, sha, onShowFile}: {diagram: PrDiagram; sha: string; onShowFile: (path: string) => void})`:
    lays out (keyed by `sha` + diagram identity, ignoring stale results), draws SVG; drag to pan, wheel/pinch to
    zoom, buttons + / − / **Fit**, keyboard (+, −, 0 = fit, arrows pan); hover dims everything outside
    `neighbourhood`; edge labels on hover; click a node opens `NodePanel` (label, change badge, note, files each with
    **Show in Code review** → `onShowFile(path)`); `Legend` for `change` colors; for `flow`, `FlowControls` with
    **Play** / **Previous** / **Next** and a caption; the active edge animates a dot along `points` unless
    `prefers-reduced-motion`; **Export** menu: SVG, PNG (downloads via the app's existing save/download helper).
  - Labels and notes render as SVG `<text>` / React text only — never HTML.

- [ ] **Step 1: Write failing tests** for the pure parts:

```ts
test('zoomAt keeps the point under the cursor', () => {
  const v = zoomAt({x: 0, y: 0, k: 1}, 2, {x: 100, y: 50});
  assert.deepEqual(
    [100 - v.x, 50 - v.y].map(n => n / v.k),
    [100, 50].map(n => n / 2),
  );
});
test('fitView fits and clamps', () => {
  const v = fitView({width: 4000, height: 100} as DiagramLayout, {
    w: 400,
    h: 300,
  });
  assert.ok(v.k >= 0.2 && v.k <= 2);
});
test('neighbourhood is the node, its direct neighbours and their edges', () => {
  const n = neighbourhood(d3chain(), 'b'); // a→b→c, d alone
  assert.deepEqual([...n.nodes].sort(), ['a', 'b', 'c']);
  assert.equal(n.edges.size, 2);
});
test('steps walk in order and stop at the ends', () => {
  assert.equal(nextStep(2, 3), 2);
  assert.equal(prevStep(0, 3), 0);
  assert.equal(stepAt(flowWithSteps(), 0)?.note, 'first');
});
```

- [ ] **Step 2:** Run `test/pr-diagram-math.test.ts` — FAIL.
- [ ] **Step 3:** Implement pure parts, then components (match app tokens, lucide icons, existing Button/Tooltip/
      dropdown components).
- [ ] **Step 4:** Tests PASS; `pnpm turbo typecheck`; oxlint on new files.
- [ ] **Step 5: Commit** `feat(desktop): interactive PR diagram`

---

### Task 5: Three tabs

**Files:** Modify `pr-review-page.tsx`, `architecture-tab.tsx`, `overview-tab.tsx`, `code-review-tab.tsx`,
`pr-review-logic.ts`, `index.ts`; delete `understand-tab.tsx`; update `slot-page.tsx` use (video only).

**Interfaces:**

- Consumes: `DiagramView` (Task 4), `ReviewState.prDiagram`, existing slot/guide data.
- Produces:
  - Tabs `Overview · Architecture · Code review`; `PrTab = 'overview' | 'architecture' | 'code-review'`.
  - Overview: description (untrusted markdown, as now) then the Video block moved from Understand, unchanged.
  - Architecture: `slotView` states as now; done → `DiagramView` with `onShowFile` = switch to Code review and focus
    that file; stale label + Regenerate as now.
  - Code review: Summary at top (`guide.summary`; "Writing the summary…" while generating; nothing waits on it);
    side file list shows each file's note under its path in guide order; diff cards keep notes on top.
  - Any Resume / stale banner previously on Understand moves to the page header (one place).

- [ ] **Step 1:** If `pr-review-logic.ts` gains any helper (e.g. ordering notes for the side list), add its test to
      `apps/desktop/test/pr-review-logic.test.ts` first; run it — FAIL.
- [ ] **Step 2:** Implement the tab changes.
- [ ] **Step 3:** Desktop suite once; `pnpm turbo typecheck`; oxlint on changed files — PASS.
- [ ] **Step 4: Commit** `feat(desktop): PR review in three tabs`

---

### Task 6: End-to-end check

- [ ] **Step 1:** Follow `.agents/skills/verify-werk/SKILL.md` with a scratch clone of the repo under `$TMPDIR` and a
      throwaway Postgres via `N8N_WERK_LOCAL_PG_URL` (the user's dev app holds the default one).
- [ ] **Step 2:** Make the fake model call `report_pr_diagram` with a small diagram (see the skill's fake-model
      scripting), or seed `prDiagram` in the session's `review.json` if scripting tool calls isn't possible; say which.
- [ ] **Step 3:** Verify and screenshot: three tabs; Overview shows description + Video; Code review shows Summary
      and notes in the side list; Architecture draws the diagram, pans/zooms/fits, hover dims, node panel opens,
      **Show in Code review** jumps to the file, a `flow` diagram plays its steps, Export SVG works.
- [ ] **Step 4:** Stop everything; delete the clone and Postgres. Record results in the report.
