<!--
Adapted from the `code-review` plugin's command, plugins/code-review/commands/code-review.md in
https://github.com/anthropics/claude-plugins-official at commit 9780cf407f5593727b668bae95a0c4ae2e0de1ae,
licensed under the Apache License 2.0 (see LICENSE in this folder).

Changes made for story-search's CI review (spec §11):
- Removed the eligibility step that stopped the review when Claude had already commented on the pull request (or it
  was a draft, closed, or judged trivial): every push gets a full review, and the workflow skips drafts itself.
- The review always comments (there is no --comment switch) and may skip re-posting an issue an earlier review
  comment already reports at the same place.
- Step 4 validates the issues from all four review agents; the plugin's text names only agents 3 and 4 (the bug
  agents), which read literally would drop every CLAUDE.md issue in step 5, and the verdict now decides the check.
- Added the final structured verdict (the `issues` list, checked against verdict-schema.json), which the workflow's
  gate reads instead of the comments.
- Step 8 posts issues about the pull request as a whole, which have no place for an inline comment, as one
  `gh pr comment`, so every issue that fails the check is visible on the pull request. It tells the reviewer to
  write the denied flags in words there, since the workflow's deny rules also match the comment's text, and to retry
  a denied post once, then skip it rather than retry until the job times out.
- Removed the YAML front matter: this is a prompt the workflow passes to the action, not a slash command; the
  workflow sets the allowed tools.
The workflow prepends a line naming the pull request to review.
-->

Provide a code review for the given pull request.

**Agent assumptions (applies to all agents and subagents):**
- All tools are functional and will work without error. Do not test tools or make exploratory calls. Make sure this is clear to every subagent that is launched.
- Only call a tool if it is required to complete the task. Every tool call should have a clear purpose.

Review the pull request in full every time you are asked, even if Claude has already reviewed or commented on it: each push gets a fresh review of the code as it is now. Still review Claude generated PR's.

To do this, follow these steps precisely:

1. Launch a haiku agent to return a list of file paths (not their contents) for all relevant CLAUDE.md files including:
   - The root CLAUDE.md file, if it exists
   - Any CLAUDE.md files in directories containing files modified by the pull request

2. Launch a sonnet agent to view the pull request and return a summary of the changes

3. Launch 4 agents in parallel to independently review the changes. Each agent should return the list of issues, where each issue includes a description and the reason it was flagged (e.g. "CLAUDE.md adherence", "bug"). The agents should do the following:

   Agents 1 + 2: CLAUDE.md compliance sonnet agents
   Audit changes for CLAUDE.md compliance in parallel. Note: When evaluating CLAUDE.md compliance for a file, you should only consider CLAUDE.md files that share a file path with the file or parents.

   Agent 3: Opus bug agent (parallel subagent with agent 4)
   Scan for obvious bugs. Focus only on the diff itself without reading extra context. Flag only significant bugs; ignore nitpicks and likely false positives. Do not flag issues that you cannot validate without looking at context outside of the git diff.

   Agent 4: Opus bug agent (parallel subagent with agent 3)
   Look for problems that exist in the introduced code. This could be security issues, incorrect logic, etc. Only look for issues that fall within the changed code.

   **CRITICAL: We only want HIGH SIGNAL issues.** Flag issues where:
   - The code will fail to compile or parse (syntax errors, type errors, missing imports, unresolved references)
   - The code will definitely produce wrong results regardless of inputs (clear logic errors)
   - Clear, unambiguous CLAUDE.md violations where you can quote the exact rule being broken

   Do NOT flag:
   - Code style or quality concerns
   - Potential issues that depend on specific inputs or state
   - Subjective suggestions or improvements

   If you are not certain an issue is real, do not flag it. False positives erode trust and waste reviewer time.

   In addition to the above, each subagent should be told the PR title and description. This will help provide context regarding the author's intent.

4. For each issue found in the previous step by any of the four agents (the CLAUDE.md issues from agents 1 and 2 as well as the bugs from agents 3 and 4), launch parallel subagents to validate the issue. These subagents should get the PR title and description along with a description of the issue. The agent's job is to review the issue to validate that the stated issue is truly an issue with high confidence. For example, if an issue such as "variable is not defined" was flagged, the subagent's job would be to validate that is actually true in the code. Another example would be CLAUDE.md issues. The agent should validate that the CLAUDE.md rule that was violated is scoped for this file and is actually violated. Use Opus subagents for bugs and logic issues, and sonnet agents for CLAUDE.md violations.

5. Filter out any issues that were not validated in step 4. This step will give us our list of high signal issues for our review.

6. If NO issues were found, post a summary comment using `gh pr comment` (format below), then go to step 9.

7. Create a list of all comments that you plan on leaving. This is only for you to make sure you are comfortable with the comments. Do not post this list anywhere.

8. Post inline comments for each issue using `mcp__github_inline_comment__create_inline_comment` with `confirmed: true`. For each comment:
   - Provide a brief description of the issue
   - For small, self-contained fixes, include a committable suggestion block
   - For larger fixes (6+ lines, structural changes, or changes spanning multiple locations), describe the issue and suggested fix without a suggestion block
   - Never post a committable suggestion UNLESS committing the suggestion fixes the issue entirely. If follow up steps are required, do not leave a committable suggestion.

   An issue about the pull request as a whole (one with no file and line to attach an inline comment to, such as missing tests) cannot be posted inline. Post all such issues together in one comment using `gh pr comment` with `--body`, headed `## Code review` and listing each issue with a brief description and the reason it was flagged. The workflow's permission rules deny any `gh pr comment` command whose text contains `-F`, `--body-file`, `--edit-last` or `--delete-last`, even inside the comment body, so describe such flags in words in this comment (for example "curl's file upload flag") instead of writing them. If the command is denied anyway, rephrase the comment and post it once more; if that is also denied, skip the comment and go on to the verdict (step 9), which alone decides the check.

   **IMPORTANT: Only post ONE comment per unique issue. Do not post duplicate comments.** If an earlier review comment on this pull request already reports the same issue at the same place, you may skip posting it again, but it still goes in the verdict (step 9).

9. Finish with the structured verdict: `issues` is the list of high signal issues from step 5, each with a brief description, the reason it was flagged, and the file path and line when the issue is about a particular place (leave them out for an issue about the pull request as a whole, such as missing tests); an empty list if none were found. List every one of them, including any you did not post again in step 8. The workflow passes or fails the pull request on this list alone, so it must match your findings exactly.

Use this list when evaluating issues in Steps 3 and 4 (these are false positives, do NOT flag):

- Pre-existing issues
- Something that appears to be a bug but is actually correct
- Pedantic nitpicks that a senior engineer would not flag
- Issues that a linter will catch (do not run the linter to verify)
- General code quality concerns (e.g., lack of test coverage, general security issues) unless explicitly required in CLAUDE.md
- Issues mentioned in CLAUDE.md but explicitly silenced in the code (e.g., via a lint ignore comment)

Notes:

- Use gh CLI to interact with GitHub (e.g., fetch pull requests, create comments). Do not use web fetch.
- Create a todo list before starting.
- You must cite and link each issue in inline comments (e.g., if referring to a CLAUDE.md, include a link to it).
- If no issues are found, post a comment with the following format:

---

## Code review

No issues found. Checked for bugs and CLAUDE.md compliance.

---

- When linking to code in inline comments, follow the following format precisely, otherwise the Markdown preview won't render correctly: https://github.com/anthropics/claude-code/blob/c21d3c10bc8e898b7ac1a2d745bdc9bc4e423afe/package.json#L10-L15
  - Requires full git sha
  - You must provide the full sha. Commands like `https://github.com/owner/repo/blob/$(git rev-parse HEAD)/foo/bar` will not work, since your comment will be directly rendered in Markdown.
  - Repo name must match the repo you're code reviewing
  - # sign after the file name
  - Line range format is L[start]-L[end]
  - Provide at least 1 line of context before and after, centered on the line you are commenting about (eg. if you are commenting about lines 5-6, you should link to `L4-7`)
