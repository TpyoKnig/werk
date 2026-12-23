# PR Review Mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A PR Review rail destination where the reviewer picks an open PR, reads an Understand tab (summary, per-file
notes, archify diagram, video) and then a Code review tab with P-levelled agent findings to approve/reject and post to
GitHub.

**Architecture:** Selecting a PR creates a _session_: a hidden, mode-owned worktree on the PR head plus a hidden
thread bound to it (thread meta `prReview`). Because the session is a thread, the existing review machinery works on
it unchanged: `ReviewState` (guide, findings, comments), `generateReviewGuide`, `AgentReviews`, `postPrReview`. New
host code (`packages/host/src/pr-review/`) owns the session lifecycle and the background runs; new renderer code
(`features/pr-review/`) renders the mode and reuses the Changes diff viewer for Code review.

**Tech Stack:** TypeScript, zod 4, Electron + React 19 + Tailwind (renderer), Node test runner (`node --test` via
`tsx`), `gh` CLI, git worktrees, the `ai` SDK (`generateText` + `Output.object`).

**Spec:** `docs/superpowers/specs/2026-12-21-pr-review-mode-design.md`

## Global Constraints

- Local placement only; cloud is out of scope (`createWorktree({pr})` already refuses cloud).
- The review worktree is created with an **empty copy list** (`copy: []`): no `worktreeCopy` files (`.env` etc.).
- Review worktree branch name: `werk-review/pr-<N>`. Diff scope base: `origin/<baseRefName>`.
- Same-repo PR reviewer: today's `READING_TOOLS` + `policy: 'auto'`. Fork PR reviewer: read/search tools only, no
  `run_command`, and its prompt has no "run the project's checks" line.
- Nothing runs PR code without a click for forks; **Record e2e video** for a fork asks
  `This runs code by @<author> from a fork. Continue?` first.
- P levels and their copy, verbatim:
  - `P0` "Blocker" — "Breaks something or is unsafe: data loss, security hole, crash. Don't merge."
  - `P1` "Must fix" — "A real bug or a missing case. Fix before merging."
  - `P2` "Should fix" — "Design, readability or test gap. Worth fixing, not blocking."
  - `P3` "Nit" — "Style or naming. Take it or leave it."
- PR description sent to models is truncated to 4,000 characters.
- Generated results and the reviewer's comments carry the head SHA they were made for. After Update, stale ones stay
  visible; comments/approved findings for an old SHA are **held out of Submit** until re-confirmed.
- Submit sends `commit_id` = session head SHA; if GitHub's head moved, Submit is blocked with
  `This PR has new commits: Update first`.
- Selecting a PR starts everything; selecting a different PR cancels the previous session's still-running runs.
- Code style: match surrounding code (comment density, naming); copy in sentence case; no new dependencies.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **PR whose head branch name already exists locally / fork PR with `main` as head** — must still fetch into
   `werk-review/pr-N` and never touch the user's branch. Test in Task 3.
2. **`gh` missing or not signed in** — PR list shows the existing "Install `gh`" style message; opening a PR fails
   with a readable error, no half-made worktree left behind. Test in Task 3 (cleanup on failure).
3. **Multi-line comments posted to GitHub** — today `postPullRequestReview` drops `startLine` and `PostPrReviewInput`
   (strict) rejects it. Must post `start_line`/`start_side`. Test in Task 2.
4. **Findings on lines outside the diff / deleted files** — GitHub rejects comments off the diff; approved findings
   must anchor to the diff hunk or be sent in the review body. Test in Task 9 (`toPostComments`).
5. **Switching PRs mid-run then switching back** — previous runs are cancelled, finished results kept, Resume restarts
   only unfinished ones. Test in Task 6.

---

## File Structure

Protocol (`packages/protocol/src/host-api/`)

- Modify `review.ts`: `FindingSeverity` + P levels; `ReviewGuide.summary?`; `ReviewFinding.sha?`;
  `SavedReviewComment.sha?`; new `PrSlot`, `PrSlots`; `ReviewState.prSlots?`.
- Create `pr-review.ts`: `PrReviewSession`, `PrDetails`, `P_LEVELS` copy table.
- Modify `inputs.ts`: `PostPrReviewInput` gains `startLine?`, `startSide?`, `commitId?`.
- Modify `ipc.ts`, `ipc-channels.ts`: PR review calls + `prReviewsChanged` event.
- Modify `types.ts`: `Worktree.reviewManaged?: boolean`.

Core (`packages/core/src/intelligence/models/`)

- Modify `review-guide.ts`, `review-prompts.ts`: guide output gains `summary`; `PR_GUIDE_SYSTEM`.

Host (`packages/host/`)

- Modify `src/git/branch-pr.ts`: `inspectPrForReview`, `prHeadSha`, `postPullRequestReview` fixes.
- Create `src/pr-review/pr-video.ts`: `hasPrVideo(body)`.
- Create `src/pr-review/review-worktree.ts`: fetch + hidden worktree create/remove.
- Create `src/pr-review/pr-reviews.ts`: `PrReviews` session lifecycle + run orchestration.
- Create `src/pr-review/pr-roles.ts`: PR reviewer role (P levels, fork variant), slot runner role, `report_pr_slot`.
- Create `src/handlers/pr-review-handlers.ts`; modify `src/create-host.ts`, `src/app-context.ts`,
  `src/threads/agent-review.ts`, `src/composition/tools.ts`, `src/stores/workspace/types.ts`.
- Create `skills/archify/` (vendored), `skills/pr-review/SKILL.md`.

Desktop renderer (`apps/desktop/src/renderer/src/`)

- Create `features/pr-review/`: `pr-review-logic.ts` (pure), `pr-review-page.tsx`, `pr-list.tsx`,
  `understand-tab.tsx`, `code-review-tab.tsx`, `p-level.tsx`, `use-pr-review.ts`, `index.ts`.
- Modify `app/app-rail.tsx`, `app/use-view.ts`, `app/main-page.tsx`, `app/app.tsx`, `features/changes/severity.ts`,
  `features/changes/use-review.ts`, sidebar filtering of `reviewManaged` worktrees (`features/sidebar/place-tree.tsx`).

Tests

- `packages/protocol/test/pr-review.test.ts`, `packages/host/test/branch-pr.test.ts`,
  `packages/host/test/pr-video.test.ts`, `packages/host/test/review-worktree.test.ts`,
  `packages/host/test/pr-reviews.test.ts`, `packages/host/test/pr-roles.test.ts`,
  `packages/core/test/review-guide.test.ts`, `apps/desktop/test/pr-review-logic.test.ts`.

---

### Task 1: Shared schemas (protocol)

**Files:**

- Modify: `packages/protocol/src/host-api/review.ts`, `packages/protocol/src/host-api/inputs.ts:316-331`,
  `packages/protocol/src/host-api/types.ts:199-218`
- Create: `packages/protocol/src/host-api/pr-review.ts`
- Test: `packages/protocol/test/pr-review.test.ts`

**Interfaces:**

- Produces:
  - `FindingSeverity = z.enum(['must','should','nit','good','P0','P1','P2','P3'])`
  - `ReviewGuide` adds `summary: z.string().max(4000).optional()`
  - `ReviewFinding` and `SavedReviewComment` add `sha: z.string().max(64).optional()`;
    `SavedReviewComment` adds `recheck: z.boolean().optional()`
  - `PrSlotState = z.enum(['working','done','not-needed','failed'])`;
    `PrSlot = z.object({state: PrSlotState, page: z.string().max(4096).optional(), reason: z.string().max(2000).optional(), sha: z.string().max(64)})`;
    `PrSlots = z.object({diagram: PrSlot.optional(), video: PrSlot.optional(), visual: z.boolean().optional(), hasVideo: z.boolean().optional()})`;
    `ReviewState` adds `prSlots: PrSlots.optional()`
  - `pr-review.ts`: `PrDetails = z.object({number, title, author, url, headRefName, baseRefName, headSha, body, isFork: z.boolean()})`;
    `PrReviewSession = z.object({threadId: z.string(), projectId: z.string(), worktreeId: z.string(), pr: PrDetails, openedAt: z.number(), latestHeadSha: z.string().optional()})`;
    `P_LEVELS: Record<'P0'|'P1'|'P2'|'P3', {label: string; meaning: string}>` with the Global Constraints copy.
  - `PostPrReviewInput.comments[]` adds `startLine?: int>=1`, `startSide?: 'LEFT'|'RIGHT'`; top level adds
    `commitId?: z.string().regex(/^[0-9a-f]{7,64}$/)`.
  - `Worktree.reviewManaged?: boolean` (doc comment: "Made by PR Review mode for one PR; never shown in the sidebar.")

- [ ] **Step 1: Write the failing test** `packages/protocol/test/pr-review.test.ts`

```ts
test('old saved reviews still parse and P levels are accepted', () => {
  assert.ok(ReviewState.safeParse({...EMPTY_REVIEW}).success);
  assert.ok(
    ReviewFinding.safeParse({
      id: 'f',
      path: 'a',
      startLine: 1,
      endLine: 1,
      severity: 'P0',
      title: 't',
      comment: 'c',
    }).success,
  );
  assert.equal(P_LEVELS.P0.label, 'Blocker');
  assert.equal(P_LEVELS.P3.meaning, 'Style or naming. Take it or leave it.');
});

test('PostPrReviewInput takes a multi-line comment and a commit id', () => {
  const r = PostPrReviewInput.safeParse({
    prNumber: 4,
    event: 'COMMENT',
    body: '',
    commitId: 'abc1234',
    comments: [
      {
        path: 'a.ts',
        line: 9,
        startLine: 7,
        startSide: 'RIGHT',
        side: 'RIGHT',
        body: 'x',
      },
    ],
  });
  assert.ok(r.success);
});
```

- [ ] **Step 2: Run to verify it fails**
      Run: `pnpm --filter @n8n-werk/protocol test` — Expected: FAIL (`P_LEVELS` not exported / strict object rejects
      `startLine`).
- [ ] **Step 3: Implement the schema changes listed under Produces.**
- [ ] **Step 4: Run to verify it passes** — same command, PASS; then `pnpm --filter @n8n-werk/protocol typecheck`.
- [ ] **Step 5: Commit** `feat(protocol): add PR review schemas and P-level findings`

---

### Task 2: GitHub helpers (`gh`)

**Files:**

- Modify: `packages/host/src/git/branch-pr.ts:700-790`
- Create: `packages/host/src/pr-review/pr-video.ts`
- Test: `packages/host/test/branch-pr.test.ts`, `packages/host/test/pr-video.test.ts`

**Interfaces:**

- Consumes: `PrDetails`, `PostPrReviewInput` (Task 1).
- Produces:
  - `parsePrDetails(json: string): PrDetails | null` (pure; fields from
    `gh pr view N --json number,title,author,url,headRefName,baseRefName,headRefOid,body,isCrossRepository`)
  - `inspectPrForReview(root: string, prNumber: number): Promise<PrDetails>` (throws a readable error when `gh`
    fails)
  - `prHeadSha(root: string, prNumber: number): Promise<string | null>`
  - `reviewPayload(input: PostPrReviewInput): object` (pure; what `postPullRequestReview` sends)
  - `hasPrVideo(body: string): boolean`

- [ ] **Step 1: Write the failing tests**

```ts
// branch-pr.test.ts
test('parsePrDetails reads a fork PR and keeps the body', () => {
  const d = parsePrDetails(
    JSON.stringify({
      number: 7,
      title: 'T',
      url: 'https://github.com/o/r/pull/7',
      author: {login: 'ana'},
      headRefName: 'main',
      baseRefName: 'main',
      headRefOid: 'a'.repeat(40),
      body: 'Hi',
      isCrossRepository: true,
    }),
  );
  assert.deepEqual(d, {
    number: 7,
    title: 'T',
    url: 'https://github.com/o/r/pull/7',
    author: 'ana',
    headRefName: 'main',
    baseRefName: 'main',
    headSha: 'a'.repeat(40),
    body: 'Hi',
    isFork: true,
  });
  assert.equal(parsePrDetails('{}'), null);
});

test('reviewPayload posts multi-line comments and pins the commit', () => {
  const p = reviewPayload({
    prNumber: 1,
    event: 'COMMENT',
    body: '',
    commitId: 'abc1234',
    comments: [
      {
        path: 'a',
        line: 9,
        startLine: 7,
        startSide: 'RIGHT',
        side: 'RIGHT',
        body: 'x',
      },
    ],
  });
  assert.deepEqual(p, {
    event: 'COMMENT',
    commit_id: 'abc1234',
    comments: [
      {
        path: 'a',
        line: 9,
        side: 'RIGHT',
        start_line: 7,
        start_side: 'RIGHT',
        body: 'x',
      },
    ],
  });
});

// pr-video.test.ts
test('hasPrVideo spots attached and linked videos only', () => {
  assert.ok(hasPrVideo('https://github.com/user-attachments/assets/0b1c-…'));
  assert.ok(hasPrVideo('see demo.mp4'));
  assert.ok(hasPrVideo('<video src="x.webm"></video>'));
  assert.ok(hasPrVideo('[clip](https://x.dev/a.mov)'));
  assert.equal(
    hasPrVideo(
      'screenshot.png and https://github.com/user-attachments/files/1/log.txt',
    ),
    false,
  );
});
```

Note: a bare `user-attachments/assets/<uuid>` link with no extension is what GitHub produces for uploaded videos
(images render as `<img>`), so treat a bare `assets/` link **not** inside `![…](…)` or `<img>` as a video.

- [ ] **Step 2: Run** `pnpm --filter @n8n-werk/host exec node --import tsx --import ./raw-loader.mjs --test test/branch-pr.test.ts test/pr-video.test.ts`
      — Expected: FAIL (not exported).
- [ ] **Step 3: Implement** the Produces list; `postPullRequestReview` builds its body with `reviewPayload`.
- [ ] **Step 4: Run** same command — PASS.
- [ ] **Step 5: Commit** `feat(host): read PR details for review and post multi-line, commit-pinned reviews`

---

### Task 3: Hidden review worktree

**Files:**

- Create: `packages/host/src/pr-review/review-worktree.ts`
- Modify: `packages/host/src/stores/workspace/types.ts` (thread meta `prReview?: {prNumber: number}`),
  sidebar/workspace filtering so `reviewManaged` worktrees and `prReview` threads are hidden wherever `reviewOf`
  threads are hidden (`packages/host/src/stores/workspace/thread-index.ts:132` and the `!meta.reviewOf` checks in
  `packages/host/src/app-context.ts`), `apps/desktop/src/renderer/src/features/sidebar/place-tree.tsx:514`
- Test: `packages/host/test/review-worktree.test.ts`

**Interfaces:**

- Consumes: `wt.existingBranchWorktrees(roots, dir, existing, g, copy)`, `worktreePlaces(ctx)`, `PrDetails`.
- Produces:
  - `reviewBranch(prNumber: number): string` → `werk-review/pr-${prNumber}`
  - `fetchPrHead(root: string, prNumber: number, g: Git, into: 'branch' | 'remote' = 'branch'): Promise<void>` —
    `git fetch -f origin pull/N/head:<ref>` where `<ref>` is `refs/heads/werk-review/pr-N` (first open) or
    `refs/remotes/werk-review/pr-N` (Update, Task 6); also `git fetch origin <baseRefName>`.
  - `createReviewWorktree(ctx: AppContext, projectId: string, pr: PrDetails): Promise<StoredWorktree>` — local
    machine only; calls `existingBranchWorktrees(..., copy = [])`; stores with `reviewManaged: true`; on any failure
    removes what it created and rethrows.
  - `removeReviewWorktree(ctx: AppContext, projectId: string, worktreeId: string): Promise<void>` — removes the
    worktree folder **and** deletes branch `werk-review/pr-N`.
  - `isHiddenThread(meta: {reviewOf?: string; prReview?: unknown}): boolean` used by every filter above.

- [ ] **Step 1: Write the failing tests** (real git in a temp dir; build an "origin" bare repo with a
      `refs/pull/3/head` ref pointing at a commit on a branch named `main`, and a local clone that also has `main`)

```ts
test('fetchPrHead puts the PR head on werk-review/pr-N without touching a same-named local branch', async () => {
  const {clone, prSha, mainSha} = await repoWithPr(3);
  await fetchPrHead(clone, 3, localRepos);
  assert.equal(await revParse(clone, 'werk-review/pr-3'), prSha);
  assert.equal(await revParse(clone, 'main'), mainSha);
});

test('the review worktree gets no copied ignored files', async () => {
  const {clone} = await repoWithPr(3, {ignoredFile: '.env'});
  const dir = await makeReviewCheckout(clone, 3); // thin wrapper over existingBranchWorktrees with copy: []
  assert.equal(existsSync(join(dir, '.env')), false);
});

test('isHiddenThread hides reviewer and PR review threads only', () => {
  assert.ok(isHiddenThread({reviewOf: 't'}));
  assert.ok(isHiddenThread({prReview: {prNumber: 1}}));
  assert.equal(isHiddenThread({}), false);
});
```

- [ ] **Step 2: Run** `... --test test/review-worktree.test.ts` — FAIL.
- [ ] **Step 3: Implement** the Produces list; replace the existing `!meta.reviewOf` hiding checks with
      `!isHiddenThread(meta)`, and skip `reviewManaged` worktrees in the sidebar's place tree.
- [ ] **Step 4: Run** the test file plus `test/worktrees.test.ts test/worktree-service.test.ts` — PASS.
- [ ] **Step 5: Commit** `feat(host): hidden mode-owned worktree for PR review`

---

### Task 4: Guide with a PR summary (core)

**Files:**

- Modify: `packages/core/src/intelligence/models/review-guide.ts:13-45`,
  `packages/core/src/intelligence/models/review-prompts.ts`, `packages/host/src/threads/review.ts:337-380`
- Test: `packages/core/test/review-guide.test.ts`

**Interfaces:**

- Produces: `generateReviewGuideSteps(opts & {withSummary?: boolean}): Promise<{summary?: string; steps: ReviewGuideSteps}>`
  (breaking: callers read `.steps`). With `withSummary`, the schema adds `summary: z.string()` and the system prompt
  appends: "Also write `summary`: two to four sentences on what the pull request is for and how it goes about it,
  for someone who hasn't read it." Host `generateReviewGuide` passes `withSummary: true` when the thread has
  `prReview`, and saves `summary` on `ReviewGuide`.
- Host `scopeContext` (`create-host.ts:64`) appends `PR description:\n<body truncated to 4000 chars>` when the thread
  has a session (read from Task 6's `PrReviews.session(threadId)`; until Task 6 lands, guard with optional chaining).

- [ ] **Step 1: Write the failing test** using the `ai` SDK's `MockLanguageModelV2` (already used in core tests; grep
      `MockLanguageModel` in `packages/core/test`) returning `{"summary":"S","steps":[]}`:

```ts
test('generateReviewGuideSteps returns the summary when asked', async () => {
  const out = await generateReviewGuideSteps({
    model: mock('{"summary":"S","steps":[]}'),
    conversation: '',
    diff: '',
    paths: [],
    withSummary: true,
  });
  assert.equal(out.summary, 'S');
  assert.deepEqual(out.steps, []);
});
```

- [ ] **Step 2: Run** `pnpm --filter @n8n-werk/core exec node --import tsx --test test/review-guide.test.ts` — FAIL.
- [ ] **Step 3: Implement**; update the host caller.
- [ ] **Step 4: Run** the core test, `pnpm --filter @n8n-werk/host exec node --import tsx --import ./raw-loader.mjs --test test/review.test.ts`, and `pnpm turbo typecheck --filter=@n8n-werk/core --filter=@n8n-werk/host` — PASS.
- [ ] **Step 5: Commit** `feat(core): guide can summarize a pull request's goal`

---

### Task 5: PR reviewer roles and slot reporting

**Files:**

- Create: `packages/host/src/pr-review/pr-roles.ts`
- Modify: `packages/host/src/threads/agent-review.ts` (`start` accepts `opts?: {pr?: {isFork: boolean}}`, writes
  `sha` on findings), `packages/host/src/composition/tools.ts:76-240` (pick session by thread meta)
- Test: `packages/host/test/pr-roles.test.ts`

**Interfaces:**

- Consumes: `P_LEVELS`, `PrSlots` (Task 1), `READING_TOOLS`, `refuse` (export them from `agent-review.ts`).
- Produces:
  - `prReviewerSession(isFork: boolean): {role: AgentRole; tools: Tools; askApproval: AskApproval; memory: false}` —
    role is `REVIEWER_ROLE` with the severity bullet replaced by the P-level table (labels + meanings verbatim) and
    "the conversation" replaced by "the pull request's description"; fork variant has tools filtered to
    `read_file`, `list_files`, `search` (and other non-shell readers present in `builtinTools`) and drops the
    "Check rather than guess: run…" bullet.
  - Thread meta `reviewMode?: 'pr' | 'pr-fork' | 'slots'` set by `AgentReviews.start` / Task 6 so `tools.ts` picks
    `reviewerSession`, `prReviewerSession(false|true)` or `slotRunnerSession(...)`.
  - `REPORT_PR_SLOT = 'report_pr_slot'` tool: input `{slot: 'diagram'|'video', state: PrSlotState, page?: string,
    reason?: string, visual?: boolean, hasVideo?: boolean}`; writes `ReviewState.prSlots` on the **session** thread
    (the parent) with the session's head SHA, and pushes `reviewChanged`.
  - `slotRunnerSession(kind: 'diagram' | 'video', isFork: boolean): {role; tools; askApproval; memory: false}`:
    - `diagram`: `read_file`, `list_files`, `search`, `write_file`, `run_command` (+ `command_output`), the display
      tools (`show_page`) and `report_pr_slot`; `policy: 'auto'`. For **forks** its `askApproval` approves only
      commands whose first two words are `node <appDir>/archify/bin/…` and refuses all others (archify is our code;
      the PR's is not run). Same-repo: `refuse` as the reviewer does.
    - `video`: all built-in tools, `policy: 'auto'`, `askApproval` approves everything (the click was the approval).
  - `allowArchifyOnly(appSkillsDir: string): AskApproval` (exported for the test).
- `FindingInput.severity` for PR roles is `z.enum(['P0','P1','P2','P3'])`.

- [ ] **Step 1: Write the failing tests**

```ts
test('fork reviewer cannot run commands and is not told to', () => {
  const s = prReviewerSession(true);
  assert.equal('run_command' in s.tools, false);
  assert.doesNotMatch(JSON.stringify(s.role), /typecheck, linter or tests/);
  assert.match(JSON.stringify(s.role), /Breaks something or is unsafe/);
});

test('fork diagram runner may run archify and nothing else', async () => {
  const ask = allowArchifyOnly('/app/skills');
  assert.equal(
    (await ask(cmd('node /app/skills/archify/bin/archify.mjs render x.json')))
      .approved,
    true,
  );
  assert.equal((await ask(cmd('pnpm install'))).approved, false);
  assert.equal((await ask(cmd('node scripts/postinstall.js'))).approved, false);
});

test('same-repo reviewer keeps the shell but no file-writing tools', () => {
  const s = prReviewerSession(false);
  assert.ok('run_command' in s.tools);
  for (const t of ['edit_file', 'multi_edit', 'write_file'])
    assert.equal(t in s.tools, false);
});
```

- [ ] **Step 2: Run** `... --test test/pr-roles.test.ts` — FAIL.
- [ ] **Step 3: Implement** the Produces list.
- [ ] **Step 4: Run** the test + `pnpm --filter @n8n-werk/host typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(host): P-level PR reviewer with fork-safe tools and slot reporting`

---

### Task 6: Session lifecycle and run orchestration

**Files:**

- Create: `packages/host/src/pr-review/pr-reviews.ts`, `packages/host/src/handlers/pr-review-handlers.ts`
- Modify: `packages/host/src/app-context.ts` (`readonly prReviews = new PrReviews(this)`),
  `packages/host/src/create-host.ts` (spread handlers), `packages/protocol/src/host-api/ipc.ts`,
  `packages/protocol/src/host-api/ipc-channels.ts`
- Create: `packages/host/skills/pr-review/SKILL.md`; vendor `packages/host/skills/archify/` from archify 3.0 (copy
  `SKILL.md`, `LICENSE`, `THIRD_PARTY_NOTICES.md`, `bin/`, `renderers/`, `references/`, `schemas/`, `assets/`,
  `recipes/`, `brand-marks/`, `package.json`; **not** `test/`, `examples/`, `node_modules/`).
- Test: `packages/host/test/pr-reviews.test.ts`

**Interfaces:**

- Consumes: Tasks 1–5.
- Produces (IPC, all `returns<…>()(z.tuple([...]))` in `ipc.ts`, channels `review:pr-*`):
  - `listPrReviews(projectId) → PrReviewSession[]`
  - `openPrReview(projectId, prNumber) → PrReviewSession` — reuses an existing session for that PR; otherwise
    `inspectPrForReview` → `createReviewWorktree` → hidden thread (`prReview: {prNumber}`, worktreeId) → writes
    `pr-session.json` in the thread's attachments dir. Then `activate(threadId)`.
  - `activate(threadId)` (internal, also on reopen): cancels runs of the previously active session
    (`agentReviews.stop`, cancel slot threads), then starts whatever has no result for the session SHA:
    guide (`generateReviewGuide` with scope `{base: 'origin/<baseRefName>'}`), agent review
    (`agentReviews.start(..., {pr: {isFork}})`), slot run `diagram` (sets `prSlots.diagram = working`).
    Finished results are kept (Resume = activate).
  - `recordPrVideo(threadId) → void` — starts slot run `video`. The fork confirmation is the renderer's (Task 8).
  - `checkPrReview(threadId) → {latestHeadSha: string | null}` — `prHeadSha`; stores `latestHeadSha`.
  - `updatePrReview(threadId) → PrReviewSession` — refuses while a run is active in the session; `fetchPrHead` into
    `refs/remotes/werk-review/pr-N` (a branch checked out in a worktree can't be force-fetched), then
    `git -C <worktree> reset --hard refs/remotes/werk-review/pr-N` (the worktree holds no user work), set
    `pr.headSha`; marks
    `recheck: true` on comments whose `sha` differs; generated results stay (stale by SHA).
  - `closePrReview(threadId) → void` — stop runs, delete reviewer + slot threads, the session thread, and
    `removeReviewWorktree`.
  - Event `prReviewsChanged: {projectId: string}`.
- Slot run prompt (`diagram`): "Load the archify skill. Draw what this pull request changes (flow, sequence or
  architecture, your pick) from the diff and the files. Write it in this thread's pages folder and show it with
  show_page. Then decide whether the PR changes a web UI and whether its description already has a video, and report
  both with report_pr_slot: slot diagram (done + page, or failed + reason), and slot video as not-needed with a
  reason when it isn't visual or has a video." `hasPrVideo(body)` result is passed in the prompt as a hint.
- Slot run prompt (`video`): Board Proof rules (`board.ts:131`) for authentic capture, writing to the pages folder
  `proof/`, then `report_pr_slot` video done/failed.

- [ ] **Step 1: Write the failing tests** with a fake `AppContext` slice (store, agentReviews, threads) as
      `packages/host/test/board.test.ts` does:

```ts
test('opening a second PR stops the first session's running work and keeps its results', async () => {
  const h = await prHarness();             // stubs inspectPrForReview/createReviewWorktree/startTurn
  const a = await h.prReviews.open('p1', 1);
  h.finishGuide(a.threadId);
  await h.prReviews.open('p1', 2);
  assert.deepEqual(h.stopped, [a.threadId]);              // agent review + slot runs cancelled
  assert.ok((await h.review(a.threadId)).guide);          // kept
});

test('reopening resumes only what did not finish', async () => {
  const h = await prHarness();
  const a = await h.prReviews.open('p1', 1);
  h.finishGuide(a.threadId);
  await h.prReviews.open('p1', 2);
  await h.prReviews.open('p1', 1);
  assert.deepEqual(h.started(a.threadId), ['guide', 'agent-review', 'diagram', 'agent-review', 'diagram']);
});

test('update marks comments from the old head for re-check', async () => { /* sha 'aaa' → 'bbb', recheck true */ });

test('a failed open leaves no worktree or thread behind', async () => { /* createReviewWorktree throws */ });
```

- [ ] **Step 2: Run** `... --test test/pr-reviews.test.ts` — FAIL.
- [ ] **Step 3: Implement** `PrReviews`, the handlers, IPC entries, the two skills.
- [ ] **Step 4: Run** the test, `pnpm --filter @n8n-werk/host test`, `pnpm turbo typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(host): PR review sessions with background guide, review and diagram runs`

---

### Task 7: Renderer logic (pure)

**Files:**

- Create: `apps/desktop/src/renderer/src/features/pr-review/pr-review-logic.ts`
- Modify: `apps/desktop/src/renderer/src/features/changes/severity.ts` (add P0–P3 entries: P0 `bg-error-ink`,
  P1 `bg-error-ink`/soft pill, P2 `bg-warning-ink`, P3 hairline; labels `P0 Blocker` etc.)
- Test: `apps/desktop/test/pr-review-logic.test.ts`

**Interfaces:**

- Produces:
  - `groupPrs(prs: PullRequestChoice[]): {group: 'Review requested' | 'Yours' | 'All open'; prs: PullRequestChoice[]}[]`
  - `undecided(findings: ReviewFinding[], level?: 'P0'|'P1'|'P2'|'P3'): ReviewFinding[]`
  - `levelCounts(findings: ReviewFinding[]): Record<'P0'|'P1'|'P2'|'P3', number>`
  - `submittable(comments: SavedReviewComment[], headSha: string): {send: SavedReviewComment[]; held: SavedReviewComment[]}`
    — held = `recheck` or `sha !== headSha`.
  - `slotView(slot: PrSlot | undefined, headSha: string): {state: PrSlotState | 'idle'; stale: boolean; reason?: string}`
  - `submitBlock(headSha: string, latestHeadSha: string | undefined): string | null` →
    `'This PR has new commits: Update first'` when they differ.

- [ ] **Step 1: Write the failing tests**

```ts
test('approve-all targets undecided findings at the filtered level', () => {
  const f = [
    find('a', 'P0'),
    find('b', 'P2'),
    {...find('c', 'P2'), decision: 'dismissed'},
  ];
  assert.deepEqual(
    undecided(f, 'P2').map(x => x.id),
    ['b'],
  );
  assert.deepEqual(
    undecided(f).map(x => x.id),
    ['a', 'b'],
  );
});

test('comments from an older head are held out of submit', () => {
  const {send, held} = submittable(
    [cmt('1', 'new'), cmt('2', 'old'), {...cmt('3', 'new'), recheck: true}],
    'new',
  );
  assert.deepEqual(
    send.map(c => c.id),
    ['1'],
  );
  assert.deepEqual(
    held.map(c => c.id),
    ['2', '3'],
  );
});

test('submit is blocked when GitHub moved on', () => {
  assert.equal(submitBlock('a', 'b'), 'This PR has new commits: Update first');
  assert.equal(submitBlock('a', 'a'), null);
  assert.equal(submitBlock('a', undefined), null);
});
```

- [ ] **Step 2: Run** `pnpm --filter ./apps/desktop exec node --import tsx --import @n8n-werk/host/raw-loader --test test/pr-review-logic.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(desktop): PR review logic for approvals, staleness and submit`

---

### Task 8: PR Review rail page and Understand tab

**Files:**

- Create: `features/pr-review/{pr-review-page.tsx,pr-list.tsx,understand-tab.tsx,use-pr-review.ts,index.ts}`
- Modify: `app/use-view.ts:27-30` (`page: … | 'pr-review'`), `app/app-rail.tsx` (rail button "PR Review", icon
  `GitPullRequestIcon` from lucide-react, below Tasks), `app/main-page.tsx` (`case 'pr-review'`), `app/app.tsx`
  (`openPrReview` like `openTodos:2471`), `features/changes/use-review.ts` (add
  `decideFindings(ids: string[], decision: 'added' | 'dismissed')` doing one `update`)

**Interfaces:**

- Consumes: IPC from Task 6, logic from Task 7, `useReview` for the session thread.
- Produces: `PrReviewPage({projectId}: {projectId: string | null})`; `usePrReview(projectId)` →
  `{prs, sessions, active, open(prNumber), update(), close(), recordVideo()}`.

Behavior to build (no test framework for components; verified in Task 10):

- Left: project picker (current project default), filter box (accepts `#N`, `N`, URL — reuse
  `parsePrNumber`/`matchesPr` by exporting them from `new-worktree-dialog.tsx`), `groupPrs` groups.
- Right header: `#N title`, author, fork badge when `isFork`, **Update** when `latestHeadSha` differs, **Done**.
- Tabs **Understand** (default) / **Code review** (badge: running spinner or `levelCounts` total).
- Understand: Summary (`guide.summary`), Files (guide steps flattened in order; each row `path` + `note`, click →
  Code review scrolled to that file), Architecture (`prSlots.diagram` page inline via the existing page iframe used
  by `show_page` tabs), Video (`hasVideo` → link to PR; `visual && !hasVideo` → **Record e2e video**, with
  `window.confirm`-style app dialog for forks using the Global Constraints copy; else "Not needed: <reason>").
  Each block uses `slotView` for working / done / not needed / failed (Retry) / stale (Regenerate).

- [ ] **Step 1:** Implement; run `pnpm --filter ./apps/desktop typecheck` — PASS.
- [ ] **Step 2:** `pnpm lint` on changed files — PASS.
- [ ] **Step 3: Commit** `feat(desktop): PR Review rail page with Understand tab`

---

### Task 9: Code review tab

**Files:**

- Create: `features/pr-review/code-review-tab.tsx`, `features/pr-review/p-level.tsx`
- Modify: `features/changes/changes-page.tsx` (`ReviewMenu` accepts `commitId?`, `held?: number`,
  `blocked?: string | null`; comments map adds `startSide`), `features/pr-review/pr-review-logic.ts` (add
  `toPostComments`)
- Test: `apps/desktop/test/pr-review-logic.test.ts` (add)

**Interfaces:**

- Consumes: `ChangesPage` pieces (diff viewer, `FindingNotes`, `ReviewMenu`), Task 7 logic, `decideFindings`.
- Produces: `toPostComments(comments: SavedReviewComment[], diffs: Map<string, LoadedDiff>): {comments: PostPrReviewInput['comments']; body: string}`
  — a comment whose lines aren't in the PR diff moves into the review body as `**path:line** text`.

- [ ] **Step 1: Write the failing test**

```ts
test('comments off the diff go into the review body', () => {
  const r = toPostComments(
    [cmt('1', 'x', {path: 'a.ts', startLine: 900, endLine: 900})],
    diffsWith('a.ts', [1, 20]),
  );
  assert.equal(r.comments.length, 0);
  assert.match(r.body, /\*\*a\.ts:900\*\*/);
});
```

- [ ] **Step 2: Run** — FAIL. **Step 3:** implement `toPostComments` — PASS.
- [ ] **Step 4: Build the tab:** PR diff via the session thread's branch scope (`{base: 'origin/<baseRefName>'}`),
      files ordered as Understand, each card topped with its note; findings with `PLevel` chip (tooltip = meaning),
      Approve (`'added'`) / Reject (`'dismissed'`); toolbar with `levelCounts`, level filter, **Approve all** →
      `decideFindings(undecided(f, filter).map(x => x.id), 'added')`; `ReviewMenu` forced to GitHub destination
      with `commitId = session.pr.headSha`, `held` count from `submittable`, `blocked` from `submitBlock`; after
      posting, offer **Done**.
- [ ] **Step 5:** `pnpm --filter ./apps/desktop typecheck && pnpm --filter ./apps/desktop test` — PASS.
- [ ] **Step 6: Commit** `feat(desktop): Code review tab with P-level findings and approve all`

---

### Task 10: End-to-end verification

**Files:** none new (evidence under `.verify/` per the skill).

- [ ] **Step 1:** Load `.agents/skills/verify-werk/SKILL.md` and follow it: `pnpm werkctl launch --fresh --task pr-review`.
- [ ] **Step 2:** Drive: rail → PR Review → pick a PR of this repo → Understand shows summary + notes; wait for
      diagram; Code review shows findings with P chips; Approve all; Submit is disabled with the held count when a
      comment is stale. Screenshot each.
- [ ] **Step 3:** Confirm side effects: `git worktree list` shows the review worktree only while the session is
      open; after **Done**, folder and `werk-review/pr-N` are gone; sidebar never listed it.
- [ ] **Step 4:** Run `pnpm turbo typecheck test` — PASS. Record results in the PR description.
- [ ] **Step 5: Commit** any fixes found, `fix(pr-review): …`.
