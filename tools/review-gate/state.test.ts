import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appendLog, defaultBranch, pruneStartNotes, readJson, snapshot, stateDir, writeJson } from "./state.mjs"; // types from state.d.mts
import { makeBareRemote, makeRepo } from "./test-repo";

// Tests for the review gate's git and file helpers, against throwaway repos in the OS temp folder.
const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});
const repo = () => {
  const r = makeRepo();
  cleanups.push(r.cleanup);
  return r;
};
const realpath = (p: string) => fs.realpathSync(p);

describe("snapshot", () => {
  it("reports HEAD, the branch and a clean tree", () => {
    const r = repo();
    expect(snapshot(r.dir)).toEqual({ head: r.run(["rev-parse", "HEAD"]), branch: "feature", clean: true });
  });

  it("counts an untracked file as a dirty tree", () => {
    const r = repo();
    fs.writeFileSync(path.join(r.dir, "new.txt"), "x");
    expect(snapshot(r.dir).clean).toBe(false);
  });

  it("reports a detached HEAD as a null branch", () => {
    const r = repo();
    r.run(["checkout", "-q", "--detach"]);
    expect(snapshot(r.dir).branch).toBeNull();
  });

  it("does not rewrite git's index, so it never takes the index lock", () => {
    const r = repo();
    const index = path.join(r.dir, ".git", "index");
    const past = new Date(Date.now() - 3600 * 1000);
    fs.utimesSync(index, past, past);
    const tracked = path.join(r.dir, "file-1.txt");
    fs.utimesSync(tracked, new Date(), new Date()); // stat change only: plain `git status` would refresh the index
    snapshot(r.dir);
    expect(fs.statSync(index).mtimeMs).toBeLessThan(Date.now() - 60 * 1000); // still the old time: not rewritten
  });
});

describe("stateDir on a git without --path-format", () => {
  it("still finds the state folder", () => {
    const r = repo();
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "review-gate-bin-"));
    cleanups.push(() => fs.rmSync(bin, { recursive: true, force: true }));
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    fs.writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh\ncase "$*" in *--path-format*) echo "unknown option" >&2; exit 129;; esac\nexec "${realGit}" "$@"\n`,
      { mode: 0o755 },
    );
    const savedPath = process.env.PATH;
    process.env.PATH = `${bin}:${savedPath}`;
    try {
      expect(realpath(path.dirname(stateDir(r.dir)))).toBe(realpath(path.join(r.dir, ".git")));
    } finally {
      process.env.PATH = savedPath;
    }
  });
});

describe("defaultBranch", () => {
  it("falls back to main without a remote", () => {
    expect(defaultBranch(repo().dir)).toBe("main");
  });

  it("reads origin's HEAD when it is set", () => {
    const r = repo();
    const remote = makeBareRemote();
    cleanups.push(remote.cleanup);
    r.run(["remote", "add", "origin", remote.dir]);
    r.run(["push", "-q", "origin", "feature"]);
    r.run(["remote", "set-head", "origin", "feature"]);
    expect(defaultBranch(r.dir)).toBe("feature");
  });
});

describe("stateDir", () => {
  it("is review-gate inside the repo's .git", () => {
    const r = repo();
    expect(realpath(path.dirname(stateDir(r.dir)))).toBe(realpath(path.join(r.dir, ".git")));
    expect(path.basename(stateDir(r.dir))).toBe("review-gate");
  });

  it("is the main repo's folder when called from a worktree", () => {
    const r = repo();
    const wt = `${r.dir}-wt`;
    cleanups.push(() => fs.rmSync(wt, { recursive: true, force: true }));
    r.run(["worktree", "add", "-q", wt, "-b", "other"]);
    expect(realpath(path.dirname(stateDir(wt)))).toBe(realpath(path.join(r.dir, ".git")));
  });
});

describe("readJson and writeJson", () => {
  it("round-trips a value into a folder that does not exist yet", () => {
    const file = path.join(repo().dir, "a", "b", "x.json");
    writeJson(file, { kind: "review", n: 1 });
    expect(readJson(file)).toEqual({ kind: "review", n: 1 });
  });

  it("returns null for a missing file", () => {
    expect(readJson(path.join(repo().dir, "missing.json"))).toBeNull();
  });

  it("returns null for an unparsable file", () => {
    const file = path.join(repo().dir, "bad.json");
    fs.writeFileSync(file, "{bad");
    expect(readJson(file)).toBeNull();
  });
});

describe("appendLog", () => {
  it("appends one parseable line per event, each with a time", () => {
    const dir = path.join(repo().dir, "state");
    appendLog(dir, { event: "a" });
    appendLog(dir, { event: "b" });
    const lines = fs.readFileSync(path.join(dir, "log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((l) => l.event)).toEqual(["a", "b"]);
    for (const line of lines) expect(Number.isNaN(Date.parse(line.time))).toBe(false);
  });
});

describe("pruneStartNotes", () => {
  it("removes notes older than the limit and keeps fresh ones", () => {
    const dir = path.join(repo().dir, "state");
    const old = path.join(dir, "starts", "old.json");
    const fresh = path.join(dir, "starts", "fresh.json");
    writeJson(old, {});
    writeJson(fresh, {});
    const now = Date.now();
    const eightDaysAgo = (now - 8 * 24 * 3600 * 1000) / 1000;
    fs.utimesSync(old, eightDaysAgo, eightDaysAgo);
    pruneStartNotes(dir, 7 * 24 * 3600 * 1000, now);
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
  });

  it("does nothing when there is no starts folder", () => {
    expect(() => pruneStartNotes(path.join(repo().dir, "none"), 1000, Date.now())).not.toThrow();
  });
});
