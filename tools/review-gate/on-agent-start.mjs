// Local review gate, Claude Code SubagentStart hook: notes the commit and tree state for every agent that starts. The
// hook cannot tell yet whether the agent is a /code-review; on-agent-stop.mjs decides that and uses the note.
// Always exits 0 and prints nothing: it runs for every agent, also in CI. No note just means no pass record later.

import fs from "node:fs";
import path from "node:path";
import { pruneStartNotes, snapshot, stateDir, writeJson } from "./state.mjs";

const WEEK_MS = 7 * 24 * 3600 * 1000;

try {
  const input = JSON.parse(fs.readFileSync(0, "utf8"));
  const cwd = input.cwd;
  const agentId = String(input.agent_id ?? "");
  if (typeof cwd === "string" && /^[\w-]+$/.test(agentId)) {
    const dir = stateDir(cwd);
    const note = path.join(dir, "starts", `${agentId}.json`);
    // Keep the first note: a resumed agent is judged from its original start, never from a later commit.
    if (!fs.existsSync(note)) writeJson(note, {
      agentId,
      cwd,
      ...snapshot(cwd),
      startedAt: new Date().toISOString(),
    });
    // Notes of agents that never stopped would pile up; a week is far longer than any review.
    pruneStartNotes(dir, WEEK_MS, Date.now());
  }
} catch {
  // Not a git repo, bad input, or a file error: nothing to record.
}
process.exit(0);
