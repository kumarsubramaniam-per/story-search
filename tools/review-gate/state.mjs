// Local review gate: git state and the gate's own records. The records live in <git common dir>/review-gate/, which
// every worktree of the repo shares, so a review recorded in one worktree counts for a push from another.
//   starts/<agent id>.json   commit and tree state when an agent started
//   passed/<commit sha>.json a pass record: a passing review or the owner's waiver
//   log.jsonl                one JSON line per event (ids, commits, counts and reasons only)

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export function snapshot(cwd) {
  const head = git(cwd, ["rev-parse", "HEAD"]);
  let branch = null;
  try {
    branch = git(cwd, ["symbolic-ref", "--short", "-q", "HEAD"]) || null;
  } catch {
    branch = null; // detached HEAD: symbolic-ref exits non-zero
  }
  // Untracked files count: a review of a tree with stray files did not review exactly the commit.
  // --no-optional-locks: plain `git status` may rewrite the index under index.lock, which would make a commit running
  // at the same moment fail. This hook runs for every agent, so it must never take that lock.
  const clean = git(cwd, ["--no-optional-locks", "status", "--porcelain"]) === "";
  return { head, branch, clean };
}

export function defaultBranch(cwd) {
  try {
    return git(cwd, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).replace(/^origin\//, "");
  } catch {
    return "main";
  }
}

export function stateDir(cwd) {
  // Resolved here rather than with --path-format=absolute, which needs git 2.31 or newer.
  return path.join(path.resolve(cwd, git(cwd, ["rev-parse", "--git-common-dir"])), "review-gate");
}

export function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Write then rename, so a reader never sees a half-written record.
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

export function appendLog(dir, event) {
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, "log.jsonl"), `${JSON.stringify({ time: new Date().toISOString(), ...event })}\n`);
}

export function pruneStartNotes(dir, maxAgeMs, nowMs) {
  const starts = path.join(dir, "starts");
  let names;
  try {
    names = fs.readdirSync(starts);
  } catch {
    return;
  }
  for (const name of names) {
    const file = path.join(starts, name);
    try {
      if (fs.statSync(file).mtimeMs < nowMs - maxAgeMs) fs.rmSync(file, { force: true });
    } catch {
      // Another hook may have removed it meanwhile.
    }
  }
}
