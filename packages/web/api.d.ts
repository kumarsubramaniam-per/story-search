// Types for api.js, which stays plain JavaScript so the browser can load it without a build step.
// They let TypeScript code (the eval, the tests) import it with type checking.

export function requestFor(action: string, method: string, query: string, k: number): { url: string; init?: RequestInit };
export function errorText(status: number, body: unknown): string;
export function callApi(
  fetchFn: (url: string, init?: RequestInit) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>,
  action: string,
  method: string,
  query: string,
  k: number,
): Promise<unknown>;
