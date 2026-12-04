// Types for gate.mjs, which stays plain JavaScript so the workflow runs it with `node` and no install step.

export function judge(raw: string | undefined): { pass: boolean; lines: string[] };
export function command(text: string): string;
