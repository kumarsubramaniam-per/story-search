// The CI review gate as a script (.github/workflows/claude-code-review.yml runs it): prints the result of judge()
// and exits 1 unless the verdict passed. It always judges; there is deliberately no "am I the main module?" check,
// which can be fooled (for example by a symlinked path) into skipping the decision and exiting 0, a silent pass.
// An unexpected error also exits non-zero, so every way out of this script except a passing verdict fails.
//
// Usage: REVIEW_VERDICT='<the action's structured_output>' node .github/claude-review/gate-cli.mjs

import { judge } from "./gate.mjs";

const { pass, lines } = judge(process.env.REVIEW_VERDICT);
for (const line of lines) console.log(line);
process.exit(pass ? 0 : 1);
