// The CI review gate (.github/workflows/claude-code-review.yml): passes or fails a pull request on the review's
// structured verdict (review.md, step 9; shape in verdict-schema.json), never on its comments, which are only for
// people to read. Plain JavaScript so the workflow runs it with `node` without installing anything; types in
// gate.d.mts, tests in gate.test.ts.
//
// Usage: REVIEW_VERDICT='<the action's structured_output>' node .github/claude-review/gate.mjs

import { pathToFileURL } from "node:url";

/**
 * Judges the review's verdict. Passes only when it is a well-formed verdict with no issues. An empty or malformed
 * verdict fails: the action leaves it empty when it skipped the review (for example on a fork, or when this
 * workflow differs from the one on main), and passing then would pass a pull request nobody reviewed.
 * @param {string | undefined} raw the action's structured_output (a JSON string)
 * @returns {{ pass: boolean, lines: string[] }} the result and what to print: plain lines, or ::error:: commands
 */
export function judge(raw) {
  if (!raw || !raw.trim()) {
    return fail(
      "The review returned no verdict, so there is nothing to trust. The action leaves it empty when it did not run " +
        "the review: on a pull request from a fork, or one that changes this workflow (the action only runs the " +
        "workflow as it is on main). See the review step's log; review locally (/code-review), then bypass.",
    );
  }
  let verdict;
  try {
    verdict = JSON.parse(raw);
  } catch {
    return fail("The review's verdict is not valid JSON. See the review step's log.");
  }
  if (!verdict || typeof verdict !== "object" || !Array.isArray(verdict.issues)) {
    return fail('The review\'s verdict has no "issues" list. See the review step\'s log.');
  }
  if (verdict.issues.length === 0) return { pass: true, lines: ["The review found no issues."] };
  return {
    pass: false,
    lines: [
      command(`The review found ${verdict.issues.length} high-confidence issue(s); see its comments on the pull request.`),
      ...verdict.issues.map((issue) => command(describe(issue))),
    ],
  };
}

/** One issue as text: "file:line: description (reason)", tolerating missing or odd fields. */
function describe(issue) {
  const field = (value) => (typeof value === "string" || typeof value === "number" ? String(value) : "");
  const where = [field(issue?.file) || "(no file)", field(issue?.line)].filter(Boolean).join(":");
  const reason = field(issue?.reason);
  return `${where}: ${field(issue?.description) || "(no description)"}${reason ? ` (${reason})` : ""}`;
}

/** A failed result with one error. */
function fail(message) {
  return { pass: false, lines: [command(message)] };
}

/**
 * A GitHub Actions ::error:: command. The text comes from the review, which reads untrusted pull request text, so
 * it is escaped the way GitHub expects (%, CR, LF): a line break in it can then never start a new line, so it cannot
 * smuggle in a workflow command of its own (such as ::add-mask:: or ::stop-commands::).
 */
export function command(text) {
  return `::error::${text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}`;
}

// Run as a script: print the result and exit 1 on failure.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { pass, lines } = judge(process.env.REVIEW_VERDICT);
  for (const line of lines) console.log(line);
  process.exit(pass ? 0 : 1);
}
