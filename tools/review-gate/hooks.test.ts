import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeRepo } from "./test-repo";

// Tests for the Claude Code hook scripts (SubagentStart / SubagentStop). They run the real scripts with made-up hook
// input against throwaway repos; the agent's sidecar files are fakes shaped like Claude Code's.
const here = import.meta.dirname;
const START = path.join(here, "on-agent-start.mjs");
const STOP = path.join(here, "on-agent-stop.mjs");
const fence = "```";
const MARKER = "zebra-quartz-marker"; // a word that must never reach the gate's log
const verdictMessage = (json: string) => `Reviewed the branch; ${MARKER} looked fine.\n\n${fence}json\n${json}\n${fence}`;

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});
const repo = () => {
  const r = makeRepo();
  cleanups.push(r.cleanup);
  return r;
};
const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-gate-agent-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

function runHook(script: string, input: unknown, cwd: string) {
  const stdin = typeof input === "string" ? input : JSON.stringify(input);
  return spawnSync("node", [script], { input: stdin, cwd, encoding: "utf8" });
}

// Fake agent record files, as Claude Code writes them next to the agent's transcript.
function fakeAgent(opts: { skill?: unknown; description?: string } = {}) {
  const dir = path.join(tempDir(), "subagents");
  fs.mkdirSync(dir);
  const transcript = path.join(dir, "agent-x.jsonl");
  fs.writeFileSync(transcript, `${JSON.stringify({ message: { content: "`high effort → sample`\nrest of recipe" } })}\n`);
  const skill = "skill" in opts ? opts.skill : { skillName: "code-review", effort: "medium" };
  if (skill !== undefined) fs.writeFileSync(path.join(dir, "agent-x.forked-skill.json"), JSON.stringify(skill));
  fs.writeFileSync(
    path.join(dir, "agent-x.meta.json"),
    JSON.stringify({ description: opts.description ?? "/code-review medium" }),
  );
  return transcript;
}

const gateDir = (dir: string) => path.join(dir, ".git", "review-gate");
const readLog = (dir: string) => {
  const file = path.join(gateDir(dir), "log.jsonl");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
};
const systemMessage = (stdout: string) => JSON.parse(stdout).systemMessage as string;

function review(dir: string, transcript: string, message: string, agentId = "x") {
  const start = runHook(START, { agent_id: agentId, cwd: dir, hook_event_name: "SubagentStart" }, dir);
  const stop = () =>
    runHook(
      STOP,
      {
        agent_id: agentId,
        cwd: dir,
        agent_transcript_path: transcript,
        last_assistant_message: message,
        hook_event_name: "SubagentStop",
      },
      dir,
    );
  return { start, stop };
}

describe("a code-review agent", () => {
  it("records a pass for a clean review with no findings, without logging the review's text", () => {
    const r = repo();
    const head = r.run(["rev-parse", "HEAD"]);
    const { start, stop } = review(r.dir, fakeAgent(), verdictMessage("[]"));
    expect(start.status).toBe(0);
    const result = stop();
    expect(result.status).toBe(0);
    const record = JSON.parse(fs.readFileSync(path.join(gateDir(r.dir), "passed", `${head}.json`), "utf8"));
    expect(record).toMatchObject({ kind: "review", commit: head, effort: "medium", branch: "feature" });
    expect(systemMessage(result.stdout)).toMatch(/^review gate: pass recorded for /);
    const log = readLog(r.dir);
    const lines = log.trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ event: "review", outcome: "pass", commit: head });
    expect(lines[0].recipeHeader).toMatch(/^`high effort/);
    expect(log).not.toContain(MARKER);
  });

  it("records no pass when the review has an important finding", () => {
    const r = repo();
    const { stop } = review(r.dir, fakeAgent(), verdictMessage('[{"severity":"important"}]'));
    const result = stop();
    expect(fs.existsSync(path.join(gateDir(r.dir), "passed"))).toBe(false);
    expect(systemMessage(result.stdout)).toContain("the review found issues above nit level");
  });

  it("records no pass when a file appears while the review runs", () => {
    const r = repo();
    const { stop } = review(r.dir, fakeAgent(), verdictMessage("[]"));
    fs.writeFileSync(path.join(r.dir, "stray.txt"), "x");
    expect(systemMessage(stop().stdout)).toContain("not clean when the review finished");
  });

  it("records no pass when a commit lands while the review runs", () => {
    const r = repo();
    const { stop } = review(r.dir, fakeAgent(), verdictMessage("[]"));
    r.commit("during review");
    expect(systemMessage(stop().stdout)).toContain("commit changed while the review ran");
  });

  it("keeps an earlier pass when a resumed review later fails", () => {
    const r = repo();
    const head = r.run(["rev-parse", "HEAD"]);
    const transcript = fakeAgent();
    const first = review(r.dir, transcript, verdictMessage("[]"));
    first.stop();
    const second = runHook(
      STOP,
      {
        agent_id: "x",
        cwd: r.dir,
        agent_transcript_path: transcript,
        last_assistant_message: verdictMessage('[{"severity":"important"}]'),
      },
      r.dir,
    );
    expect(second.status).toBe(0);
    expect(fs.existsSync(path.join(gateDir(r.dir), "passed", `${head}.json`))).toBe(true);
  });

  it("keeps the first start note when the same agent starts again, so a resumed review cannot pass a newer commit", () => {
    const r = repo();
    const first = r.run(["rev-parse", "HEAD"]);
    const transcript = fakeAgent();
    runHook(START, { agent_id: "x", cwd: r.dir }, r.dir);
    const second = r.commit("fix after review");
    runHook(START, { agent_id: "x", cwd: r.dir }, r.dir);
    const note = JSON.parse(fs.readFileSync(path.join(gateDir(r.dir), "starts", "x.json"), "utf8"));
    expect(note.head).toBe(first);
    const stop = runHook(
      STOP,
      { agent_id: "x", cwd: r.dir, agent_transcript_path: transcript, last_assistant_message: verdictMessage("[]") },
      r.dir,
    );
    expect(systemMessage(stop.stdout)).toContain("commit changed while the review ran");
    expect(fs.existsSync(path.join(gateDir(r.dir), "passed", `${second}.json`))).toBe(false);
  });

  it("reports an unknown commit when it never saw the review start", () => {
    const r = repo();
    const result = runHook(
      STOP,
      { agent_id: "x", cwd: r.dir, agent_transcript_path: fakeAgent(), last_assistant_message: verdictMessage("[]") },
      r.dir,
    );
    expect(result.status).toBe(0);
    expect(systemMessage(result.stdout)).toContain("no pass for unknown");
  });
});

describe("output", () => {
  it("delivers the whole message even when the hook exits right after writing it", () => {
    const r = repo();
    const { stop } = review(r.dir, fakeAgent(), verdictMessage("[]"));
    const result = stop();
    expect(result.stdout.endsWith("}\n")).toBe(true);
    expect(() => JSON.parse(result.stdout)).not.toThrow();
  });
});

describe("other agents", () => {
  it("are ignored, and their start note is removed", () => {
    const r = repo();
    const { start, stop } = review(r.dir, fakeAgent({ skill: undefined }), "done");
    expect(start.status).toBe(0);
    expect(fs.existsSync(path.join(gateDir(r.dir), "starts", "x.json"))).toBe(true);
    const result = stop();
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(fs.existsSync(path.join(gateDir(r.dir), "starts", "x.json"))).toBe(false);
    expect(fs.existsSync(path.join(gateDir(r.dir), "passed"))).toBe(false);
  });

  it("include forked skills other than code-review", () => {
    const r = repo();
    const { stop } = review(r.dir, fakeAgent({ skill: { skillName: "simplify", effort: "max" } }), verdictMessage("[]"));
    const result = stop();
    expect(result.stdout).toBe("");
    expect(fs.existsSync(path.join(gateDir(r.dir), "passed"))).toBe(false);
  });
});

describe("hooks outside a repo or with bad input", () => {
  it("on-agent-start exits quietly in a folder that is not a git repo", () => {
    const dir = tempDir();
    const result = runHook(START, { agent_id: "x", cwd: dir }, dir);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
  });

  it("on-agent-stop stays silent for another agent in a folder that is not a git repo", () => {
    const dir = tempDir();
    const result = runHook(
      STOP,
      { agent_id: "x", cwd: dir, agent_transcript_path: fakeAgent({ skill: undefined }), last_assistant_message: "done" },
      dir,
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
  });

  it("on-agent-stop says it could not record a review in a folder that is not a git repo", () => {
    const dir = tempDir();
    const result = runHook(
      STOP,
      { agent_id: "x", cwd: dir, agent_transcript_path: fakeAgent(), last_assistant_message: verdictMessage("[]") },
      dir,
    );
    expect(result.status).toBe(0);
    expect(systemMessage(result.stdout)).toContain("could not record the review");
  });

  it.each([START, STOP])("%s exits 0 when stdin is not JSON", (script) => {
    const dir = tempDir();
    const result = runHook(script, "not json", dir);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
  });
});

describe("worktrees", () => {
  it("record a start from a worktree in the main repo's state folder", () => {
    const r = repo();
    const wt = `${r.dir}-wt`;
    cleanups.push(() => fs.rmSync(wt, { recursive: true, force: true }));
    r.run(["worktree", "add", "-q", wt, "-b", "other"]);
    const result = runHook(START, { agent_id: "w", cwd: wt }, wt);
    expect(result.status).toBe(0);
    const note = JSON.parse(fs.readFileSync(path.join(gateDir(r.dir), "starts", "w.json"), "utf8"));
    expect(note).toMatchObject({ agentId: "w", branch: "other", clean: true });
  });
});
