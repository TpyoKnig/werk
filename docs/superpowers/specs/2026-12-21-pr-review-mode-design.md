# PR Review mode — design

Date: 2026-12-21
Status: draft, awaiting approval

## Intent

Make pull requests easier to understand and faster to review. Werk gets a dedicated **PR Review mode** built around
one GitHub PR at a time, not around a thread's local diff. The reviewer picks a PR from a list, first **understands**
it (summary, file-by-file notes, architecture diagram, video), then moves to **code review**, where an agent's
findings are already waiting on the diff to approve or reject.

Success: within a minute of picking a PR the reviewer can say what it does and where to look, and when they reach
the code review the agent's findings are ready, so they spend their time deciding rather than hunting.

## What exists today (reused)

| Need                                       | Already there                                                                                                                                                                        |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| List a project's open PRs, grouped         | `listPullRequests` → `PullRequestChoice[]` (Review requested / Yours / All open), used by `new-worktree-dialog.tsx`.                                                                 |
| Fetch a PR into a worktree                 | `createWorktree({pr})` fetches `pull/N/head` (`host/src/worktrees/worktree-service.ts:1022`). Local only.                                                                            |
| PR metadata incl. base branch              | `inspectPullRequest` returns `headRefName`, `baseRefName`, title; `gh pr view` fields in `host/src/git/branch-pr.ts`.                                                                |
| Per-file notes in reading order            | Guide: `generateReviewGuideSteps` (`core/src/intelligence/models/review-guide.ts`), `ReviewGuideStep.files[].note`.                                                                  |
| Background agent review with line findings | `AgentReviews` (`host/src/threads/agent-review.ts`): a hidden thread reads the change, may run commands, reports `ReviewFinding`s; findings have `decision: 'added' \| 'dismissed'`. |
| Diff viewer with line comments             | `features/changes/diff-viewer.tsx`, `changes-page.tsx`.                                                                                                                              |
| Post a review to GitHub                    | `postPrReview` → `postPullRequestReview` (Comment / Approve / Request changes, inline comments).                                                                                     |
| Real e2e video capture                     | Board Proof stage rules (`protocol/src/host-api/board.ts:131`), Playwright browser (`host/src/node/playwright-browser.ts`), `show_page`.                                             |
| Bundled skills                             | `packages/host/skills/<name>/SKILL.md` ship with the app.                                                                                                                            |
| Top-level destinations                     | App rail (`app/app-rail.tsx`, `RailView`: home, bots, project, todos, memory, scratchpad, settings, mod).                                                                            |

## Goals

1. **PR Review rail destination.** A new rail item opens PR Review mode: a left list of the open PRs for the selected
   project (existing groups: Review requested, Yours, All open), and the selected PR on the right. No URL pasting
   needed; pasting a URL or `#N` into the list's filter still works (existing parser).
2. **Tabs per PR, in order**: **Overview** (default), **Understand**, **Architecture**, then **Code review**. A PR
   shows the moment it's clicked: nothing on screen waits for its worktree, its summary, its review or its diagram.

   **Overview** shows what GitHub says the PR is: title, number, author, head → base branches, draft and fork badges,
   a GitHub link, the files changed with their line counts, and the **description as Markdown** (raw HTML dropped, as
   for other GitHub text). Title, author and branches come from the list's item at the click; the description and
   files come from GitHub a moment later (`getPrDetails`, no git), before the session exists.

3. **Understand** shows, top to bottom:
   - **Summary**: what the PR is for and how it goes about it (2–4 sentences).
   - **Files**: every changed file with a one-line note on what its change does, in reading order (core first),
     each linking to that file in Code review.
   - **Video**: the PR's own video if its description has one; otherwise, for a visual (web UI) PR, a
     **Record e2e video** button; otherwise "not needed: <reason>".

   **Architecture**, a tab of its own, shows an interactive archify diagram of what the PR changes. It's drawn in the
   background from when the PR is selected; opening the tab starts nothing, and its trigger spins while it's drawn.

4. **Code review** shows the PR diff with the agent's findings on their lines, plus the reviewer's own comments, and
   posts the review to GitHub. It opens at once on **GitHub's diff**: each file's patch from
   `pulls/N/files` (`getPrFiles`, no git, up to GitHub's 3000 files), drawn read-only in the same Monaco card. Once the
   PR is fetched, each file's **local diff swaps in place**, a few files per request, keeping the card's height and the
   scroll position. A file with no patch (binary, too big) says "Diff available once the PR is fetched" until then. A
   diff still missing after 15 s says "Couldn't load this diff" with Retry. Commenting and Submit open once the PR is
   **fetched** (they need only its head and the diff), not once it's checked out; findings come with the agent
   review, which starts once its files are on disk.
5. **Background agent review** starts when a PR is selected, so findings are ready by the time the reviewer opens
   Code review.
6. **Findings have levels**, each shown with its meaning, and an **Approve** / **Reject** per finding plus
   **Approve all**. The UI shows the level with its [Conventional Comments](https://conventionalcomments.org) name
   (Blocker, Issue, Suggestion, Nitpick); the P0–P3 codes are only the stored values and the agent's
   vocabulary:

   | Level         | Meaning                                                                      |
   | ------------- | ---------------------------------------------------------------------------- |
   | P0 Blocker    | Breaks something or is unsafe: data loss, security hole, crash. Don't merge. |
   | P1 Issue      | A real bug or a missing case. Fix before merging.                            |
   | P2 Suggestion | Design, readability or test gap. Worth fixing, not blocking.                 |
   | P3 Nitpick    | Style or naming. Take it or leave it.                                        |

   Approve turns a finding into a pending GitHub review comment (editable) that starts with the level's label in bold,
   then the title, a blank line and the comment: `**blocker:** …`, `**issue:** …`, `**suggestion:** …` or
   `**nitpick:** …`. Comments the user writes get no label. Reject dismisses it. Approve all approves
   every undecided finding currently shown.

## Non-goals

- Creating or editing PRs.
- Cloud placement (PR fetch is local-only today).
- Replacing today's thread Changes page or its agent review; those stay as they are.
- Video for non-web changes (CLI, backend-only, desktop-native).

## Anti-goals

- The reviewer waiting on the agent before they can read anything: Understand's summary and notes must appear
  first, the rest fills in.
- Running a **fork** PR's code without a click: for forks, only **Record e2e video** runs it. Same-repo PRs may
  have their checks run by the background reviewer (see §3).
- The review worktree showing up as a user worktree, or the agent editing the PR's files.
- Fabricated visuals: no hand-made HTML mockups posing as the app. If recording isn't possible, say why.

## Approaches considered

- **A. Hidden review worktree (chosen).** Selecting a PR fetches it into a worktree the mode owns (not in the
  sidebar, removed when the review is closed). Diff = PR head vs PR base, so it matches GitHub. All generation and
  the agent review run on those files; reuses the diff viewer, agent review, findings and GitHub posting.
  Cost: a `git fetch` per PR and disk; dependencies only on Record.
- **B. Everything from the GitHub API.** No local copy; the agent reads code over API calls (slow, less context);
  video still needs a checkout, so two code paths.
- **C. A normal thread with a review flag.** The mode as a skin over the Changes page. Cheapest, but keeps the PR
  secondary to a thread's local diff, which is what the user rejected.

The user picked A.

## Design

### 1. Review session

- **Selecting a PR starts everything (user decision).** Selecting a PR in the list creates (or reopens) a **PR review
  session** keyed by `(projectId, prNumber)` and immediately starts the fetch, the fast pass, the agent review and the
  diagram run. **Selecting a different PR cancels the previous PR's still-running runs** (results already produced
  are kept; reopening that PR offers **Resume**, which restarts only what didn't finish). One PR is active at a time.
- **The open path is short.** The `gh pr view` (details, description and files, cached ~15 s so the window's read and
  the open ask once) and GitHub's patches (`getPrFiles`, kept per PR and head) run alongside the fetch of
  `pull/N/head`, which takes the base branch the PR list gave along in the same fetch; the base GitHub gives is fetched
  after only when it differs.
- **Fetch, then check out in the background.** On a large repository the checkout is most of the wait (n8n: ~1 s to
  fetch, 10–25 s to check out 40k files). So the worktree is added with `--no-checkout` right after the fetch, and the
  session (thread, `pr-session.json` with `stage: 'fetched'`, head SHA from the fetched branch) is made then: its diff
  reads from git objects, so diffs, comments and Submit work at once. The files are then checked out in the background
  (`git reset --hard`); once they're there the session is `ready` and only then do the guide, agent review
  and diagram start, since they read files. A failed checkout is `failed`, says why in the header with **Retry**
  (Resume), and starts no run; Update, which checks out the new head, also clears it. **Done** during the checkout
  stops it and removes the half-made worktree. A checkout the app stopped mid-way shows as failed at the next start.
  Regenerate, Retry diagram and Record video are refused until the session is `ready`.
- **Nothing the PR ships runs while git handles it.** A relative `core.hooksPath` (husky's `.husky/_`) would find hooks
  in the PR's own checkout, and `reference-transaction` fires on any ref change. So every git command that writes to
  the review worktree or its refs (the fetch into `werk-review/*`, `worktree add`, the checkout, Update's reset,
  removal's `worktree remove`, `branch -D` and `update-ref -d`) runs with `core.hooksPath=/dev/null`,
  `core.fsmonitor=false`, `submodule.recurse=false`, `core.attributesFile=/dev/null` and Git LFS's filters off; the
  local ones also with `protocol.file.allow=never`, the fetch with `fetch.recurseSubmodules=false` (a local-path origin
  must still work). Still open: filter, textconv and merge drivers the user's own config defines, which the PR's
  in-tree `.gitattributes` can name; system and global config stay, for the fetch's credential helpers.
- A session owns:
  - a **hidden worktree** on the PR head, fetched from `pull/N/head` into a mode-owned branch (e.g.
    `werk-review/pr-N`), placed outside the user's worktree list. **It never gets the `worktreeCopy` files**
    (`.env` and other ignored files copied from the main checkout): PR code must never see the user's local secrets.
    (My call.)
  - a **hidden thread** bound to that worktree, used as the home for the review state and as the parent of the agent
    review run (so `ReviewState`, `AgentReviews`, guide generation and usage metering work unchanged);
  - the PR's metadata at fetch time: number, title, author, URL, base branch, head SHA, description, and whether the
    head is in this repo or a **fork** (`isCrossRepository` from `gh`).
- Sessions left open survive restarts; closing one (**Done**) removes its hidden worktree, thread and everything
  generated for it. The diagram and video live in the hidden worktree's untracked pages folder
  (`.n8n-werk/pages`), so they go with it. (My call.)
- The diff scope is fixed to **PR base (`origin/<baseRefName>` merge-base) → PR head**. No base picker in this mode.
- Reopening a session whose PR head moved on GitHub shows "New commits on this PR" with **Update**, which re-fetches
  and marks all generated results stale until regenerated (see §5).
- Closing a review is explicit: **Done** in the header, offered again after posting.

### 2. Overview and Understand

- **Overview** is shown from the click (Goals §2). Before the session exists, Understand and Architecture show their
  working states ("Reading the PR…", "Getting the PR ready…"), not "not made".
- **Fast pass** (starts immediately on first open): one structured model call, extending guide generation, with the
  PR title, description (≤4,000 chars), commits and the diff as context. Output: `summary` plus the existing steps
  with per-file `note`s. Shown as Summary and Files within ~30 s.
- **Diagram** (starts after the fast pass, background): an agent run in the hidden thread loads a bundled **archify**
  skill and writes the diagram to the thread's pages folder (never the worktree), shown in the **Architecture** tab.
  The tab says what the run is doing (drawing / done / failed with reason and Retry / stale / not started); done, the
  diagram fills the tab and pans and zooms inside its own frame, which ignores the page's reported height (an archify
  page lays itself out against its viewport, so following that height made the frame bounce).
- **Video verdict** (same background run): decides whether the PR changes a web UI and whether the description
  already has a video (GitHub user-attachments video, `.mp4`/`.mov`/`.webm` link, `<video>`). Reports a verdict;
  runs nothing.
- **Record e2e video** (click only): a separate agent run installs dependencies, starts the app from the hidden
  worktree, drives the changed flow in the browser, records it, and shows it inline. Failure shows the reason.
  For a **fork** PR the click first asks "This runs code by @author from a fork. Continue?". The click is the
  approval: the run may install and run commands in the hidden worktree without further prompts. (My call.)
- Each block shows its own state: working / done / not needed (reason) / failed (reason, Retry).

### 3. Background agent review

- Starts on select alongside the fast pass (needs nothing from it), using the existing `AgentReviews` flow on the
  session's hidden thread and the PR diff. It never gets file-writing tools.
- **Shell access depends on where the PR comes from (user decision):**
  - **Same-repo PR:** today's reviewer behavior. It may run commands (typecheck, lint, tests) in the hidden worktree.
  - **Fork PR:** read and search tools only, no shell. The prompt drops the "run the project's checks" instruction.
- The reviewer runs unattended, so anything that would need approval is refused, as today.
- Findings use a new severity scale `P0 | P1 | P2 | P3` replacing `must | should | nit | good` **for PR Review mode
  findings**. The prompt gets the table above. (Existing thread agent review keeps its scale; see §6.)
- The Code review tab shows a progress badge while it runs and the finding count by level when done.

### 4. Code review phase

- Reuses the diff viewer with the PR diff, file list ordered as in Understand, each file's note on top of its card.
- **GitHub's diff first.** Until a file's local diff loads, its card shows GitHub's patch: the hunks' lines rebuilt
  as the two sides Monaco diffs, each numbered as in the file (Monaco's `lineNumbers` function), with one blank
  unnumbered line where the final view folds unchanged lines, so the swap to the local diff barely moves the card. It's
  read-only: no comments, findings or selections on it, since its lines are only the hunks'. Patch text is untrusted
  and only ever becomes Monaco's text, never markup.
- Findings appear on their lines with a P-level chip (hover shows the meaning), title, comment, optional suggested
  fix, and **Approve** / **Reject**. A toolbar shows counts per level, a filter by level, and **Approve all**
  (approves every undecided finding matching the current filter).
- Approve = today's `decision: 'added'` (becomes a pending comment the reviewer can edit); Reject = `'dismissed'`.
- The reviewer can add their own line comments as today.
- **Submit review** posts to GitHub via `postPrReview` (Comment / Approve / Request changes) with all pending
  comments, then offers **Done** to close the session.

### 5. Staleness

- All generated results (summary, notes, diagram, video verdict, findings) carry the head SHA they were made for.
  After **Update**, results for an old SHA stay visible but labeled stale, with **Regenerate**. Nothing re-runs by
  itself after the first open, to avoid repeated paid runs.
- The reviewer's own comments and approved findings also carry their SHA. After **Update** they stay, marked
  "needs re-check", and are **held out of Submit** until the reviewer re-confirms each one (or removes it). (My call.)
- **Submit pins the review to the session's head SHA** (`commit_id` on the GitHub review). If GitHub's head has moved
  past it, Submit is blocked with "This PR has new commits: Update first". (My call.)

### 6. Shared model change

- `generateReviewGuideSteps` gains an optional `summary` in its output; `ReviewGuide` gets `summary?: string`
  (old saved guides still parse).
- `ReviewFinding.severity` is widened to accept `P0 | P1 | P2 | P3` alongside the old values; the PR Review prompt
  asks for P levels, the thread agent review keeps the old ones. Display maps both.

### 7. Revision 2026-12-21: three tabs and a native diagram (replaces archify)

User feedback after testing: the summary and file notes belong with the code, and the archify diagram should be
replaced by our own components so it is consistent and renders faster, while staying as interactive as archify.

**Tabs become Overview · Diagram · Code review.** Understand goes away. (The Diagram tab was first called
Architecture; renamed 2026-12-22.)

- **Overview:** title, author, branches, the description (untrusted markdown, as now). (It had a **Video** block
  until 2026-12-22, when e2e video recording was removed: see the note at the end of this section.)
- **Code review:** the file list down the side shows each file's guide note under its path, in guide order. Each
  diff card keeps its note on top. While the guide is still being made, the cards have no notes yet; nothing waits on
  it. (A **Summary** sat above the toolbar until 2026-12-22; it's no longer made or shown. When the guide fails, one
  muted line there says "The file notes weren't made: <reason>".)

**Approaches considered for the diagram** (user picked A):

- **A. The agent returns data, we draw it.** The agent reports a diagram as structured data checked against a
  schema; our React components lay it out and draw it in the Diagram tab. No HTML, no iframe, nothing from the
  PR executes, one look everywhere.
- **B. The agent writes HTML with an extended canvas kit.** Flexible, but keeps the iframe, the bounce risk and the
  agent writing a page, so slower and less consistent.

**Diagram data (`PrDiagram`, in `packages/protocol`)**, with hard limits so a bad report can't flood the window:

- `kind`: `architecture` (parts and how they connect) or `flow` (what happens, in order).
- `groups[]` (≤ 12): `id`, `label` (e.g. a package or layer).
- `nodes[]` (≤ 40): `id`, `label`, `type` (`ui` | `service` | `module` | `store` | `external` | `test`),
  `group?`, `change` (`added` | `changed` | `removed` | `context`), `paths?` (changed files it stands for, ≤ 10),
  `note?` (one or two sentences on what changed there).
- `edges[]` (≤ 80): `from`, `to`, `label?`, `type` (`calls` | `data` | `event` | `imports`), `change`.
- `steps[]` (`flow` only, ≤ 20): `edge` or `node` it highlights, `note`.
- The host validates the report (unknown ids, too many items, paths not in the PR's changed files dropped) and
  stores it on the review with the head SHA, like the other results.

**The diagram run** reads the diff and files and reports through a `report_pr_diagram` tool, replacing archify and
its `run_command`. It gets read and search tools only, no shell and no writes, for every PR, so the fork-only archify
approver is no longer needed. When it can't make a diagram it says why through `report_pr_slot`.

**Components** live in `apps/desktop/src/renderer/src/features/pr-review/diagram/`. (The user named
`apps/desktop/src/main`; that is Electron's Node process and can't draw UI, so they live with the rest of the
renderer.) Layout uses `elkjs`, already a desktop dependency: layered, left to right for `architecture`, top to
bottom for `flow`, groups as boxes around their nodes.

**Interactions, as archify offers them:**

- Pan (drag), zoom (wheel, pinch, + / − buttons), **Fit** to the tab, and a keyboard way to do each.
- Hover a node: it and its direct neighbours and edges stay full strength, the rest dims; edge labels show on hover.
- A node's side panel shows its label, change badge, note and its files. Each file has **Show in Code review**,
  which switches tab and scrolls to that file's card. Hovering a node previews its panel (after ~150 ms, on the side
  that doesn't cover the node); clicking it, or Enter, pins it. A pinned panel stays when the pointer leaves and isn't
  replaced by hovering others; clicking empty canvas, Esc or its close button unpins it.
- Colors and badges by `change` (added / changed / removed / context), with a small legend; follows light and dark
  mode through the app's tokens.
- `flow` diagrams: **Play**, **Previous**, **Next** walk the steps. The active edge animates (a dot travelling along
  it) and its step note shows in a caption. Reduced-motion users get highlight without motion.
- **Export** as SVG or PNG.

**Removed:** the vendored archify skill and its notices, the archify parts of the `pr-review` skill,
`allowArchifyOnly` and the diagram's iframe page.

**Removed 2026-12-22 (user request): e2e video recording.** It took too long to be worth it. Gone: the Overview's
Video block and its fork dialog, the video slot runner (its role, tools, approver and prompt), `recordPrVideo`, the
video verdict (`PrSlots.video`, `visual`, `hasVideo`, which old saved reviews drop on load), the page the video was
shown in and its CSP. Runner threads an older build left for it are removed when PR Review first lists sessions, and never resumed.

### 8. Revision 2026-12-22: the diagram shows components and flows, not files

**Why.** The first native diagrams drew one box per changed file, grouped by folder, joined by import arrows (seen on
two real n8n PRs). That is a file map, not architecture. Archify avoids this through its method, not its renderer:
boxes are runtime roles, files are evidence, the agent reads from entry points along call sites, groups are real
boundaries, and every arrow says what happens. This revision adopts that method; our pipeline (agent reports data,
our components draw it) stays.

**Scope (user picked A):** the components this PR touches **plus one hop** of unchanged neighbours (their direct
callers, callees, stores, queues, external services), so every touched path has a readable start and end. Not the
whole application.

**Data (`PrDiagram` v2, replaces v1; old saved diagrams show the existing Retry):**

- `components[]` (≤ 24): `id`, `label` (a role name, e.g. "Agent sessions UI", "Gold case service", "Postgres"),
  `role` (`user` | `ui` | `api` | `service` | `worker` | `store` | `queue` | `external`), `sublabel?` (tech or
  protocol, ≤ 40, e.g. "Vue · editor-ui", "REST /rest/agents"), `change` (`added` | `changed` | `removed` |
  `context`), `sources[]` (≤ 8, `{path, line?, endLine?}`: evidence; for changed components at least one PR file),
  `note?` (≤ 2 sentences on what changed or why it's here), `boundary?`.
- `boundaries[]` (≤ 6): `id`, `label`, `kind` (`app` | `process` | `service` | `trust`): a real runtime, deployment
  or trust edge (e.g. "Browser", "n8n main process", "Task runner"), never a folder.
- `links[]` (≤ 48): `from`, `to`, `label` (**required**: action or protocol, ≤ 40, e.g. "REST GET /gold-cases",
  "SQL insert", "enqueue", "emit event"), `async?`, `change`.
- `flows[]` (≤ 4): `name` (a user journey, e.g. "Mark a run as gold"), `steps[]` (≤ 12, each a link `{from, to}` and
  a `note`). Replaces v1's separate `flow` kind: flows are drawn over the same picture.

**Agent method (prompt and skill):**

1. Start from the changed files and find what they are part of at runtime: the route, view, service, job or store
   they belong to. Name the role, not the file.
2. Follow call sites one hop out in each direction (who calls it; what it calls, reads or writes) until each touched
   path reaches an actor, an entry point, or a store. Include those neighbours as `context`.
3. One component may stand for many files; a single file is a component only when it is one at runtime.
4. Every link says what happens. Boundaries only where a real runtime/trust edge exists.
5. Add one to four flows for the journeys the PR changes, in order.
6. Cite sources while reading; never invent a component from a folder or package name.

**Host checks (returned to the agent so it can fix and resend once):** the sanitizer as before (caps, unknown refs,
self-loops, duplicates), plus warnings: most components map to a single changed file each; no `context` component;
a link without a label; a changed component without a PR file in its sources; a flow step that isn't a link. Source
paths must exist at the session head (checked with `git cat-file -e <head>:<path>`), else dropped.

**Layout and drawing:**

- Left→right by role rank: `user` → `ui` → `api` → `service`/`worker` → `queue` → `store`/`external`, using ELK
  partitions so ranks form columns; boundaries as labelled boxes around their components.
- Each box shows a role icon, label, sublabel, and a change badge; `context` boxes are muted.
- Link labels are always shown on the selected flow and on hover; elsewhere they show when zoomed in enough to read.
- A **Flows** list beside the diagram picks a flow; Play / Previous / Next walk it as today. The picked flow and its
  current step show as selected (the picked flow with a check); clicking the picked flow again clears it.
- Node panel lists `sources` (path:line) with **Show in Code review** for PR files only.

### 9. Revision 2026-12-22: Sequence view of a flow

**Why.** Many PRs change a request path or call order; a sequence diagram shows order, returns and async hops more
clearly than arrows on a map. Archify has it as its own type. Here it is a second view of the same data, so the map
and the sequence can never disagree.

- **Data:** a flow step gains `kind?` (`call` default | `return` | `async`) and `label?` (≤ 40, e.g.
  "200 · goldCase"). A `call`/`async` step must match a link `from→to`; a `return` step must match a link in the
  reverse direction (`to→from`), i.e. it answers an earlier call. Returns are optional; the agent adds them where the
  returned value matters. Limits unchanged (≤ 12 steps).
- **Diagram tab:** a **Map | Sequence** switch. Sequence shows the picked flow (or the first one when none is picked);
  disabled with "No flows to show as a sequence" when there are none.
- **Drawing:** one lifeline per component on the flow, in order of first appearance, with a header box (role icon,
  label, change badge, context muted). Time goes down. Each step is a horizontal arrow at its own row: solid for
  `call`, dashed for `async`, dotted pointing back for `return`; label = step `label`, else the link's label; the
  step `note` shows as a caption beside the row. Activation bars are left out (YAGNI).
- **Interaction:** Play / Previous / Next walk the rows (the active row highlights and scrolls into view); hovering a
  row highlights it and its two lifelines; hovering or clicking a lifeline header shows / pins the same notes panel
  as on the map; Export (SVG/PNG) works as on the map; untrusted text is React text only.
- **Agent:** prompt and skill add one paragraph: mark async steps, add a return step when the value matters, give a
  short step label.

## Left to the builder

- Rail icon, layout details, and copy, matching existing rail destinations and Changes page styles.
- Where session records live (host store vs. per-project file) and the hidden worktree's folder.
- How "visual PR" is detected (paths, framework files, the model's judgment, or a mix).
- How the app is launched for recording (project scripts, Playwright `recordVideo`).
- Whether the diagram run and the agent review share one hidden agent run or two.
- ~~How archify is vendored~~ (superseded by §7: archify is removed).
- §7: the diagram's exact visual styling, animation timing, and how PNG export rasterizes the SVG.
