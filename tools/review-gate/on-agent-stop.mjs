// Local review gate, Claude Code SubagentStop hook: when a /code-review agent finishes, judges its verdict and, on a
// pass, writes the pass record that the git pre-push hook looks for. Other agents are ignored.
// Always exits 0: it runs for every agent, also in CI. Problems are reported as a one-line system message.

import fs from "node:fs";
import path from "node:path";
import { appendLog, defaultBranch, readJson, snapshot, stateDir, writeJson } from "./state.mjs";
import { judgeReview, REASON_TEXT } from "./verdict.mjs";

const short = (sha) => (typeof sha === "string" ? sha.slice(0, 7) : "unknown");
// Synchronous write: process.exit right after an async write to a pipe can drop the message on macOS.
const say = (text) => fs.writeSync(1, `${JSON.stringify({ systemMessage: `review gate: ${text}` })}\n`);

// The first line of the review recipe (e.g. "`high effort → …`"), logged to compare with the recorded effort.
function recipeHeader(transcript) {
  try {
    const first = JSON.parse(fs.readFileSync(transcript, "utf8").split("\n", 1)[0]);
    const content = first?.message?.content;
    return typeof content === "string" ? content.split("\n", 1)[0].slice(0, 120) : null;
  } catch {
    return null;
  }
}

function main(input) {
  const agentId = String(input.agent_id ?? "");
  const transcript = input.agent_transcript_path;
  if (!/^[\w-]+$/.test(agentId) || typeof transcript !== "string" || !transcript.endsWith(".jsonl")) return;
  // Claude Code writes these next to the agent's transcript (undocumented; if they change, no pass is recorded).
  const base = transcript.slice(0, -".jsonl".length);
  const skill = readJson(`${base}.forked-skill.json`);
  const isReview = skill !== null && typeof skill === "object" && skill.skillName === "code-review";

  const cwd = typeof input.cwd === "string" ? input.cwd : process.cwd();
  let dir;
  try {
    dir = stateDir(cwd);
  } catch {
    if (isReview) say("could not record the review (not in a git repository)");
    return;
  }
  const notePath = path.join(dir, "starts", `${agentId}.json`);
  if (!isReview) {
    fs.rmSync(notePath, { force: true });
    return;
  }

  try {
    const start = readJson(notePath);
    const meta = readJson(`${base}.meta.json`);
    const repoCwd = typeof start?.cwd === "string" ? start.cwd : cwd;
    const result = judgeReview({
      start,
      now: snapshot(repoCwd),
      effort: skill.effort,
      description: meta?.description,
      message: input.last_assistant_message,
      defaultBranch: defaultBranch(repoCwd),
    });
    const commit = start?.head;
    if (result.pass) {
      writeJson(path.join(dir, "passed", `${commit}.json`), {
        kind: "review",
        commit,
        agentId,
        effort: skill.effort,
        branch: start.branch,
        counts: result.counts,
        reviewedAt: new Date().toISOString(),
      });
    }
    // The start note stays: a resumed review stops again and is judged from the same start.
    appendLog(dir, {
      event: "review",
      outcome: result.pass ? "pass" : "no-pass",
      reason: result.reason,
      commit: commit ?? null,
      branch: start?.branch ?? null,
      effort: skill.effort ?? null,
      recipeHeader: recipeHeader(transcript),
      counts: result.counts,
      agentId,
    });
    say(result.pass ? `pass recorded for ${short(commit)}` : `no pass for ${short(commit)}: ${REASON_TEXT[result.reason]}`);
  } catch (error) {
    say(`could not record the review (${error instanceof Error ? error.message : String(error)})`);
  }
}

try {
  main(JSON.parse(fs.readFileSync(0, "utf8")));
} catch {
  // Bad hook input: nothing to judge.
}
process.exit(0);
