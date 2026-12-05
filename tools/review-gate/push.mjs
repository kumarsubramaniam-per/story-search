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

// A pass record counts only for the commit it names, and only as a passing review or the owner's waiver.
export function isValidRecord(record, commit) {
  return (
    record !== null &&
    typeof record === "object" &&
    (record.kind === "review" || record.kind === "waiver") &&
    record.commit === commit
  );
}

// Only the tip of each pushed ref needs a pass record: the review covers the whole branch below it. A push straight to
// the default branch skips the pull request and its CI review, so it needs the owner's waiver, not just a review.
export function checkPush(refs, { resolveCommit, readRecord, defaultBranch }) {
  const missing = [];
  for (const { localRef, localSha, remoteRef } of refs) {
    if (ZERO.test(localSha)) continue; // a deletion pushes no code
    const commit = resolveCommit(localSha); // an annotated tag resolves to the commit it points to
    const record = readRecord(commit);
    if (!isValidRecord(record, commit)) missing.push({ commit, localRef, reason: "no-record" });
    else if (remoteRef === `refs/heads/${defaultBranch}` && record.kind !== "waiver") {
      missing.push({ commit, localRef, reason: "default-branch" });
    }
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
