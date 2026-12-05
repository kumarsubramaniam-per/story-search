// Types for push.mjs, which stays plain JavaScript so the git hook runs it with `node` and no build step.

export type PushRef = { localRef: string; localSha: string; remoteRef: string; remoteSha: string };

export function parsePushLines(stdin: string): PushRef[];
export function isValidRecord(record: unknown, commit: string): boolean;
export function checkPush(
  refs: PushRef[],
  deps: { resolveCommit(sha: string): string; readRecord(commit: string): unknown | null; defaultBranch: string },
): { allowed: boolean; missing: { commit: string; localRef: string; reason: "no-record" | "default-branch" }[] };
export function lastNoPassReason(logText: string, commit: string): string | null;
