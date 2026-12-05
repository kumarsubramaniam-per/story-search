import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Checks the review gate's wiring in the repo: Claude Code hooks and deny rules, the ignored personal settings file and
// the executable git hook. Reads files only.
const repoRoot = path.resolve(import.meta.dirname, "../..");
const read = (file: string) => fs.readFileSync(path.join(repoRoot, file), "utf8");
const settings = JSON.parse(read(".claude/settings.json"));

describe("the review gate's wiring", () => {
  it("keeps the Superpowers plugin enabled", () => {
    expect(settings.enabledPlugins["superpowers@claude-plugins-official"]).toBe(true);
  });

  it.each([
    ["SubagentStart", "on-agent-start.mjs"],
    ["SubagentStop", "on-agent-stop.mjs"],
  ])("runs the %s hook script, which exists", (event, script) => {
    expect(settings.hooks[event][0].hooks[0]).toEqual({
      type: "command",
      command: `node "$CLAUDE_PROJECT_DIR/tools/review-gate/${script}"`,
    });
    expect(fs.existsSync(path.join(repoRoot, "tools/review-gate", script))).toBe(true);
  });

  it.each([
    "Bash(node tools/review-gate/waive.mjs:*)",
    "Bash(node ./tools/review-gate/waive.mjs:*)",
    "Bash(node */tools/review-gate/waive.mjs:*)",
    "Bash(git push --no-verify:*)",
    "Bash(git push * --no-verify*)",
  ])("denies Claude %s", (rule) => {
    expect(settings.permissions.deny).toContain(rule);
  });

  it("git-ignores the personal Claude Code settings file", () => {
    expect(read(".gitignore").split("\n")).toContain(".claude/settings.local.json");
  });

  it("ships the pre-push hook as an executable", () => {
    expect(fs.statSync(path.join(repoRoot, "tools/review-gate/git-hooks/pre-push")).mode & 0o111).not.toBe(0);
  });
});
