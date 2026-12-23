# PR Diagram: Components and Flows Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the file-per-box diagram with archify-style components (runtime roles with file evidence), labelled
links, real boundaries and named flows, scoped to the PR's components plus one hop of context.

**Architecture:** `PrDiagram` v2 schema, sanitizer and quality lint live in protocol. The host's diagram tool checks
source paths exist at the head, returns lint warnings so the agent can resend once, and the prompt and `pr-review`
skill teach archify's method. The renderer lays components out in role-ranked columns with ELK partitions and draws
role icons, sublabels, boundaries, link labels and a Flows list.

**Tech Stack:** TypeScript, zod 4, React 19 + Tailwind, elkjs, Node test runner via tsx.

**Spec:** `docs/superpowers/specs/2026-12-21-pr-review-mode-design.md` §8 (read §7 for the current renderer).

## Global Constraints

- Limits: components ≤ 24, boundaries ≤ 6, links ≤ 48, flows ≤ 4, steps per flow ≤ 12, sources per component ≤ 8,
  label ≤ 60, sublabel ≤ 40, link label ≤ 40, note ≤ 400.
- `role`: `user` | `ui` | `api` | `service` | `worker` | `store` | `queue` | `external`. Rank (column order):
  user 0, ui 1, api 2, service 3, worker 3, queue 4, store 5, external 5.
- `change`: `added` | `changed` | `removed` | `context`. Boundary `kind`: `app` | `process` | `service` | `trust`.
- Link `label` is required (empty after trim → dropped with a reason).
- Source paths: repo-relative, no `..`, no leading `/`; host drops any not present at the session head
  (`git cat-file -e <head>:<path>`, run through the hardened review-checkout git).
- Lint warnings (returned in the tool result, never block storage):
  - ≥ 60% of components have exactly one source and it is a changed file → "Components look like files: group files
    into the runtime part they belong to."
  - no `context` component → "Add the direct callers, callees or stores as context."
  - a changed component with no PR file in `sources` → name it.
  - a flow step not matching a link → dropped with a reason.
- Untrusted text renders as React text only; source paths are plain text; **Show in Code review** only for PR files.
- Diagram runner tools, policy and network are unchanged (read/search + report tools, read-only, network off).
- Old v1 `prDiagram` (has `nodes`/`edges`, no `components`) → treated as absent; the tab shows the existing Retry.
- Copy in sentence case. Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Never post to GitHub, never touch the user's running dev app.

## Review Focus

1. A report that is still file-per-box must produce the lint warning (Task 1 test with the two real n8n diagrams'
   shapes).
2. Hostile sources: `../../etc/passwd`, absolute paths, 10k sources, paths not at head → dropped (Tasks 1–2).
3. Flows referencing links that the sanitizer dropped → steps dropped, flow kept if any step remains (Task 1).
4. One-component and no-link diagrams still render (Task 3).
5. Switching flows while playing resets the step (Task 4).

---

## File Structure

- Modify `packages/protocol/src/host-api/pr-diagram.ts` (v2 schema, sanitizer, `lintDiagram`); tests in
  `packages/protocol/test/pr-diagram.test.ts`.
- Modify `packages/host/src/pr-review/pr-roles.ts` (tool schema/description, existence check, warnings),
  `pr-reviews.ts` (`diagramPrompt`), `packages/host/skills/pr-review/SKILL.md`; tests in `pr-roles.test.ts`,
  `pr-reviews.test.ts`.
- Modify renderer `features/pr-review/diagram/`: `layout.ts`, `palette.ts`, `focus.ts`, `steps.ts`,
  `diagram-view.tsx`, `node-panel.tsx`, `legend.tsx`, `flow-controls.tsx`; create `flows-list.tsx`;
  `architecture-tab.tsx`; tests `apps/desktop/test/pr-diagram-layout.test.ts`, `pr-diagram-math.test.ts`.

---

### Task 1: `PrDiagram` v2, sanitizer and lint

**Files:** `packages/protocol/src/host-api/pr-diagram.ts`; `packages/protocol/test/pr-diagram.test.ts`.

**Interfaces:**

- Produces: `DIAGRAM_LIMITS` (values above), `ComponentRole`, `ROLE_RANK: Record<ComponentRole, number>`,
  `BoundaryKind`, `PrDiagram` (`{version: 2, components, boundaries, links, flows}`), `PrDiagramInput` (lenient,
  10× caps), `sanitizeDiagram(input, changedPaths) → {diagram, dropped: string[]}` (drops: bad/absolute/`..` paths,
  unknown refs, self-loops, duplicate links on `from+to+label`, unlabeled links, flow steps not matching a link,
  empty flows; caps everything; ≤ 20 reasons), `lintDiagram(d: PrDiagram, changedPaths) → string[]` (warnings in
  Global Constraints, ≤ 10), `isDiagramV2(x: unknown): x is PrDiagram`.
- `ReviewState.prDiagram` keeps `{sha, diagram}`; `diagram` is `z.unknown()`-tolerant on read so v1 still parses
  (renderer uses `isDiagramV2`).

- [ ] **Step 1: Failing tests**

```ts
test('a file-per-box report gets the components warning', () => {
  const files = ['a/List.vue', 'a/Filter.vue', 'a/Item.vue', 'a/store.ts'];
  const {diagram} = sanitizeDiagram(
    {
      components: files.map((p, i) => ({
        id: `c${i}`,
        label: p,
        role: 'ui',
        change: 'changed',
        sources: [{path: p}],
      })),
      links: [],
      flows: [],
    },
    files,
  );
  assert.ok(lintDiagram(diagram, files).some(w => /look like files/.test(w)));
  assert.ok(lintDiagram(diagram, files).some(w => /context/.test(w)));
});

test('components with evidence, context and labelled links lint clean', () => {
  /* 3 comps: ui changed (2 PR files), service changed, store context; 2 labelled links → [] */
});

test('hostile sources and unlabeled links are dropped', () => {
  const {diagram, dropped} = sanitizeDiagram(
    {
      components: [
        {
          id: 'a',
          label: 'A',
          role: 'api',
          change: 'changed',
          sources: [
            {path: '../../etc/passwd'},
            {path: '/abs'},
            {path: 'ok.ts', line: 3},
          ],
        },
        {id: 'b', label: 'B', role: 'store', change: 'context', sources: []},
      ],
      links: [{from: 'a', to: 'b', label: '  '}],
      flows: [{name: 'F', steps: [{from: 'a', to: 'b', note: 'x'}]}],
    },
    ['ok.ts'],
  );
  assert.deepEqual(diagram.components[0].sources, [{path: 'ok.ts', line: 3}]);
  assert.equal(diagram.links.length, 0);
  assert.equal(diagram.flows.length, 0);
  assert.ok(dropped.length >= 4);
});

test('a v1 diagram is not v2', () => {
  assert.equal(
    isDiagramV2({kind: 'architecture', nodes: [], edges: []}),
    false,
  );
});
test('old reviews with a v1 prDiagram still parse', () => {
  /* ReviewState.safeParse with v1 prDiagram → success */
});
```

- [ ] **Step 2:** `pnpm --filter @n8n-werk/protocol test` — FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Protocol tests PASS; `pnpm turbo typecheck` (renderer/host may fail until Tasks 2–4: note which
      errors remain and leave them for those tasks only if the brief's ruling allows; otherwise add minimal adapters).
- [ ] **Step 5: Commit** `feat(protocol): PR diagram v2 with components, links and flows`

---

### Task 2: Host tool, source check, prompt and skill

**Files:** `packages/host/src/pr-review/pr-roles.ts`, `pr-reviews.ts`, `packages/host/skills/pr-review/SKILL.md`;
tests `pr-roles.test.ts`, `pr-reviews.test.ts`.

**Interfaces:**

- Consumes: Task 1 exports.
- Produces:
  - `report_pr_diagram` input = `PrDiagramInput` v2; description lists the fields, limits and the method in one
    paragraph.
  - `existingSources(repoRoot, head, paths) → Promise<Set<string>>` in `review-worktree.ts` using
    `git cat-file --batch-check` (one process, hardened config) on `<head>:<path>` lines.
  - After sanitize, sources not in that set are dropped (reason added). Tool result: stored summary + dropped reasons
    - lint warnings + "If the warnings matter, fix them and call report_pr_diagram once more."
  - `diagramPrompt` and `SKILL.md` rewritten to spec §8's method (six numbered steps, role list, examples of good
    component and link labels, one-hop scope).

- [ ] **Step 1: Failing tests:** source not at head is dropped; tool result contains lint warnings for a file-per-box
      report; prompt mentions "one hop" and "component"; `existingSources` with a real git repo returns only present
      paths and handles 500 paths in one call.
- [ ] **Step 2:** `cd packages/host && node --import tsx --import ./raw-loader.mjs --test test/pr-roles.test.ts test/pr-reviews.test.ts test/review-worktree.test.ts` — FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** PASS; host suite once (env failures: ripgrep, zsh); typecheck.
- [ ] **Step 5: Commit** `feat(host): the PR diagram run reports components and flows`

---

### Task 3: Layout by role rank

**Files:** `features/pr-review/diagram/layout.ts`; `apps/desktop/test/pr-diagram-layout.test.ts`.

**Interfaces:**

- Produces: `layoutDiagram(d: PrDiagram, measure?) → Promise<DiagramLayout>`; `DiagramLayout = {width, height,
  nodes: {id, x, y, w, h}[], boundaries: {id, x, y, w, h}[], links: {id, from, to, points, labelAt?}[]}`; link `id`
  is its index. Direction `RIGHT`; `elk.partitioning.activate: true`, each component's `elk.partitioning.partition =
  ROLE_RANK[role]`; boundaries are compound nodes (a boundary spanning several ranks is allowed; if ELK can't honour
  partitions inside compounds, lay out flat with partitions and draw boundaries as the bounding box of their members
  plus padding — say which). Node size from label + sublabel (min 140×52).

- [ ] **Step 1: Failing tests:** columns follow rank (ui.x < api.x < service.x < store.x); one component, no links;
      a boundary box contains its members; 24 components / 48 links lay out < 2 s; link endpoints touch their boxes.
- [ ] **Step 2–4:** run `cd apps/desktop && node --import tsx --import @n8n-werk/host/raw-loader --experimental-test-module-mocks --test test/pr-diagram-layout.test.ts` FAIL → implement → PASS; typecheck.
- [ ] **Step 5: Commit** `feat(desktop): lay out PR components by role`

---

### Task 4: Components, links and flows in the view

**Files:** `diagram/palette.ts`, `focus.ts`, `steps.ts`, `diagram-view.tsx`, `node-panel.tsx`, `legend.tsx`,
`flow-controls.tsx`, create `flows-list.tsx`, `architecture-tab.tsx`; test `apps/desktop/test/pr-diagram-math.test.ts`.

**Interfaces:**

- Consumes: Task 1 types, Task 3 layout.
- Produces:
  - `ROLE: Record<ComponentRole, {label: string; icon: LucideIcon}>` (user→UserIcon, ui→MonitorIcon,
    api→PlugIcon, service→CogIcon, worker→WorkflowIcon (or similar), queue→ListOrderedIcon, store→DatabaseIcon,
    external→GlobeIcon).
  - Box: icon + label (1 line, ellipsis, full on hover title), sublabel (muted, 1 line), change badge; `context`
    boxes at reduced emphasis (muted border/text, not dimmed like hover).
  - `linkLabelShown({hovered, flowActive, k}: …) → boolean` — true when the link is hovered/neighbour, on the active
    flow, or `k ≥ 0.9` (tested).
  - `stepAt(d, flowIndex, i)`; switching flow resets step and stops play.
  - `FlowsList({flows, active, onPick})` beside the canvas (collapsible); none selected by default.
  - Node panel: role, label, sublabel, change, note, sources as `path:line` plain text; PR files get
    **Show in Code review**.
  - Architecture tab: when `prDiagram` is not v2 (`isDiagramV2` false) show the existing "can't be shown" + Retry.

- [ ] **Step 1: Failing tests** for `linkLabelShown`, `stepAt` across flows, and flow switch reset logic (pure).
- [ ] **Step 2–4:** run `test/pr-diagram-math.test.ts` FAIL → implement → PASS; desktop suite once; typecheck;
      oxlint on changed files.
- [ ] **Step 5: Commit** `feat(desktop): PR diagram shows components, links and flows`

---

### Task 5: End-to-end check

- [ ] Follow `.agents/skills/verify-werk/SKILL.md` with a scratch clone and throwaway Postgres
      (`N8N_WERK_LOCAL_PG_URL`). Script the fake model's `report_pr_diagram` with a realistic v2 diagram modelled on
      the n8n "gold cases" PR: user → Agent sessions UI (changed) → Agents REST API (context) → Gold case service
      (changed) → Postgres (context); a Comparison planner branch; boundaries Browser and n8n main process; two flows.
- [ ] Verify with screenshots: columns by role, boundaries, sublabels, context muted, labels on hover/flow/zoom,
      Flows list + Play, node panel sources and Show in Code review, light and dark.
- [ ] Also send a file-per-box report once and confirm the tool result carries the warning (from the runner thread's
      tool result).
- [ ] Stop everything; delete clone and Postgres; record results.
