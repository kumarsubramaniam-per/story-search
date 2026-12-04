import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { command, judge } from "./gate.mjs"; // types from gate.d.mts

// Tests for the CI review gate and the files the workflow loads with it. Offline: no GitHub or model calls; verdicts
// are made-up JSON.
const here = import.meta.dirname;
const repoRoot = path.resolve(here, "../..");
const read = (file: string) => fs.readFileSync(path.join(repoRoot, file), "utf8");
const issue = { file: "packages/sample/a.ts", line: 12, description: "A sample bug", reason: "bug" };

describe("judge", () => {
  it("passes a well-formed verdict with no issues", () => {
    expect(judge('{"issues":[]}')).toEqual({ pass: true, lines: ["The review found no issues."] });
  });

  it("fails when there is no verdict, since the review may not have run", () => {
    for (const raw of [undefined, "", "  \n"]) {
      const result = judge(raw);
      expect(result.pass, String(raw)).toBe(false);
      expect(result.lines[0]).toMatch(/^::error::The review returned no verdict/);
    }
  });

  it("fails on a verdict that is not JSON or has no issues list", () => {
    for (const raw of ["not json", "null", "[]", "{}", '{"issues":"none"}', '{"issues":null}', "42"]) {
      const result = judge(raw);
      expect(result.pass, raw).toBe(false);
      expect(result.lines).toHaveLength(1);
      expect(result.lines[0], raw).toMatch(/^::error::The review's verdict (is not valid JSON|has no "issues" list)/);
    }
  });

  it("fails on any issue and lists each one as an error", () => {
    const result = judge(JSON.stringify({ issues: [issue, { ...issue, line: undefined, file: "README.md", reason: "CLAUDE.md adherence" }] }));
    expect(result.pass).toBe(false);
    expect(result.lines).toEqual([
      "::error::The review found 2 high-confidence issue(s); see its comments on the pull request.",
      "::error::packages/sample/a.ts:12: A sample bug (bug)",
      "::error::README.md: A sample bug (CLAUDE.md adherence)",
    ]);
  });

  it("still fails, with placeholders, on issues with missing or odd fields", () => {
    const result = judge(JSON.stringify({ issues: [{}, null, { file: ["x"], description: 7 }] }));
    expect(result.pass).toBe(false);
    expect(result.lines.slice(1)).toEqual(["::error::(no file): (no description)", "::error::(no file): (no description)", "::error::(no file): 7"]);
  });
});

describe("command", () => {
  it("escapes line breaks and %, so the review's text cannot start a workflow command of its own", () => {
    const line = command("A sample bug\n::add-mask::secret\r\n::stop-commands::x 100%");
    expect(line).toBe("::error::A sample bug%0A::add-mask::secret%0D%0A::stop-commands::x 100%25");
    expect(line.split(/\r|\n/)).toHaveLength(1);
  });
});

describe("gate-cli.mjs, the script the workflow runs", () => {
  const run = (verdict?: string, dir = here) =>
    spawnSync(process.execPath, [path.join(dir, "gate-cli.mjs")], {
      env: { PATH: process.env.PATH, ...(verdict === undefined ? {} : { REVIEW_VERDICT: verdict }) },
      encoding: "utf8",
    });

  it("exits 0 on a clean verdict and 1 otherwise, printing the result", () => {
    const clean = run('{"issues":[]}');
    expect(clean.status).toBe(0);
    expect(clean.stdout).toBe("The review found no issues.\n");
    const found = run(JSON.stringify({ issues: [issue] }));
    expect(found.status).toBe(1);
    expect(found.stdout).toContain("::error::packages/sample/a.ts:12: A sample bug (bug)");
    expect(run().status).toBe(1);
  });

  it("still judges when run through a symlinked path, rather than skipping the decision and exiting 0", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gate-test-"));
    try {
      const link = path.join(tmp, "link");
      fs.symlinkSync(here, link, "dir");
      const found = run(JSON.stringify({ issues: [issue] }), link);
      expect(found.status).toBe(1);
      expect(found.stdout).toContain("::error::packages/sample/a.ts:12: A sample bug (bug)");
      expect(run('{"issues":[]}', link).status).toBe(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("verdict-schema.json", () => {
  const schema = JSON.parse(read(".github/claude-review/verdict-schema.json"));

  it("requires the issues list the gate reads, with the fields it prints", () => {
    expect(schema.required).toEqual(["issues"]);
    expect(schema.properties.issues.type).toBe("array");
    expect(Object.keys(schema.properties.issues.items.properties)).toEqual(["file", "line", "description", "reason"]);
  });

  it("has no single quote, since the workflow wraps it in single quotes in claude_args", () => {
    expect(JSON.stringify(schema)).not.toContain("'");
  });
});

describe("review.md", () => {
  const prompt = read(".github/claude-review/review.md");

  it("reviews every push: no step that stops because Claude already commented", () => {
    expect(prompt).not.toMatch(/already commented on this PR/);
    expect(prompt).not.toMatch(/stop and do not proceed/);
    expect(prompt).toContain("Review the pull request in full every time you are asked");
  });

  it("validates the issues of all four review agents, so CLAUDE.md issues reach the verdict", () => {
    expect(prompt).toContain("4. For each issue found in the previous step by any of the four agents");
    expect(prompt).not.toMatch(/issue found in the previous step by agents 3 and 4/);
  });

  it("ends with the structured verdict and keeps the plugin's attribution", () => {
    expect(prompt).toContain("Finish with the structured verdict");
    expect(prompt).toContain("anthropics/claude-plugins-official");
    expect(prompt).toContain("Apache License 2.0");
    expect(read(".github/claude-review/LICENSE")).toContain("Apache License");
  });
});

describe("the workflow", () => {
  const workflow = read(".github/workflows/claude-code-review.yml");

  it("keeps the required check's job name and gates on the verdict through env, with gate.mjs", () => {
    expect(workflow).toMatch(/^ {2}claude-review:$/m); // the main branch ruleset requires this name
    expect(workflow).toContain("REVIEW_VERDICT: ${{ steps.claude-review.outputs.structured_output }}");
    expect(workflow).toContain("run: node .github/claude-review/gate-cli.mjs");
    expect(workflow).toContain("--json-schema '${{ steps.load.outputs.schema }}'");
    expect(workflow).toContain("cat .github/claude-review/review.md");
  });

  it("never deletes or edits comments itself", () => {
    expect(workflow).not.toMatch(/-X (DELETE|PATCH)/);
    expect(workflow).not.toMatch(/(pull-requests|issues): write/);
  });

  // Claude Code's tool rules match a command against a pattern where `*` stands for any text. This is a simplified
  // matcher of that kind, to check that the workflow's rules cover the commands they are meant to; it is not Claude
  // Code's own matcher, so the real check is the rules' wording plus the review run.
  const rules = (flag: string) =>
    [...(workflow.match(new RegExp(`${flag} "([^"]*)"`))?.[1] ?? "").matchAll(/Bash\(([^)]*)\)/g)].map((m) => m[1].replace(/:\*$/, "*"));
  const matches = (pattern: string, cmd: string) =>
    new RegExp(`^${pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(cmd);
  const denied = (cmd: string) => rules("--disallowedTools").some((p) => matches(p, cmd));
  const allowed = (cmd: string) => rules("--allowedTools").some((p) => matches(p, cmd)) && !denied(cmd);

  it("lets the reviewer post its summary, but not edit or delete earlier comments or post a file", () => {
    for (const cmd of [
      'gh pr comment 7 --body "No issues found. Checked for bugs and CLAUDE.md compliance."',
      "gh pr comment 7 --repo sample/repo -b \"A Non-Fatal note\"",
      "gh pr view 7 --comments",
    ]) {
      expect(allowed(cmd), cmd).toBe(true);
    }
    for (const cmd of [
      "gh pr comment 7 --edit-last --body x",
      "gh pr comment 7 --delete-last --yes",
      "gh pr comment --delete-last",
      "gh pr comment 7 --body-file notes.txt",
      "gh pr comment 7 --body-file=notes.txt",
      "gh pr comment 7 -F notes.txt",
      "gh pr comment 7 -Fnotes.txt",
      "gh pr comment 7 -F=notes.txt",
      "gh pr comment 7 -F/tmp/notes.txt",
      "gh pr comment -F notes.txt 7",
    ]) {
      expect(denied(cmd), cmd).toBe(true);
    }
  });
});
