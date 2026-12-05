// Local review gate, run by the git pre-push hook (git-hooks/pre-push) on every push from a clone set up with
// `git config core.hooksPath tools/review-gate/git-hooks`. Refuses the push (exit 1) unless the tip of every pushed
// ref has a pass record: a passing local /code-review or the owner's waiver. Any error also refuses.

import fs from "node:fs";
import path from "node:path";
import { checkPush, lastNoPassReason, parsePushLines } from "./push.mjs";
import { appendLog, defaultBranch, git, readJson, stateDir } from "./state.mjs";
import { REASON_TEXT } from "./verdict.mjs";

const cwd = process.cwd();

function logQuietly(dir, event) {
  try {
    appendLog(dir, event);
  } catch {
    // The log is for people; failing to write it must not change the outcome.
  }
}

try {
  const refs = parsePushLines(fs.readFileSync(0, "utf8"));
  const dir = stateDir(cwd);
  const commits = [];
  const result = checkPush(refs, {
    resolveCommit: (sha) => {
      const commit = git(cwd, ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`]);
      commits.push(commit);
      return commit;
    },
    readRecord: (commit) => readJson(path.join(dir, "passed", `${commit}.json`)),
    defaultBranch: defaultBranch(cwd),
  });
  logQuietly(dir, {
    event: "push",
    outcome: result.allowed ? "allowed" : "refused",
    remoteRefs: refs.map((r) => r.remoteRef),
    commits,
    missing: result.missing.map((m) => m.commit),
  });
  if (!result.allowed) {
    let logText = "";
    try {
      logText = fs.readFileSync(path.join(dir, "log.jsonl"), "utf8");
    } catch {
      // No log yet.
    }
    const lines = ["review gate: push refused."];
    for (const { commit, localRef, reason: whyMissing } of result.missing) {
      if (whyMissing === "default-branch") {
        lines.push(`  ${commit.slice(0, 7)} (${localRef}): pushing to the default branch needs the owner's waiver`);
        continue;
      }
      const reason = lastNoPassReason(logText, commit);
      const why = reason && REASON_TEXT[reason] ? `; last review: ${REASON_TEXT[reason]}` : "";
      lines.push(`  ${commit.slice(0, 7)} (${localRef}): no pass record${why}`);
    }
    lines.push(
      'Run /code-review (medium or higher) on a clean, committed tree, or have the owner waive this commit: node tools/review-gate/waive.mjs "<reason>"',
    );
    process.stderr.write(`${lines.join("\n")}\n`);
    process.exit(1);
  }
  process.exit(0);
} catch (error) {
  process.stderr.write(`review gate: push refused: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
