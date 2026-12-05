import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stateDir, writeJson } from "./state.mjs";
import { makeBareRemote, makeRepo } from "./test-repo";

// Tests for the owner's waiver script, run for real against throwaway repos.
const WAIVE = path.join(import.meta.dirname, "waive.mjs");
const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});
const repo = () => {
  const r = makeRepo();
  cleanups.push(r.cleanup);
  return r;
};
const waive = (cwd: string, args: string[]) => spawnSync("node", [WAIVE, ...args], { cwd, encoding: "utf8" });
const recordPath = (dir: string, commit: string) => path.join(stateDir(dir), "passed", `${commit}.json`);
const readLogLines = (dir: string) =>
  fs
    .readFileSync(path.join(stateDir(dir), "log.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));

describe("waive.mjs", () => {
  it("refuses without a reason", () => {
    const r = repo();
    const result = waive(r.dir, ["  "]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("give a reason");
    expect(fs.existsSync(recordPath(r.dir, r.run(["rev-parse", "HEAD"])))).toBe(false);
  });

  it("refuses on a dirty tree", () => {
    const r = repo();
    fs.writeFileSync(path.join(r.dir, "stray.txt"), "x");
    const result = waive(r.dir, ["sample reason"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("commit or stash your changes first");
    expect(fs.existsSync(recordPath(r.dir, r.run(["rev-parse", "HEAD"])))).toBe(false);
  });

  it("waives HEAD with the reason, logs it and says so", () => {
    const r = repo();
    const head = r.run(["rev-parse", "HEAD"]);
    const result = waive(r.dir, ["sample", "reason"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`review gate: waived ${head.slice(0, 7)} on feature`);
    expect(JSON.parse(fs.readFileSync(recordPath(r.dir, head), "utf8"))).toMatchObject({
      kind: "waiver",
      commit: head,
      branch: "feature",
      reason: "sample reason",
    });
    const lines = readLogLines(r.dir);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ event: "waiver", commit: head, reason: "sample reason" });
  });

  it("leaves an existing review record alone", () => {
    const r = repo();
    const head = r.run(["rev-parse", "HEAD"]);
    writeJson(recordPath(r.dir, head), { kind: "review", commit: head });
    const before = fs.readFileSync(recordPath(r.dir, head), "utf8");
    const result = waive(r.dir, ["sample reason"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("already has a pass record (review)");
    expect(fs.readFileSync(recordPath(r.dir, head), "utf8")).toBe(before);
  });

  it.each([
    ["an unknown kind", (head: string) => ({ kind: "other", commit: head })],
    ["another commit", () => ({ kind: "review", commit: "0".repeat(40) })],
    ["a non-object", () => []],
  ])("replaces an existing record with %s, which the push check would not accept", (_name, make) => {
    const r = repo();
    const head = r.run(["rev-parse", "HEAD"]);
    writeJson(recordPath(r.dir, head), make(head));
    const result = waive(r.dir, ["sample reason"]);
    expect(result.status).toBe(0);
    expect(JSON.parse(fs.readFileSync(recordPath(r.dir, head), "utf8"))).toMatchObject({ kind: "waiver", commit: head });
  });

  it("refuses with a one-line message outside a git repo", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-gate-nogit-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const result = waive(dir, ["sample reason"]);
    expect(result.status).toBe(1);
    expect(result.stderr.trim().split("\n")).toHaveLength(1);
    expect(result.stderr).toMatch(/^review gate: /);
  });

  it("refuses with a one-line message when the record cannot be written", () => {
    const r = repo();
    fs.mkdirSync(stateDir(r.dir), { recursive: true });
    fs.writeFileSync(path.join(stateDir(r.dir), "passed"), "not a folder");
    const result = waive(r.dir, ["sample reason"]);
    expect(result.status).toBe(1);
    expect(result.stderr.trim().split("\n")).toHaveLength(1);
    expect(result.stderr).toMatch(/^review gate: /);
  });

  it("waives from a worktree into the main repo's records, and the push then goes through", () => {
    const r = repo();
    const remote = makeBareRemote();
    cleanups.push(remote.cleanup);
    const wt = `${r.dir}-wt`;
    cleanups.push(() => fs.rmSync(wt, { recursive: true, force: true }));
    r.run(["worktree", "add", "-q", wt, "-b", "other"]);
    r.run(["remote", "add", "origin", remote.dir]);
    r.run(["config", "core.hooksPath", path.join(import.meta.dirname, "git-hooks")]);
    const head = r.run(["rev-parse", "HEAD"]);
    expect(waive(wt, ["sample reason"]).status).toBe(0);
    expect(fs.existsSync(path.join(r.dir, ".git", "review-gate", "passed", `${head}.json`))).toBe(true);
    const pushed = spawnSync("git", ["push", "-q", "origin", "other"], { cwd: wt, encoding: "utf8" });
    expect(pushed.status).toBe(0);
  });
});
