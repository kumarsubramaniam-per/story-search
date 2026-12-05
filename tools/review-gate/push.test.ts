import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkPush, lastNoPassReason, parsePushLines } from "./push.mjs"; // types from push.d.mts
import { stateDir, writeJson } from "./state.mjs";
import { makeBareRemote, makeRepo } from "./test-repo";

// Tests for the push check: the pure logic with stub lookups, then real pushes from a throwaway repo into a throwaway
// bare remote with this folder's git-hooks as core.hooksPath.
const ZERO = "0".repeat(40);
const A = "a".repeat(40);
const B = "b".repeat(40);
const ref = (localSha: string, localRef = "refs/heads/feature", remoteSha = ZERO) => ({
  localRef,
  localSha,
  remoteRef: localRef,
  remoteSha,
});
const deps = (records: Record<string, unknown>) => ({
  resolveCommit: (sha: string) => sha,
  readRecord: (commit: string) => records[commit] ?? null,
  defaultBranch: "main",
});

describe("parsePushLines", () => {
  it("reads one ref per line", () => {
    expect(parsePushLines(`refs/heads/x ${A} refs/heads/x ${ZERO}\nrefs/tags/t ${B} refs/tags/t ${ZERO}\n`)).toEqual([
      { localRef: "refs/heads/x", localSha: A, remoteRef: "refs/heads/x", remoteSha: ZERO },
      { localRef: "refs/tags/t", localSha: B, remoteRef: "refs/tags/t", remoteSha: ZERO },
    ]);
  });

  it("reads an empty input as no refs", () => {
    expect(parsePushLines("")).toEqual([]);
  });

  it("throws on a line without four fields", () => {
    expect(() => parsePushLines(`refs/heads/x ${A} refs/heads/x`)).toThrow("unexpected pre-push input");
  });
});

describe("checkPush", () => {
  it("allows a commit with a review record", () => {
    expect(checkPush([ref(A)], deps({ [A]: { kind: "review", commit: A } }))).toEqual({ allowed: true, missing: [] });
  });

  it("allows a commit with a waiver record", () => {
    expect(checkPush([ref(A)], deps({ [A]: { kind: "waiver", commit: A } })).allowed).toBe(true);
  });

  it("refuses a commit without a record and lists it", () => {
    expect(checkPush([ref(A)], deps({}))).toEqual({
      allowed: false,
      missing: [{ commit: A, localRef: "refs/heads/feature", reason: "no-record" }],
    });
  });

  it("skips deletions, which need no record", () => {
    expect(checkPush([ref(ZERO, "refs/heads/feature", A)], deps({})).allowed).toBe(true);
  });

  it("checks a new branch like any other push", () => {
    expect(checkPush([ref(A, "refs/heads/new", ZERO)], deps({})).allowed).toBe(false);
  });

  it.each([
    ["a record for another commit", { kind: "review", commit: B }],
    ["a record of an unknown kind", { kind: "other", commit: A }],
    ["a record that is not an object", "review"],
  ])("does not count %s", (_name, record) => {
    expect(checkPush([ref(A)], deps({ [A]: record })).allowed).toBe(false);
  });

  it("refuses when one of several refs lacks a record, naming only that one", () => {
    const result = checkPush([ref(A), ref(B, "refs/heads/other")], deps({ [A]: { kind: "review", commit: A } }));
    expect(result).toEqual({
      allowed: false,
      missing: [{ commit: B, localRef: "refs/heads/other", reason: "no-record" }],
    });
  });

  it("refuses a reviewed commit pushed to the default branch without a waiver", () => {
    const toMain = { ...ref(A, "refs/heads/feature"), remoteRef: "refs/heads/main" };
    expect(checkPush([toMain], deps({ [A]: { kind: "review", commit: A } }))).toEqual({
      allowed: false,
      missing: [{ commit: A, localRef: "refs/heads/feature", reason: "default-branch" }],
    });
  });

  it("allows a waived commit to the default branch", () => {
    const toMain = { ...ref(A, "refs/heads/feature"), remoteRef: "refs/heads/main" };
    expect(checkPush([toMain], deps({ [A]: { kind: "waiver", commit: A } })).allowed).toBe(true);
  });

  it("checks the commit a tag points to", () => {
    const tagObject = "c".repeat(40);
    const result = checkPush([ref(tagObject, "refs/tags/v1")], {
      resolveCommit: (sha: string) => (sha === tagObject ? A : sha),
      readRecord: (commit: string) => (commit === A ? { kind: "review", commit: A } : null),
      defaultBranch: "main",
    });
    expect(result.allowed).toBe(true);
  });
});

describe("lastNoPassReason", () => {
  const line = (commit: string, outcome: string, reason: string) =>
    JSON.stringify({ event: "review", outcome, reason, commit });

  it("returns the latest no-pass reason for the commit", () => {
    const log = [line(A, "no-pass", "dirty-now"), line(B, "no-pass", "low-effort"), line(A, "no-pass", "head-moved")];
    expect(lastNoPassReason(log.join("\n"), A)).toBe("head-moved");
  });

  it("skips passes, other events and unparsable lines", () => {
    const log = [line(A, "no-pass", "dirty-now"), "{broken", line(A, "pass", "pass"), '{"event":"push"}'];
    expect(lastNoPassReason(log.join("\n"), A)).toBe("dirty-now");
  });

  it("returns null when the commit has no failed review", () => {
    expect(lastNoPassReason(line(B, "no-pass", "dirty-now"), A)).toBeNull();
  });
});

describe("the pre-push hook", () => {
  const hooksPath = path.join(import.meta.dirname, "git-hooks");
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function setup() {
    const r = makeRepo();
    const remote = makeBareRemote();
    cleanups.push(r.cleanup, remote.cleanup);
    r.run(["remote", "add", "origin", remote.dir]);
    r.run(["config", "core.hooksPath", hooksPath]);
    return r;
  }
  const push = (dir: string, args: string[], env: NodeJS.ProcessEnv = {}) =>
    spawnSync("git", ["push", "-q", "origin", ...args], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, CLAUDECODE: "", ...env },
    });
  const record = (dir: string, commit: string) =>
    writeJson(path.join(stateDir(dir), "passed", `${commit}.json`), { kind: "review", commit });
  const head = (r: ReturnType<typeof makeRepo>) => r.run(["rev-parse", "HEAD"]);

  it("refuses a push with no pass record, even before the gate's folder exists", () => {
    const r = setup();
    expect(fs.existsSync(stateDir(r.dir))).toBe(false);
    const result = push(r.dir, ["feature"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("review gate: push refused.");
    expect(result.stderr).toContain(head(r).slice(0, 7));
  });

  it("names the last failed review's reason", () => {
    const r = setup();
    const line = { event: "review", outcome: "no-pass", reason: "dirty-now", commit: head(r) };
    fs.mkdirSync(stateDir(r.dir), { recursive: true });
    fs.writeFileSync(path.join(stateDir(r.dir), "log.jsonl"), `${JSON.stringify(line)}\n`);
    expect(push(r.dir, ["feature"]).stderr).toContain("not clean when the review finished");
  });

  it("allows a push with a pass record and logs it", () => {
    const r = setup();
    record(r.dir, head(r));
    expect(push(r.dir, ["feature"]).status).toBe(0);
    const event = JSON.parse(fs.readFileSync(path.join(stateDir(r.dir), "log.jsonl"), "utf8").trim());
    expect(event).toMatchObject({ event: "push", outcome: "allowed", commits: [head(r)] });
  });

  it("gates the same way whether or not Claude Code is pushing", () => {
    const r = setup();
    expect(push(r.dir, ["feature"], { CLAUDECODE: "1" }).status).not.toBe(0);
    expect(push(r.dir, ["feature"], { CLAUDECODE: "" }).status).not.toBe(0);
  });

  it("allows an annotated tag on a recorded commit and refuses one on an unrecorded commit", () => {
    const r = setup();
    record(r.dir, head(r));
    r.run(["tag", "-a", "v1", "-m", "first"]);
    expect(push(r.dir, ["v1"]).status).toBe(0);
    r.commit("second");
    r.run(["tag", "-a", "v2", "-m", "second"]);
    expect(push(r.dir, ["v2"]).status).not.toBe(0);
  });

  it("allows deleting a remote branch without any record", () => {
    const r = setup();
    record(r.dir, head(r));
    expect(push(r.dir, ["feature"]).status).toBe(0);
    fs.rmSync(path.join(stateDir(r.dir), "passed"), { recursive: true });
    expect(push(r.dir, [":feature"]).status).toBe(0);
  });

  it("refuses pushing a reviewed commit straight to main and says a waiver is needed", () => {
    const r = setup();
    record(r.dir, head(r));
    const result = push(r.dir, ["feature:main"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("the default branch needs the owner's waiver");
  });

  it.skipIf(fs.existsSync("/usr/bin/node") || fs.existsSync("/bin/node"))(
    "says node is missing when the hook cannot find it",
    () => {
      const r = setup();
      const result = push(r.dir, ["feature"], { PATH: "/usr/bin:/bin" });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("review gate: node not found on PATH");
    },
  );

  it("accepts a record written from a worktree for a push from the main tree", () => {
    const r = setup();
    const wt = `${r.dir}-wt`;
    cleanups.push(() => fs.rmSync(wt, { recursive: true, force: true }));
    r.run(["worktree", "add", "-q", wt, "-b", "other"]);
    record(wt, head(r));
    expect(push(r.dir, ["feature"]).status).toBe(0);
  });
});
