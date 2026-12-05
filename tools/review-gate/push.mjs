// Local review gate: decides whether a push may go ahead. Pure functions (lookups are passed in), so the rules are
// unit-tested in push.test.ts; check-push.mjs wires them to git and the gate's records.

const ZERO = /^0+$/;

// Git gives the pre-push hook one line per ref: <local ref> <local sha> <remote ref> <remote sha>.
export function parsePushLines(stdin) {
  return stdin
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const fields = line.trim().split(" ");
      if (fields.length !== 4) throw new Error("unexpected pre-push input");
      const [localRef, localSha, remoteRef, remoteSha] = fields;
      return { localRef, localSha, remoteRef, remoteSha };
    });
}

// Only the tip of each pushed ref needs a pass record: the review covers the whole branch below it.
export function checkPush(refs, { resolveCommit, readRecord }) {
  const missing = [];
  for (const { localRef, localSha } of refs) {
    if (ZERO.test(localSha)) continue; // a deletion pushes no code
    const commit = resolveCommit(localSha); // an annotated tag resolves to the commit it points to
    const record = readRecord(commit);
    const valid =
      record !== null &&
      typeof record === "object" &&
      (record.kind === "review" || record.kind === "waiver") &&
      record.commit === commit;
    if (!valid) missing.push({ commit, localRef });
  }
  return { allowed: missing.length === 0, missing };
}

export function lastNoPassReason(logText, commit) {
  let reason = null;
  for (const line of logText.split("\n")) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event?.event === "review" && event.outcome === "no-pass" && event.commit === commit) reason = event.reason;
  }
  return reason;
}
