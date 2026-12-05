// Local review gate: the owner's waiver. Lets the current commit (HEAD) be pushed without a passing local review.
// For the owner only: run it as a `!` command in Claude Code or in a normal terminal. Claude is denied running it
// (.claude/settings.json), which is a reminder rather than a wall. Usage: node tools/review-gate/waive.mjs "<reason>"

import fs from "node:fs";
import path from "node:path";
import { isValidRecord } from "./push.mjs";
import { appendLog, readJson, snapshot, stateDir, writeJson } from "./state.mjs";

const fail = (text) => {
  fs.writeSync(2, `review gate: ${text}\n`);
  process.exit(1);
};

const reason = process.argv.slice(2).join(" ").trim();
if (!reason) fail('give a reason: node tools/review-gate/waive.mjs "<reason>"');

const cwd = process.cwd();
let state;
try {
  state = snapshot(cwd);
} catch {
  fail("run this inside the repository (or one of its worktrees) on the commit to waive");
}
const { head, branch, clean } = state;
if (!clean) fail("commit or stash your changes first; a waiver covers one committed state");

try {
  const dir = stateDir(cwd);
  const file = path.join(dir, "passed", `${head}.json`);
  const existing = readJson(file);
  // Only a record the push check accepts makes a waiver unnecessary; anything else is replaced.
  if (isValidRecord(existing, head)) {
    fs.writeSync(1, 
      `review gate: ${head.slice(0, 7)} already has a pass record (${existing.kind}); nothing to waive\n`,
    );
    process.exit(0);
  }

  writeJson(file, { kind: "waiver", commit: head, branch, reason, waivedAt: new Date().toISOString() });
  appendLog(dir, { event: "waiver", commit: head, branch, reason });
  fs.writeSync(1, `review gate: waived ${head.slice(0, 7)} on ${branch ?? "a detached HEAD"}\n`);
} catch (error) {
  fail(`could not record the waiver (${error instanceof Error ? error.message.split("\n")[0] : String(error)})`);
}
