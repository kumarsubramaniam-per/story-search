# Local Review Gate Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Refuse every `git push` from a set-up clone unless each pushed tip commit has a pass record from a fresh
local `/code-review` (medium or higher, clean tree, nothing above `nit`) or the owner's waiver.

**Architecture:** Two Claude Code hooks (`SubagentStart`, `SubagentStop`) record the commit and tree state when an
agent starts and, for `code-review` agents, judge the verdict when it stops and write a pass record under
`<git common dir>/review-gate/`. A git `pre-push` hook (via `core.hooksPath`) only looks pass records up. Pure
deciding logic lives in small `.mjs` modules tested directly; thin CLI scripts do the I/O.

**Tech Stack:** Node (plain `.mjs` + `.d.mts` types, run with `node`, no build, like `.github/claude-review/`),
git 2.39+, vitest. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-05-review-gate-design.md` (read it first; this plan does not repeat its
reasoning).

## Global Constraints

- No new npm dependency; no `jq`. Scripts use only Node built-ins (`node:child_process`, `node:fs`, `node:path`).
- Every push is gated, the owner's included; the gate never looks at `CLAUDECODE`.
- Fail closed: any error, missing file, unknown format or unexpected value means no pass record / a refused push,
  with a message saying why.
- The two Claude Code hook scripts **always exit 0** and never write to stderr on purpose: they also run in CI (the
  review action loads `.claude/settings.json`) and for every unrelated agent. A failure there just means no pass
  record.
- Accepted efforts: `medium`, `high`, `xhigh`, `max` (from `.forked-skill.json`'s `effort`). Known efforts:
  `low`, `medium`, `high`, `xhigh`, `max`.
- Blocking severities: `important`, `pre_existing`. Passing severity: `nit`. Anything else is a bad verdict.
- Plain review = `.meta.json` `description` matching `^/code-review( (low|medium|high|xhigh|max))?$` exactly.
- State dir: `$(git rev-parse --path-format=absolute --git-common-dir)/review-gate/` with `starts/<agent_id>.json`,
  `passed/<commit sha>.json`, `log.jsonl`.
- Logs and records hold ids, commits, branch names, efforts, counts, reason codes and the owner's waiver reason only:
  never finding text, code or story content.
- Content-agnostic: no project- or domain-specific words in code, tests, messages (CLAUDE.md "Keep it generic").
- Tests are offline and never touch this repo's `.git`: git tests use throwaway repos under `os.tmpdir()`.
- Hands off: `docker-compose.yml`, `docs/sdd-journey.md`, `volumes/`.

## Review Focus

1. **Hooks fired outside a local review** (CI runner, a cwd that is not a git repo, unrelated agents): exit 0, print
   nothing, write no pass record. Test in Task 3 (`on-agent-start in a non-git dir`, `unrelated agent`).
2. **A review that stops twice** (resumed): an earlier pass record for the commit survives a later no-pass. Test in
   Task 3.
3. **First push of a new branch, tag pushes, delete-only pushes**: remote sha all zeros is fine; annotated tags
   resolve to their commit; deletions need no record. Tests in Task 4.
4. **A review message with several ```` ```json ```` blocks** (the review quotes JSON in its prose): only the last
   block counts. Test in Task 1.
5. **First run in a fresh clone or worktree** (no `review-gate/` dir yet): hooks create it; `pre-push` refuses with
   the normal "no pass record" message rather than crashing; a record written from a worktree is seen by a push from
   the main tree. Tests in Tasks 2 and 4.

---

### Task 1: Verdict logic

**Files:**
- Create: `tools/review-gate/verdict.mjs`, `tools/review-gate/verdict.d.mts`
- Test: `tools/review-gate/verdict.test.ts`
- Modify: `vitest.config.ts` (add `"tools/**/*.test.ts"` to `include`, with a comment `// tools: the local review gate`)

**Interfaces:**
- Produces:
  - `type Counts = { important: number; pre_existing: number; nit: number }`
  - `type Snapshot = { head: string; branch: string | null; clean: boolean }` (branch `null` = detached)
  - `type Reason = "pass" | "no-start-note" | "dirty-at-start" | "dirty-now" | "head-moved" | "default-branch" | "detached-head" | "low-effort" | "targeted-review" | "no-verdict" | "bad-verdict" | "blocking-findings"`
  - `parseFindings(message: string | undefined): { ok: true; counts: Counts } | { ok: false; reason: "no-verdict" | "bad-verdict" }`
  - `isPlainReview(description: string | undefined): boolean`
  - `isAcceptedEffort(effort: string | undefined): boolean`
  - `judgeReview(input: { start: Snapshot | null; now: Snapshot; effort?: string; description?: string; message?: string; defaultBranch: string }): { pass: boolean; reason: Reason; counts: Counts | null }`
  - `REASON_TEXT: Record<Reason, string>` (one short human sentence each, e.g. `"dirty-at-start": "the working tree was not clean when the review started"`)

- [ ] **Step 1: Write the failing tests** in `verdict.test.ts`:
  - `parseFindings`: `"…\n```json\n[]\n```"` → `{ok:true, counts:{important:0,pre_existing:0,nit:0}}`; two nits → `nit: 2`; one `important` + one `pre_existing` counted; **two json blocks, first `[{"severity":"important"}]`, last `[]` → counts all 0** (Review Focus 4); no block → `{ok:false, reason:"no-verdict"}`; `undefined` → `no-verdict`; malformed JSON, an object instead of an array, an element that is not an object, a missing `severity`, `severity:"critical"` → each `{ok:false, reason:"bad-verdict"}`.
  - `isPlainReview`: true for `"/code-review"`, `"/code-review medium"`, `"/code-review max"`; false for `"/code-review 42"`, `"/code-review my-branch"`, `"/code-review medium src/a.ts"`, `"/code-review medium --max-findings all"`, `"/code-review  medium"`, `"/simplify"`, `undefined`.
  - `isAcceptedEffort`: true for `medium|high|xhigh|max`; false for `low`, `"Medium"`, `""`, `undefined`.
  - `judgeReview` with a baseline input (start = now = `{head:"abc", branch:"feature", clean:true}`, effort `medium`, description `/code-review medium`, message ending in `[]`, defaultBranch `main`) → `{pass:true, reason:"pass"}`; then one test per reason, changing one field: `start:null` → `no-start-note`; start dirty → `dirty-at-start`; now dirty → `dirty-now`; now.head `"def"` → `head-moved`; branch `main` → `default-branch`; branch `null` → `detached-head`; effort `low` → `low-effort`; description `/code-review 42` → `targeted-review`; message without block → `no-verdict`; bad JSON → `bad-verdict`; one `important` → `{pass:false, reason:"blocking-findings", counts.important:1}`; one `pre_existing` → `blocking-findings`; nits only → pass with `counts.nit`.
  - Check order (first failing check wins): no-start-note, dirty-at-start, dirty-now, head-moved, detached-head, default-branch, low-effort, targeted-review, verdict. Test: start dirty **and** effort `low` → `dirty-at-start`.

- [ ] **Step 2: Run** `npx vitest run tools/review-gate/verdict.test.ts` — Expected: FAIL (module not found).

- [ ] **Step 3: Implement** `verdict.mjs` and its `verdict.d.mts` (header comment as in `.github/claude-review/gate.d.mts`). `parseFindings` takes the last match of `/```json[ \t]*\r?\n([\s\S]*?)```/g`.

- [ ] **Step 4: Run** the same command — Expected: PASS. Then `npm test` — Expected: all pass.

- [ ] **Step 5: Commit** `git add vitest.config.ts tools/review-gate/verdict.*` — message "Review gate: judge a review's verdict".

### Task 2: Git state helpers and temp-repo test helper

**Files:**
- Create: `tools/review-gate/state.mjs`, `tools/review-gate/state.d.mts`, `tools/review-gate/test-repo.ts` (test helper, not a test)
- Test: `tools/review-gate/state.test.ts`

**Interfaces:**
- Consumes: `Snapshot` from Task 1.
- Produces:
  - `git(cwd: string, args: string[]): string` — `execFileSync("git", args, {cwd, encoding:"utf8", stdio:["ignore","pipe","pipe"]})`, trimmed; throws on non-zero.
  - `snapshot(cwd: string): Snapshot` — head `rev-parse HEAD`; branch `symbolic-ref --short -q HEAD` or `null`; clean = `status --porcelain` empty (untracked files make it dirty).
  - `defaultBranch(cwd: string): string` — `symbolic-ref --short refs/remotes/origin/HEAD` minus the `origin/` prefix; `"main"` if that fails.
  - `stateDir(cwd: string): string` — `path.join(git(cwd, ["rev-parse","--path-format=absolute","--git-common-dir"]), "review-gate")`.
  - `readJson(file: string): unknown | null` — `null` when missing or unparsable.
  - `writeJson(file: string, value: unknown): void` — creates parent dirs; writes `<file>.tmp` then renames.
  - `appendLog(dir: string, event: Record<string, unknown>): void` — appends `JSON.stringify({time: new Date().toISOString(), ...event})` + `\n` to `<dir>/log.jsonl`, creating `dir`.
  - `pruneStartNotes(dir: string, maxAgeMs: number, nowMs: number): void` — deletes `starts/*.json` whose mtime is older than `nowMs - maxAgeMs`; no error if `starts/` is missing.
  - `test-repo.ts`: `makeRepo(): { dir: string; commit(message: string): string; run(args: string[]): string; cleanup(): void }` — `git init -b feature` in `fs.mkdtempSync(path.join(os.tmpdir(), "review-gate-"))`, sets `user.name`/`user.email` (`test@example.com`) locally, makes one initial commit; `commit` writes a file and commits, returning the sha. `makeBareRemote(): { dir; cleanup() }`.

- [ ] **Step 1: Write the failing tests** (`state.test.ts`, each with a fresh `makeRepo()`, cleaned up in `afterEach`):
  - `snapshot` on a fresh repo → `{head: <sha>, branch:"feature", clean:true}`; after writing an untracked file → `clean:false`; after `git checkout --detach` → `branch:null`.
  - `defaultBranch` with no remote → `"main"`; after `git remote add origin <bare>`, push, and `git remote set-head origin feature` → `"feature"`.
  - `stateDir` → `<repo>/.git/review-gate`; **from a worktree** (`git worktree add ../wt -b other`) → the same main `.git/review-gate` path (Review Focus 5).
  - `writeJson` + `readJson` round-trip into a not-yet-existing dir; `readJson` of a missing file and of `"{bad"` → `null`.
  - `appendLog` twice → two parseable lines, each with `time`.
  - `pruneStartNotes`: a note with mtime set (`fs.utimesSync`) 8 days back is removed, a fresh one kept; missing `starts/` → no throw.

- [ ] **Step 2: Run** `npx vitest run tools/review-gate/state.test.ts` — Expected: FAIL.

- [ ] **Step 3: Implement** `state.mjs`, `state.d.mts`, `test-repo.ts`.

- [ ] **Step 4: Run** — Expected: PASS; `npm test` all pass.

- [ ] **Step 5: Commit** — "Review gate: git state and record helpers".

### Task 3: Claude Code hook scripts

**Files:**
- Create: `tools/review-gate/on-agent-start.mjs`, `tools/review-gate/on-agent-stop.mjs`
- Test: `tools/review-gate/hooks.test.ts`

**Interfaces:**
- Consumes: Task 1 `judgeReview`, `REASON_TEXT`; Task 2 `snapshot`, `defaultBranch`, `stateDir`, `readJson`, `writeJson`, `appendLog`, `pruneStartNotes`, `makeRepo`.
- Produces (hook contracts, used by Task 6's settings):
  - `on-agent-start.mjs`: reads the hook JSON from stdin (`agent_id`, `cwd`). Writes `starts/<agent_id>.json` = `{agentId, cwd, ...snapshot(cwd), startedAt}`; then `pruneStartNotes(dir, 7 days, Date.now())`. Prints nothing. Exit 0 always (wrap everything in try/catch).
  - `on-agent-stop.mjs`: reads stdin (`agent_id`, `agent_transcript_path`, `last_assistant_message`). Sidecars: `agent_transcript_path` with `.jsonl` replaced by `.forked-skill.json` and `.meta.json`.
    - Not a review (`forked-skill.json` missing/unparsable or `skillName !== "code-review"`): delete the start note if any; print nothing; exit 0.
    - Review: `start = readJson(starts/<id>.json)`; `now = snapshot(start?.cwd ?? input.cwd)`; `judgeReview({start, now, effort: skill.effort, description: meta?.description, message: input.last_assistant_message, defaultBranch: defaultBranch(cwd)})`. On pass write `passed/<start.head>.json` = `{kind:"review", commit, agentId, effort, branch, counts, reviewedAt}`. On no-pass write nothing (never delete an existing record). Append log `{event:"review", outcome:"pass"|"no-pass", reason, commit, branch, effort, recipeHeader, counts, agentId}` where `recipeHeader` is the first line of the transcript's first message's `message.content` (string), cut to 120 chars, or `null`. Keep the start note (a resumed review stops again).
    - Prints `{"systemMessage": "review gate: pass recorded for <short sha>"}` or `"review gate: no pass for <short sha>: <REASON_TEXT[reason]>"` (short sha = 7 chars; `unknown` when no start note). Exit 0 always; on an internal error print `review gate: could not record the review (<error message>)` as the systemMessage.

- [ ] **Step 1: Write the failing tests** (`hooks.test.ts`). Helper: `runHook(script, input, cwd)` = `spawnSync("node", [script], {input: JSON.stringify(input), cwd, encoding:"utf8"})`. Fake agent files in a temp `subagents/` dir: `agent-x.jsonl` (first line `{"message":{"content":"`high effort → …`\nrest"}}`), `agent-x.forked-skill.json` (`{"skillName":"code-review","effort":"medium"}`), `agent-x.meta.json` (`{"description":"/code-review medium"}`).
  - start then stop on a clean `feature` repo with message ending in ```` ```json\n[]\n``` ```` → exit 0 both; `passed/<head>.json` has `kind:"review"`, `effort:"medium"`; stdout JSON `systemMessage` starts `review gate: pass recorded for`; log has one `review`/`pass` line whose `recipeHeader` starts with `` `high effort ``; **the log line contains no text from the message** (assert a marker word placed in the message's prose is absent from `log.jsonl`).
  - one `important` finding → no `passed/` file; systemMessage contains `REASON_TEXT["blocking-findings"]`.
  - untracked file created between start and stop → no pass, reason `dirty-now`.
  - commit made between start and stop → `head-moved`.
  - **resumed review** (Review Focus 2): pass, then a second stop with an `important` finding → the `passed/` file is still there.
  - **unrelated agent** (no `.forked-skill.json`) → exit 0, empty stdout, its start note deleted, no `passed/` dir (Review Focus 1).
  - `skillName:"simplify"` → treated as unrelated.
  - stop with no prior start → systemMessage mentions `no pass for unknown`.
  - **on-agent-start in a non-git temp dir** → exit 0, empty stdout and stderr (Review Focus 1).
  - stdin that is not JSON → both scripts exit 0.
  - start from a **worktree** cwd → note lands in the main repo's `.git/review-gate/starts/`.

- [ ] **Step 2: Run** `npx vitest run tools/review-gate/hooks.test.ts` — Expected: FAIL.

- [ ] **Step 3: Implement** both scripts.

- [ ] **Step 4: Run** — Expected: PASS; `npm test` all pass.

- [ ] **Step 5: Commit** — "Review gate: record review results from Claude Code hooks".

### Task 4: Push check and git hook

**Files:**
- Create: `tools/review-gate/push.mjs`, `tools/review-gate/push.d.mts`, `tools/review-gate/check-push.mjs`, `tools/review-gate/git-hooks/pre-push` (mode 755: `git add --chmod=+x`)
- Test: `tools/review-gate/push.test.ts`

**Interfaces:**
- Consumes: Task 2 `git`, `stateDir`, `readJson`, `appendLog`, `makeRepo`, `makeBareRemote`; Task 1 `REASON_TEXT`.
- Produces:
  - `type PushRef = { localRef: string; localSha: string; remoteRef: string; remoteSha: string }`
  - `parsePushLines(stdin: string): PushRef[]` — one ref per non-empty line, exactly 4 space-separated fields, else throws `Error("unexpected pre-push input")`.
  - `checkPush(refs: PushRef[], deps: { resolveCommit(sha: string): string; readRecord(commit: string): unknown | null }): { allowed: boolean; missing: { commit: string; localRef: string }[] }` — skips `localSha` of all zeros; a record counts only if it is an object with `kind` `"review"` or `"waiver"` and `commit` equal to the resolved commit.
  - `lastNoPassReason(logText: string, commit: string): string | null` — the `reason` of the last `{event:"review", outcome:"no-pass"}` line for that commit; unparsable lines skipped.
  - `check-push.mjs`: reads stdin, `resolveCommit = sha => git(cwd, ["rev-parse","--verify","--quiet", sha + "^{commit}"])`, records from `stateDir(cwd)/passed/`. Allowed → exit 0 silently. Refused → stderr: `review gate: push refused.` then per missing commit `  <short sha> (<localRef>): no pass record` + `; last review: <REASON_TEXT[reason]>` when known, then `Run /code-review (medium or higher) on a clean, committed tree, or have the owner waive this commit: node tools/review-gate/waive.mjs "<reason>"`; exit 1. Any thrown error → stderr `review gate: push refused: <message>`, exit 1. Logs `{event:"push", outcome:"allowed"|"refused", remoteRefs, missing}` (log failure must not change the outcome).
  - `git-hooks/pre-push`: `#!/bin/sh` + `exec node "$(dirname "$0")/../check-push.mjs" "$@"`.

- [ ] **Step 1: Write the failing tests** (`push.test.ts`):
  - Unit: `parsePushLines` happy path (2 lines), trailing newline ignored, 3-field line throws. `checkPush` with stub deps: recorded commit allowed; missing → listed; deletion (local sha `0`×40) skipped even with no record; **new branch** (remote sha zeros) treated normally; record with wrong `commit` or `kind:"other"` or a non-object → missing; two refs, one missing → `allowed:false` with that one listed. `lastNoPassReason`: picks the latest matching line, ignores other commits and garbage lines, `null` when none.
  - Integration (temp repo + bare remote, `git config core.hooksPath <absolute path to tools/review-gate/git-hooks>`): push with no record → non-zero exit, stderr contains `review gate: push refused.` and the short sha; **no `review-gate/` dir at all** → same refusal, no crash (Review Focus 5); after `writeJson(passed/<head>.json, {kind:"review", commit:head})` → push succeeds and `log.jsonl` has `allowed`; **annotated tag** on a recorded commit pushes; tag on an unrecorded commit refused; **delete** of a remote branch (`git push origin :feature`) succeeds with no records (Review Focus 3); **record written via a worktree's stateDir, push from the main tree** succeeds (Review Focus 5); environment `CLAUDECODE` unset and set to `1` give the same refusal.

- [ ] **Step 2: Run** `npx vitest run tools/review-gate/push.test.ts` — Expected: FAIL.

- [ ] **Step 3: Implement** `push.mjs`, `push.d.mts`, `check-push.mjs`, `git-hooks/pre-push`.

- [ ] **Step 4: Run** — Expected: PASS; `npm test` all pass.

- [ ] **Step 5: Commit** — "Review gate: refuse pushes without a pass record".

### Task 5: Owner waiver

**Files:**
- Create: `tools/review-gate/waive.mjs`
- Test: `tools/review-gate/waive.test.ts`

**Interfaces:**
- Consumes: Task 2 `snapshot`, `stateDir`, `readJson`, `writeJson`, `appendLog`, `makeRepo`.
- Produces: CLI `node tools/review-gate/waive.mjs "<reason>"` run in the repo (or a worktree):
  - reason = all arguments joined by a space, trimmed; empty → stderr `review gate: give a reason: node tools/review-gate/waive.mjs "<reason>"`, exit 1.
  - tree not clean → stderr `review gate: commit or stash your changes first; a waiver covers one committed state`, exit 1.
  - `passed/<head>.json` already present → stdout `review gate: <short sha> already has a pass record (<kind>); nothing to waive`, exit 0, file unchanged.
  - else write `{kind:"waiver", commit, branch, reason, waivedAt}`, log `{event:"waiver", commit, branch, reason}`, stdout `review gate: waived <short sha> on <branch>`, exit 0.

- [ ] **Step 1: Write the failing tests**: no reason → exit 1, no file; dirty tree → exit 1, no file; happy path → record with `kind:"waiver"` and the reason, one `waiver` log line; existing review record → exit 0, record unchanged; run from a worktree → record in the main `.git/review-gate/passed/`; then a push of that commit through the Task 4 hook succeeds.

- [ ] **Step 2: Run** `npx vitest run tools/review-gate/waive.test.ts` — Expected: FAIL.

- [ ] **Step 3: Implement** `waive.mjs` (not executable; it is always run with `node`).

- [ ] **Step 4: Run** — Expected: PASS; `npm test` all pass.

- [ ] **Step 5: Commit** — "Review gate: owner waiver for one commit".

### Task 6: Wiring, setup and docs

**Files:**
- Modify: `.claude/settings.json`, `.gitignore`, `SETUP.md`, `CLAUDE.md`, `spec.md`
- Test: `tools/review-gate/settings.test.ts`

- [ ] **Step 1: Write the failing test** `settings.test.ts`: parse `.claude/settings.json`; assert `enabledPlugins` still has `superpowers@claude-plugins-official: true`; `hooks.SubagentStart[0].hooks[0].command` and `hooks.SubagentStop[0].hooks[0].command` equal `node "$CLAUDE_PROJECT_DIR/tools/review-gate/on-agent-start.mjs"` / `…/on-agent-stop.mjs"` and those files exist; `permissions.deny` contains each of `Bash(node tools/review-gate/waive.mjs:*)`, `Bash(node ./tools/review-gate/waive.mjs:*)`, `Bash(node */tools/review-gate/waive.mjs:*)`, `Bash(git push --no-verify:*)`, `Bash(git push * --no-verify*)`; `.gitignore` has a line `.claude/settings.local.json`; `tools/review-gate/git-hooks/pre-push` is executable (`fs.statSync(...).mode & 0o111`).

- [ ] **Step 2: Run** `npx vitest run tools/review-gate/settings.test.ts` — Expected: FAIL.

- [ ] **Step 3: Edit the files:**
  - `.claude/settings.json`: add the hooks (no `matcher`) and `permissions.deny` above.
  - `.gitignore`: add `.claude/settings.local.json`.
  - `SETUP.md`: new section `## 7. Review gate (one-time)` after §6: run `git config core.hooksPath tools/review-gate/git-hooks` in the clone; every push from it then needs a pass record from a local `/code-review` in Claude Code, or the owner's waiver (`node tools/review-gate/waive.mjs "<reason>"`); one line that clones without this step are not gated. Add a checkbox to §6's list only if it reads naturally; otherwise leave §6.
  - `CLAUDE.md`: insert the design doc's appendix sections word for word after "Testing"; add `## Before pushing or opening a PR` (3–5 bullets: run `/code-review` at medium or higher on a clean, committed branch before any push or `gh pr create`; the `pre-push` hook refuses a tip without a pass record; nits do not block, the owner decides on them; never run `waive.mjs` or `--no-verify`, waivers are the owner's); add `node tools/review-gate/waive.mjs "<reason>"` (owner only) and `git config core.hooksPath tools/review-gate/git-hooks` to "Useful commands".
  - `spec.md`: version line `v1.9`; §10 layout: `tools/review-gate/` (one line per file group), `docs/superpowers/` (specs and plans), `vitest.config.ts` include list, `.gitignore` line, `.claude/settings.json`; §11: append one decision summarising the gate (what is gated — every push from a set-up clone; pass rule; records under the git common dir; hooks always exit 0; waiver; what it does not stop; the old-branch limit; why A over B/C in one sentence). Do not change existing §11 entries.

- [ ] **Step 4: Run** `npm test` — Expected: all pass. Then the genericness check:
  `git diff main --stat -- . ':!docs/sdd-journey.md'` and `git grep -n -i -E "story|stories" -- tools/` — Expected: no hits in `tools/` (rename anything that hits).

- [ ] **Step 5: Commit** — "Review gate: wire hooks, setup step, CLAUDE.md and spec v1.9".

### Task 7: Manual check with the real Claude Code (owner present)

No code. Results go in the PR description's test plan.

- [ ] **Step 1:** Owner runs `! git config core.hooksPath tools/review-gate/git-hooks`. Start a new Claude Code session in the repo (so the new hooks load).
- [ ] **Step 2:** Make a local bare remote for the checks (`git init --bare <scratchpad>/remote.git`), so nothing reaches GitHub
  before a real review: `git push <scratchpad>/remote.git HEAD:refs/heads/check` before any review → refused with the
  short sha.
- [ ] **Step 3:** Owner **types** `/code-review medium`. Expected: a `review gate: …` system message; `.git/review-gate/log.jsonl` shows the review with the right effort; `.meta.json`'s description is `/code-review medium` (confirms the typed form, which the spike did not cover).
- [ ] **Step 4:** If it passed, the same push to the local bare remote → allowed. (The real push to GitHub happens later,
  in finishing-a-development-branch, under the owner's review rules.) If not, owner runs `! node tools/review-gate/waive.mjs "manual check"` on a throwaway commit on a scratch branch to confirm the waiver works from `!` despite the deny rule; Claude trying the same command is denied.
- [ ] **Step 5:** Record outcomes; if anything differs from the design (field names, typed-form description), stop and report before changing code.
