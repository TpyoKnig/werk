# PR Diagram: Sequence View Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Map | Sequence switch in the Diagram tab that draws the picked flow as a sequence diagram.

**Architecture:** Flow steps gain `kind` and `label` in the protocol (sanitized, return steps match reverse links);
the host prompt and skill teach them; a pure `sequenceModel(diagram, flowIndex)` builds lifelines and rows; a
`SequenceView` component draws SVG and reuses the existing flow state, notes panel, export and palette.

**Tech Stack:** TypeScript, zod 4, React 19, SVG, Node test runner via tsx.

**Spec:** `docs/superpowers/specs/2026-12-21-pr-review-mode-design.md` §9.

## Global Constraints

- Step `kind`: `call` (default) | `return` | `async`; step `label` ≤ 40; steps ≤ 12 per flow.
- `call`/`async` steps match a link `from→to`; `return` steps match a link `to→from`; otherwise dropped with a reason.
- Lifeline order = first appearance in the flow (from, then to, per step).
- Untrusted text renders as React text only.
- Thread mode unchanged. Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. A flow whose only steps are returns → all dropped, flow dropped (Task 1).
2. A flow with 12 steps across 8 lifelines must fit the tab at a readable size (Task 2: width ≤ 8 × 180 px).
3. Switching Map↔Sequence while playing keeps the step and play state (Task 2).

---

### Task 1: Step kind and label (protocol + host)

**Files:** `packages/protocol/src/host-api/pr-diagram.ts` (+ test), `packages/host/src/pr-review/pr-roles.ts`
(tool description), `pr-reviews.ts` (`DIAGRAM_METHOD`), `packages/host/skills/pr-review/SKILL.md` (+ host tests).

**Interfaces:** step = `{from, to, note, kind?: 'call'|'return'|'async', label?: string}`; stored `kind` omitted when
`call`; sanitizer rules above.

- [ ] Failing tests: return step matching a reverse link is kept; return step with no reverse link dropped with a
      reason; `kind` absent reads as call; label clipped to 40; old flows without kind still parse; prompt mentions
      return and async steps.
- [ ] Implement; protocol + host pr-review tests (`--test-timeout=60000`) + typecheck pass.
- [ ] Commit `feat: PR diagram flow steps carry call, return or async`.

### Task 2: Sequence model and view

**Files:** create `apps/desktop/src/renderer/src/features/pr-review/diagram/sequence.ts` (pure),
`sequence-view.tsx`; modify the Diagram tab (switch), `flows-list.tsx` / flow state if needed;
test `apps/desktop/test/pr-diagram-sequence.test.ts`.

**Interfaces:**

- `sequenceModel(d: PrDiagram, flow: number) → {lifelines: {id, x}[], rows: {i, from, to, kind, label, note, y}[], width, height}`
  — lifeline spacing 180 px (min), row height 56 px, header 64 px.
- `SequenceView({diagram, sha, flowState, onFlowState, onShowFile})` sharing the existing flow state and notes panel
  (hover preview / click pin).

- [ ] Failing tests for `sequenceModel`: lifeline order by first appearance; return row points back; async kept;
      12 steps × 8 lifelines width ≤ 1440; empty flow → no rows.
- [ ] Implement model, view (Play/Prev/Next highlight + scroll row into view; row hover lights its lifelines;
      header hover/click → notes panel; export SVG/PNG), and the Map | Sequence switch (disabled with copy when no
      flows; switching keeps flow/step/play).
- [ ] Diagram tests, desktop suite once, typecheck, oxlint pass; screenshots of gym and gold-cases sequences saved
      and looked at.
- [ ] Commit `feat(desktop): Sequence view of a PR diagram flow`.

### Task 3: End-to-end check

- [ ] verify-werk with a scratch clone + throwaway Postgres; fake model reports gold-cases with return and async
      steps; check switch, sequence drawing, Play, notes panel, export, light/dark. Record results.
