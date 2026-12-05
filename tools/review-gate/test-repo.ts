import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Test helper (not a test): throwaway git repos under the OS temp folder, so the review gate's tests never touch this
// repo's own .git. Content is made-up neutral text.

const run = (cwd: string, args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

export function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-gate-"));
  run(dir, ["init", "-q", "-b", "feature"]);
  run(dir, ["config", "user.name", "Test"]);
  run(dir, ["config", "user.email", "test@example.com"]);
  run(dir, ["config", "commit.gpgsign", "false"]);
  run(dir, ["config", "tag.gpgsign", "false"]);
  let counter = 0;
  const commit = (message: string) => {
    counter += 1;
    fs.writeFileSync(path.join(dir, `file-${counter}.txt`), `sample text ${counter}\n`);
    run(dir, ["add", "-A"]);
    run(dir, ["commit", "-q", "-m", message]);
    return run(dir, ["rev-parse", "HEAD"]);
  };
  commit("initial");
  return {
    dir,
    commit,
    run: (args: string[]) => run(dir, args),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

export function makeBareRemote() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-gate-remote-"));
  run(dir, ["init", "-q", "--bare"]);
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
