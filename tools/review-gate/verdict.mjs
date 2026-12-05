// Local review gate: decides whether a finished /code-review counts as a pass for the commit it reviewed.
// Pure functions only (no git, no files), so every rule is unit-tested in verdict.test.ts.
// Design: docs/superpowers/specs/2026-12-05-review-gate-design.md.

const KNOWN_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const ACCEPTED_EFFORTS = ["medium", "high", "xhigh", "max"];
const SEVERITIES = ["important", "pre_existing", "nit"];

// The review command as launched, from the agent's .meta.json `description`. Only the bare command, optionally with
// one effort word, reviews the current branch; anything else (a PR number, a branch or a path) names another target.
const PLAIN_REVIEW = new RegExp(`^/code-review(?: (?:${KNOWN_EFFORTS.join("|")}))?$`);

export const REASON_TEXT = {
  pass: "the review passed",
  "no-start-note": "the gate did not see the review start",
  "dirty-at-start": "the working tree was not clean when the review started",
  "dirty-now": "the working tree was not clean when the review finished",
  "head-moved": "the checked-out commit changed while the review ran",
  "default-branch": "the review ran on the default branch",
  "detached-head": "the review ran on a detached HEAD",
  "low-effort": "the review ran below medium effort",
  "unknown-effort": "the review's effort level could not be read",
  "targeted-review": "the review was launched with a target or extra arguments (only /code-review [effort] counts)",
  "no-verdict": "the review ended without a findings list",
  "bad-verdict": "the review's findings list could not be read",
  "blocking-findings": "the review found issues above nit level",
};

export function parseFindings(message) {
  if (typeof message !== "string") return { ok: false, reason: "no-verdict" };
  // The review's verdict is the last ```json block of its final message; earlier blocks may be quoted examples. Find
  // the last opening fence first: if that block was cut off (no closing fence), an earlier block must not decide.
  const openings = [...message.matchAll(/```json[ \t]*\r?\n/g)];
  if (openings.length === 0) return { ok: false, reason: "no-verdict" };
  const last = openings[openings.length - 1];
  const bodyStart = last.index + last[0].length;
  // The closing fence starts a line, so three backticks quoted inside a finding's text do not end the block.
  const close = /(^|\n)```[ \t]*(\r?\n|$)/.exec(message.slice(bodyStart));
  if (!close) return { ok: false, reason: "bad-verdict" };
  const bodyEnd = bodyStart + close.index;
  let findings;
  try {
    findings = JSON.parse(message.slice(bodyStart, bodyEnd));
  } catch {
    return { ok: false, reason: "bad-verdict" };
  }
  if (!Array.isArray(findings)) return { ok: false, reason: "bad-verdict" };
  const counts = { important: 0, pre_existing: 0, nit: 0 };
  for (const finding of findings) {
    const severity = finding !== null && typeof finding === "object" ? finding.severity : undefined;
    if (!SEVERITIES.includes(severity)) return { ok: false, reason: "bad-verdict" };
    counts[severity] += 1;
  }
  return { ok: true, counts };
}

export function isPlainReview(description) {
  return typeof description === "string" && PLAIN_REVIEW.test(description);
}

export function isAcceptedEffort(effort) {
  return ACCEPTED_EFFORTS.includes(effort);
}

export function judgeReview({ start, now, effort, description, message, defaultBranch }) {
  const fail = (reason, counts = null) => ({ pass: false, reason, counts });
  // First failing check wins, so the reason names the earliest problem.
  if (!start) return fail("no-start-note");
  if (!start.clean) return fail("dirty-at-start");
  if (!now.clean) return fail("dirty-now");
  if (now.head !== start.head) return fail("head-moved");
  if (start.branch === null) return fail("detached-head");
  if (start.branch === defaultBranch) return fail("default-branch");
  if (!KNOWN_EFFORTS.includes(effort)) return fail("unknown-effort");
  if (!isAcceptedEffort(effort)) return fail("low-effort");
  if (!isPlainReview(description)) return fail("targeted-review");
  const verdict = parseFindings(message);
  if (!verdict.ok) return fail(verdict.reason);
  if (verdict.counts.important > 0 || verdict.counts.pre_existing > 0) {
    return fail("blocking-findings", verdict.counts);
  }
  return { pass: true, reason: "pass", counts: verdict.counts };
}
