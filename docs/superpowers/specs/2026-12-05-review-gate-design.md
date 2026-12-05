# Local review gate: design

*2026-12-05. Status: draft, awaiting the owner's approval.*

## Intent

Every push from this repo, by Claude or by the owner, must follow a fresh local `/code-review` that passed on exactly the commit being
pushed. The reason is cost and signal: the CI review (`claude-code-review.yml`) runs on every push to a pull request,
and the owner wants it green every time, so that paid CI reviews are not spent finding what a local review would
have found. The local `/code-review` is the stricter of the two (on two PRs it found several issues the CI review
missed), so passing it locally is the best predictor of a green CI check.

The rule already exists as an instruction (CLAUDE.md, the owner's saved notes) and was still skipped once (PR #8).
The gate turns the instruction into a check.

## Goals

- A push (by anyone, from any tool) is refused unless the commit at the tip of every ref it pushes has a **pass record**: a
  `/code-review` that
  - ran at effort **medium or higher**,
  - started and finished with that commit checked out and a **clean working tree**,
  - reviewed the current branch (no other target was named), and
  - reported **nothing above `nit`** (`important` and `pre_existing` both block; an empty list passes).
- A commit made after the review (a fix, an amend) has no pass record, so it needs a new review.
- Only tips are checked, not every new commit in the push: the review diffs the whole branch against the default
  branch, so a pass on the tip covers the commits below it, and that tip is what the pull request shows.
  *(Builder-check answer, the designer's call.)*
- The owner can **waive** the gate for one commit with a script they run themselves as a `!` command. Waivers are
  logged.
- Works in **git worktrees** (the Superpowers workflow uses them).

## Non-goals

- **Stopping a deliberate bypass.** The gate catches Claude forgetting or skipping the review, not Claude working
  around it. `git push --no-verify`, `git -c core.hooksPath=… push`, writing a pass record by hand or editing
  Claude Code's records all get past it. One permission deny rule for `--no-verify` is added as a reminder, not a
  wall. (The first version of this gate failed by chasing such bypasses through command text.)
- A distinction between Claude and the owner. **Every push is gated, the owner's included** (owner's decision,
  2026-12-05): the owner's pushes need a pass record too, until the owner consciously waives the commit. Other
  coding agents and tools that push from a clone where the gate is set up are gated the same way; their commits
  need a `/code-review` in Claude Code or the owner's waiver. Pushes from clones without the one-time setup are not
  gated (git runs no hook there).
- Making Claude fix nits. Nits do not block; the owner decides per PR whether to fix them or list them as
  follow-ups (as on PR #8).
- Replacing the CI review or the Superpowers per-task reviews. They keep running; this gate sits at the push.
- Packaging as a plugin. It lives in this repo, in one self-contained folder, so it could be extracted later.

## Anti-goals (a failure even if it works)

- **Failing open silently**: any error, missing file, unknown format or unexpected value means no pass record and a
  refused push, with a message saying why.
- Locking the owner out: the waiver always works, from Claude's `!` prompt or a normal terminal.
- Story text, review findings or code in the gate's log: it records ids, commits, counts, effort and outcomes only
  (spec §8 spirit).
- Anything specific to this project's content in the gate (CLAUDE.md "Keep it generic").

## Constraints

- The owner's `!` commands bypass Claude Code hooks and permission rules (hooks verified 2026-12-05), which is how
  the owner runs the waiver from inside a Claude session. The gate does not look at `CLAUDECODE`: it gates every
  push the same way.
- The review's verdict comes only from Claude Code's internal, undocumented data (below). If it changes, the gate
  must refuse pushes, not pass them.
- Git runs the `pre-push` hook with the pushed refs on stdin: `<local ref> <local sha> <remote ref> <remote sha>`,
  one line per ref.
- No new npm dependency, and no `jq` dependency: the scripts use Node, which the project already needs.
- `docker-compose.yml`, `docs/sdd-journey.md` and `volumes/` are untouched. `SETUP.md` changes only with the owner's
  OK (one setup line, below).

## What Claude Code provides (verified in a spike, 2026-12-05, Claude Code 2.1.337)

- A **`SubagentStart`** hook fires when the review agent starts, with `agent_id`, `cwd` and `session_id`. It does
  not say the agent is a review (`agent_type` is `general-purpose`).
- A **`SubagentStop`** hook fires when it finishes, with `agent_id`, `agent_transcript_path` and
  `last_assistant_message`. For `/code-review` that message ends with a fenced ```` ```json ```` block holding the
  findings array; each finding has `severity`, one of `important`, `nit`, `pre_existing`. `[]` means none.
- Next to the agent's record, `<agent_transcript_path minus .jsonl>.forked-skill.json` holds
  `{"skillName":"code-review", …, "effort":"medium"}`. This identifies the agent as a review and gives its effort.
- Next to it, `<…>.meta.json` holds `"description":"/code-review medium"`: the command and its arguments as
  launched. This is how the gate tells a review of the current branch from a review of a named target (a PR number,
  branch or path).
- The agent's first message (first line of `agent_transcript_path`) is the review recipe. When no target is passed,
  it says to diff the whole branch against `origin/HEAD` (plus uncommitted changes).
- Other agents fire the same two hooks (the spike saw an unrelated one stop right after the review), so the hooks
  must act only on agents whose `.forked-skill.json` says `code-review`.
- The spike's review ran at `effort: "medium"` in `.forked-skill.json`, but its recipe's first line read
  "`high effort → …`". **Decision: `.forked-skill.json`'s `effort` is authoritative**, because it is the setting
  the review was launched with; the recipe's first line is logged for comparison.

## Approaches considered

All three enforce at git's `pre-push` hook (the lesson of the first version: block where the push happens, not by
reading command text). They differ in how the hook learns a review passed.

- **A. Record at review time (chosen).** Claude Code hooks note the commit and tree state when an agent starts,
  and when a `code-review` agent stops they check its verdict and write a pass record under `.git/`. `pre-push`
  only looks records up. Fast pushes; exact commit and clean tree are known. Relies on Claude Code's internal
  record format, failing closed.
- **B. Search Claude's records at push time.** No hooks; `pre-push` finds the latest review in the session records.
  Rejected: a record names a branch, not a commit, so the reviewed commit and tree state are unknown, and records
  live in a different folder per worktree.
- **C. Run the review inside `pre-push`.** `claude -p "/code-review"` on the pushed commit. Rejected: every push
  attempt becomes a paid, minutes-long review, reviews already run are wasted, and the owner's "explain findings,
  wait for my go-ahead" loop becomes a series of failed pushes.
- (Also rejected: Claude running a "record pass" script after reviewing. Claude would judge its own review, which
  is the instruction-only setup that let PR #8 through.)

## Design

All files live in **`tools/review-gate/`**. State lives in **`<git common dir>/review-gate/`** (from
`git rev-parse --git-common-dir`), which every worktree of the repo shares.

### 1. On agent start (`SubagentStart` hook)

For every agent (it cannot yet tell which are reviews), record a **start note**
`review-gate/starts/<agent_id>.json`: `HEAD` commit, branch name, whether the working tree is clean
(`git status --porcelain` is empty; untracked files count as dirty), the time, and the `cwd` it ran git in.
Never blocks; exits 0 even on error (no note means no pass record later, which fails closed).

### 2. On agent stop (`SubagentStop` hook)

1. Read `.forked-skill.json`. If it is missing or `skillName` is not `code-review`, delete the start note and stop.
2. Otherwise decide **pass** only if all hold, else **no pass**, with a reason:
   - a start note for this `agent_id` exists;
   - the tree was clean at start and is clean now, and `HEAD` is the same commit now as at start;
   - the branch at start was not the default branch (`origin/HEAD`, else `main`) and not a detached `HEAD`;
   - `effort` is `medium`, `high`, `xhigh` or `max`;
   - `.meta.json`'s `description` is exactly `/code-review`, optionally followed by one effort word (`low`,
     `medium`, `high`, `xhigh`, `max`) and nothing else. Anything else (a PR number, a branch name, even the
     current one, a path, extra flags) is a targeted review and is not a pass. This is a positive match, so an
     unknown form fails closed. *(Designer's call; checked by hand with a typed `/code-review` during the manual
     check, since the spike only covered Claude starting it.)*
   - the last ```` ```json ```` block in `last_assistant_message` parses as an array, and every element is an
     object whose `severity` is `nit` (so `[]` passes). An unknown severity is not a pass.
3. On pass, write the **pass record** `review-gate/passed/<commit sha>.json`: kind `review`, agent id, effort,
   branch, time, finding counts by severity.
4. Append a log line either way (below) and show a one-line message to the user and Claude through the hook's
   `systemMessage`, e.g. `review gate: pass recorded for c60f12c` or `review gate: no pass for c60f12c: tree was
   not clean when the review started`.
5. A review agent can be resumed and stop again; each stop is judged afresh from the original start note. A later
   no-pass does not delete an earlier pass record for the same commit (that commit did pass once).

### 3. On push (git `pre-push` hook)

`tools/review-gate/git-hooks/pre-push` (a short shell script that runs the Node check):

- For each stdin line: skip deletions (all-zero local sha). Resolve the local sha to its commit (`<sha>^{commit}`,
  so annotated tags work). Require `passed/<commit>.json` to exist and parse with kind `review` or `waiver`.
- If any pushed commit lacks one, refuse (exit 1) and print, per missing commit: its short sha, the latest no-pass
  reason for it from the log if any, and "run /code-review (medium or higher) on a clean tree, or ask the owner to
  waive". Any error in the check also refuses.
- Log the outcome.

### 4. Waiver (owner only)

`node tools/review-gate/waive.mjs "<reason>"`, run by the owner, as a `!` command in Claude or in a normal
terminal. It waives the current `HEAD`
commit only, requires a clean tree and a non-empty reason, writes `passed/<commit>.json` with kind `waiver`, and
logs it. `.claude/settings.json` denies Claude running it (`Bash(node tools/review-gate/waive.mjs:*)` and the
path forms); as with `--no-verify`, the deny rule is a reminder, not a wall.

### 5. Log

`<git common dir>/review-gate/log.jsonl`, one JSON line per event: `review` (pass or no-pass, reason, commit,
branch, effort, recipe header, counts by severity), `push` (allowed or refused, commits, remote ref), `waiver`
(commit, reason, time). Never findings' text, code or story content. Not rotated (low volume); the builder may add
a size cap.

### 6. Setup

- `git config core.hooksPath tools/review-gate/git-hooks`, once per clone. Needs the owner's OK to add as one line
  to `SETUP.md`.
- `.claude/settings.json` (already on this branch with the Superpowers plugin) gains the two hooks, the waiver deny
  rules and the `--no-verify` deny rule.
- `.gitignore` gains `.claude/settings.local.json`: it holds personal settings and would otherwise make every tree
  dirty, so no review could pass (seen in the spike).

### 7. Docs

- **CLAUDE.md**: the owner-approved "Error handling and logging" and "Fixing review findings" sections, inserted
  after "Testing" word for word as in the appendix (approved earlier and kept in the owner's notes; they are
  general working rules the owner chose to land with this work, not part of the gate); a new short "Before pushing or opening a PR" section stating the rule and
  the gate (run `/code-review` at medium or higher on a clean, committed tree; the push is refused without a pass
  record; nits do not block; waivers are the owner's); `tools/review-gate/` added where the file lists commands.
- **spec.md**: a new §11 decision for the gate (the existing CI-review decision is not changed), the folder in
  §10's layout, `vitest.config.ts`'s include list updated, version bumped to v1.9.

### 8. Tests (vitest, offline)

Add `tools/**/*.test.ts` to `vitest.config.ts`. The deciding logic is pure functions, tested directly: verdict
parsing (no block, several blocks, malformed JSON, non-array, unknown or missing severity, nits only, `[]`),
effort levels, target detection from `description`, start/stop comparison, pre-push line handling (deletion, annotated tag, several
refs, missing and malformed records). The scripts' git calls are tested against throwaway repos
in a temp folder (`git init`), never this repo's `.git`. Not unit-tested: that Claude Code fires the hooks as the
spike showed; that is checked by hand once, including the owner typing `/code-review` directly (the spike only
covered Claude starting it).

## Known limits

- The waiver cannot tell the owner from Claude by itself; only the permission deny rule keeps Claude from running it
  (a reminder, per Non-goals).

- Deliberate bypasses (Non-goals).
- A branch that predates `tools/review-gate/git-hooks/` has no `pre-push` file when checked out (in the main tree
  or a worktree), and git silently runs no hook there. Only matters for old branches; noted in the §11 decision.
- If Claude Code changes the hook fields, `.forked-skill.json` or the recipe, reviews stop producing pass records
  and pushes are refused until the gate is updated (fail closed, by design).
- A review is of the whole branch, but a pass record is per commit: pushing a commit that was reviewed on another
  branch is allowed. Harmless for the goal.

## Left to the builder

File names inside `tools/review-gate/`, `.mjs` versus TypeScript via `tsx` (a hook that starts fast is preferred),
the exact log fields beyond those named, message wording, and how start notes for agents that never stop are
cleaned up.

## Appendix: owner-approved CLAUDE.md sections (insert after "Testing", word for word)

```markdown
## Error handling and logging

- **Every response follows the error contract** (spec §6), including requests that never reach a route
  (malformed URL, not found). Check framework-level paths, not only handlers.
- **Classify errors by where they come from, not by a status they carry.** Only our own `RequestError` and
  Fastify's request errors are 4xx; anything else is a 500 and is logged. When unsure, choose 500: a
  false 500 is noise, a hidden outage is not.
- **A 4xx message must name a fix that works** (e.g. "lower k" only if lowering k can succeed).
- **Code that makes data safe to log must never throw and never weaken.** Normalize anything thrown into an
  `Error` first; scrub every occurrence of every secret, with no exceptions for readability or language.
- **Privacy rules are absolute.** Never trade "no query/story text in logs" for debugging comfort.

## Fixing review findings

- **Smallest fix first; removing code beats adding it.** A fix that adds a mechanism is new code with new
  edge cases; review it as such.
- **Test the fix against hostile input** where it touches requests or logs: non-`Error` throws, empty and
  oversized input, unusual Unicode (lone surrogates, scripts without spaces), escaped forms (JSON, URL).
- Every fix ships with a test that fails without it (see Testing).
```
