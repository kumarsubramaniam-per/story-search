import { describe, expect, it } from "vitest";
import { isAcceptedEffort, isPlainReview, judgeReview, parseFindings, REASON_TEXT } from "./verdict.mjs"; // types from verdict.d.mts

// Tests for the local review gate's verdict logic: pure functions, no git and no files.
const fence = "```";
const block = (json: string) => `${fence}json\n${json}\n${fence}`;
const reviewMessage = (json: string) => `The review looked at the branch.\n\n${block(json)}`;
const zero = { important: 0, pre_existing: 0, nit: 0 };

describe("parseFindings", () => {
  it("reads an empty findings list as no findings", () => {
    expect(parseFindings(`…\n${block("[]")}`)).toEqual({ ok: true, counts: zero });
  });

  it("counts nits", () => {
    const json = JSON.stringify([{ severity: "nit" }, { severity: "nit" }]);
    expect(parseFindings(reviewMessage(json))).toEqual({ ok: true, counts: { ...zero, nit: 2 } });
  });

  it("counts important and pre_existing findings", () => {
    const json = JSON.stringify([{ severity: "important" }, { severity: "pre_existing" }]);
    expect(parseFindings(reviewMessage(json))).toEqual({
      ok: true,
      counts: { important: 1, pre_existing: 1, nit: 0 },
    });
  });

  it("uses only the last json block when the message quotes json earlier", () => {
    const message = `An example:\n${block('[{"severity":"important"}]')}\nThe verdict:\n${block("[]")}`;
    expect(parseFindings(message)).toEqual({ ok: true, counts: zero });
  });

  it("rejects a verdict whose last json block is cut off, even after a complete earlier block", () => {
    const message = `Format:\n${block("[]")}\nFindings:\n${fence}json\n[{"severity":"important"}]\n`;
    expect(parseFindings(message)).toEqual({ ok: false, reason: "bad-verdict" });
  });

  it("reads a verdict whose finding text contains three backticks", () => {
    const json = JSON.stringify([{ severity: "nit", summary: "match a fence such as /\\n```/ at a line start" }]);
    expect(parseFindings(reviewMessage(json))).toEqual({ ok: true, counts: { ...zero, nit: 1 } });
  });

  it("reads the verdict when plain text follows it", () => {
    expect(parseFindings(`${block('[{"severity":"nit"}]')}\nThat is all.`)).toEqual({
      ok: true,
      counts: { ...zero, nit: 1 },
    });
  });

  it("reports a missing verdict when there is no json block", () => {
    expect(parseFindings("No findings.")).toEqual({ ok: false, reason: "no-verdict" });
  });

  it("reports a missing verdict when there is no message", () => {
    expect(parseFindings(undefined)).toEqual({ ok: false, reason: "no-verdict" });
  });

  it.each([
    ["malformed JSON", "[{"],
    ["an object instead of an array", '{"severity":"nit"}'],
    ["an element that is not an object", '["nit"]'],
    ["an element without a severity", '[{"summary":"x"}]'],
    ["an unknown severity", '[{"severity":"critical"}]'],
  ])("rejects %s as a bad verdict", (_name, json) => {
    expect(parseFindings(reviewMessage(json))).toEqual({ ok: false, reason: "bad-verdict" });
  });
});

describe("isPlainReview", () => {
  it.each(["/code-review", "/code-review medium", "/code-review max"])("accepts %j", (description) => {
    expect(isPlainReview(description)).toBe(true);
  });

  it.each([
    "/code-review 42",
    "/code-review my-branch",
    "/code-review medium src/a.ts",
    "/code-review medium --max-findings all",
    "/code-review  medium",
    "/simplify",
    undefined,
  ])("treats %j as not a plain review of the branch", (description) => {
    expect(isPlainReview(description)).toBe(false);
  });
});

describe("isAcceptedEffort", () => {
  it.each(["medium", "high", "xhigh", "max"])("accepts %j", (effort) => {
    expect(isAcceptedEffort(effort)).toBe(true);
  });

  it.each(["low", "Medium", "", undefined])("refuses %j", (effort) => {
    expect(isAcceptedEffort(effort)).toBe(false);
  });
});

describe("judgeReview", () => {
  const snap = { head: "abc", branch: "feature" as string | null, clean: true };
  const baseline = () => ({
    start: { ...snap } as typeof snap | null,
    now: { ...snap },
    effort: "medium",
    description: "/code-review medium",
    message: reviewMessage("[]"),
    defaultBranch: "main",
  });

  it("passes a clean review of the branch at medium effort with no findings", () => {
    expect(judgeReview(baseline())).toEqual({ pass: true, reason: "pass", counts: zero });
  });

  it("refuses a review with no start note", () => {
    expect(judgeReview({ ...baseline(), start: null })).toMatchObject({ pass: false, reason: "no-start-note" });
  });

  it("refuses a review that started on a dirty tree", () => {
    const input = baseline();
    input.start = { ...snap, clean: false };
    expect(judgeReview(input)).toMatchObject({ pass: false, reason: "dirty-at-start" });
  });

  it("refuses a review whose tree is dirty when it stops", () => {
    const input = baseline();
    input.now = { ...snap, clean: false };
    expect(judgeReview(input)).toMatchObject({ pass: false, reason: "dirty-now" });
  });

  it("refuses a review when HEAD moved while it ran", () => {
    const input = baseline();
    input.now = { ...snap, head: "def" };
    expect(judgeReview(input)).toMatchObject({ pass: false, reason: "head-moved" });
  });

  it("refuses a review of the default branch", () => {
    const input = baseline();
    input.start = { ...snap, branch: "main" };
    input.now = { ...snap, branch: "main" };
    expect(judgeReview(input)).toMatchObject({ pass: false, reason: "default-branch" });
  });

  it("refuses a review on a detached HEAD", () => {
    const input = baseline();
    input.start = { ...snap, branch: null };
    input.now = { ...snap, branch: null };
    expect(judgeReview(input)).toMatchObject({ pass: false, reason: "detached-head" });
  });

  it("refuses a review below medium effort", () => {
    expect(judgeReview({ ...baseline(), effort: "low" })).toMatchObject({ pass: false, reason: "low-effort" });
  });

  it.each([undefined, "", "unknown"])("refuses a review whose effort cannot be read (%j) with its own reason", (effort) => {
    expect(judgeReview({ ...baseline(), effort })).toMatchObject({ pass: false, reason: "unknown-effort" });
  });

  it("refuses a review of a named target", () => {
    expect(judgeReview({ ...baseline(), description: "/code-review 42" })).toMatchObject({
      pass: false,
      reason: "targeted-review",
    });
  });

  it("refuses a review with no verdict", () => {
    expect(judgeReview({ ...baseline(), message: "Done." })).toMatchObject({ pass: false, reason: "no-verdict" });
  });

  it("refuses a review with a malformed verdict", () => {
    expect(judgeReview({ ...baseline(), message: reviewMessage("[{") })).toMatchObject({
      pass: false,
      reason: "bad-verdict",
    });
  });

  it("refuses a review with an important finding and reports the counts", () => {
    const result = judgeReview({ ...baseline(), message: reviewMessage('[{"severity":"important"}]') });
    expect(result).toEqual({ pass: false, reason: "blocking-findings", counts: { ...zero, important: 1 } });
  });

  it("refuses a review with a pre_existing finding", () => {
    const result = judgeReview({ ...baseline(), message: reviewMessage('[{"severity":"pre_existing"}]') });
    expect(result).toMatchObject({ pass: false, reason: "blocking-findings" });
  });

  it("passes a review with nits only and reports them", () => {
    const result = judgeReview({ ...baseline(), message: reviewMessage('[{"severity":"nit"},{"severity":"nit"}]') });
    expect(result).toEqual({ pass: true, reason: "pass", counts: { ...zero, nit: 2 } });
  });

  it("reports the first failing check when several fail", () => {
    const input = { ...baseline(), effort: "low" };
    input.start = { ...snap, clean: false };
    expect(judgeReview(input)).toMatchObject({ reason: "dirty-at-start" });
  });
});

describe("REASON_TEXT", () => {
  it("explains that extra arguments, not only targets, stop a review from counting", () => {
    expect(REASON_TEXT["targeted-review"]).toContain("extra arguments");
  });

  it("has a sentence for every reason", () => {
    const reasons = [
      "pass", "no-start-note", "dirty-at-start", "dirty-now", "head-moved", "default-branch", "detached-head",
      "low-effort", "unknown-effort", "targeted-review", "no-verdict", "bad-verdict", "blocking-findings",
    ];
    for (const reason of reasons) expect(REASON_TEXT[reason as keyof typeof REASON_TEXT]).toMatch(/\w/);
  });
});
