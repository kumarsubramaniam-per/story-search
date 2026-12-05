// Types for verdict.mjs, which stays plain JavaScript so Claude Code hooks and git hooks run it with `node` and no
// build step.

export type Counts = { important: number; pre_existing: number; nit: number };
export type Snapshot = { head: string; branch: string | null; clean: boolean };
export type Reason =
  | "pass"
  | "no-start-note"
  | "dirty-at-start"
  | "dirty-now"
  | "head-moved"
  | "default-branch"
  | "detached-head"
  | "low-effort"
  | "unknown-effort"
  | "targeted-review"
  | "no-verdict"
  | "bad-verdict"
  | "blocking-findings";

export const REASON_TEXT: Record<Reason, string>;
export function parseFindings(
  message: string | undefined,
): { ok: true; counts: Counts } | { ok: false; reason: "no-verdict" | "bad-verdict" };
export function isPlainReview(description: string | undefined): boolean;
export function isAcceptedEffort(effort: string | undefined): boolean;
export function judgeReview(input: {
  start: Snapshot | null;
  now: Snapshot;
  effort?: string;
  description?: string;
  message?: string;
  defaultBranch: string;
}): { pass: boolean; reason: Reason; counts: Counts | null };
