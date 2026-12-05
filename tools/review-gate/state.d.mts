// Types for state.mjs, which stays plain JavaScript so the hooks run it with `node` and no build step.
import type { Snapshot } from "./verdict.mjs";

export function git(cwd: string, args: string[]): string;
export function snapshot(cwd: string): Snapshot;
export function defaultBranch(cwd: string): string;
export function stateDir(cwd: string): string;
export function readJson(file: string): unknown | null;
export function writeJson(file: string, value: unknown): void;
export function appendLog(dir: string, event: Record<string, unknown>): void;
export function pruneStartNotes(dir: string, maxAgeMs: number, nowMs: number): void;
