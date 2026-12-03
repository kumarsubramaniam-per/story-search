import "./env.js";
import fs from "node:fs";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { fileURLToPath } from "node:url";

// Activity log (spec §8): one JSON object per line, appended to logs/activity.log (git-ignored).
// It records what the app does (which route, mode, how long each stage took, how many tokens) and never what
// it was asked: no query text, story text, snippets or answers, only lengths, counts, ids and numbers.

export const MAX_LOG_BYTES = 5 * 1024 * 1024;

/** LOG_FILE from .env (an absolute path), or logs/activity.log at the repo root. */
export function logFilePath(): string {
  return process.env.LOG_FILE?.trim() || fileURLToPath(new URL("../../../logs/activity.log", import.meta.url));
}

/**
 * Returns a function that appends one event to `file`. When the file reaches `maxBytes` it is renamed to
 * `<file>.1` (replacing an older one), so the log never grows past about twice that size. A failure to write
 * is reported once and never breaks a request.
 */
export function createLogger(file: string, maxBytes = MAX_LOG_BYTES) {
  let warned = false;
  return (event: string, fields: Record<string, unknown>): void => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (fs.existsSync(file) && fs.statSync(file).size >= maxBytes) fs.renameSync(file, `${file}.1`);
      fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), event, ...fields }) + "\n");
    } catch (err) {
      if (!warned) {
        warned = true;
        console.warn(`Activity log: cannot write ${file}: ${(err as Error).message}`);
      }
    }
  };
}

let write: ReturnType<typeof createLogger> | undefined;
export function logEvent(event: string, fields: Record<string, unknown> = {}): void {
  write ??= createLogger(logFilePath());
  write(event, fields);
}

// What one request collects while it runs. AsyncLocalStorage carries it through every await, so the search,
// embedding and chat code can record their timings without the request being passed down as an argument.
export type RequestStore = {
  id: string;
  start: number;
  stages: Record<string, number>; // milliseconds per stage: embed, vector, keyword, fuse, chat
  fields: Record<string, unknown>; // counts and numbers worth logging, set by the route handler
  secrets: string[]; // text that must never appear in the log, such as the query; scrubbed from error messages
  error?: Error;
};

const requestContext = new AsyncLocalStorage<RequestStore>();

export function newRequestStore(id: string): RequestStore {
  return { id, start: performance.now(), stages: {}, fields: {}, secrets: [] };
}

export function runInRequest<T>(store: RequestStore, fn: () => T): T {
  return requestContext.run(store, fn);
}

const round = (ms: number) => Math.round(ms * 10) / 10;

/** Runs `fn` and adds its duration to the current request's `stage`. Outside a request (ingest, eval) it just runs `fn`. */
export function timed<T>(stage: string, fn: () => T): T {
  const store = requestContext.getStore();
  if (!store) return fn();
  const start = performance.now();
  const done = () => {
    store.stages[stage] = round((store.stages[stage] ?? 0) + performance.now() - start);
  };
  try {
    const result = fn();
    if (result instanceof Promise) return result.finally(done) as T;
    done();
    return result;
  } catch (err) {
    done();
    throw err;
  }
}

/** Adds `n` to a numeric field of the current request (for example embedding tokens). No-op outside a request. */
export function addToRequest(field: string, n: number): void {
  const store = requestContext.getStore();
  if (store) store.fields[field] = ((store.fields[field] as number | undefined) ?? 0) + n;
}

/** Turns anything thrown (a string, a plain object, undefined...) into an Error, so logging code can rely on one shape. */
export function toError(thrown: unknown): Error {
  if (thrown instanceof Error) return thrown;
  if (typeof thrown === "string") return new Error(thrown);
  // Error-like but not instanceof Error (an Error from another realm, such as a vm context): keep its name, message
  // and stack, which JSON.stringify would drop because they are not enumerable.
  const like = thrown as { name?: unknown; message?: unknown; stack?: unknown; code?: unknown } | null;
  if (typeof like === "object" && like !== null && typeof like.message === "string") {
    const err = new Error(like.message);
    if (typeof like.name === "string") err.name = like.name;
    if (typeof like.stack === "string") err.stack = like.stack;
    if (typeof like.code === "string") Object.assign(err, { code: like.code });
    return err;
  }
  let text: string;
  try {
    text = JSON.stringify(thrown) ?? safeString(thrown);
  } catch {
    text = safeString(thrown); // circular objects, BigInt values
  }
  return new Error(`Non-error thrown: ${text}`);
}

/** String(x), or a placeholder if even that throws (an object with no prototype has no toString). */
function safeString(x: unknown): string {
  try {
    return String(x);
  } catch {
    return "[unprintable value]";
  }
}

// How deep errorMessage follows AggregateErrors inside AggregateErrors: an error that contains itself (or a cycle)
// must not recurse forever, since this runs inside the error handler.
const MAX_NESTING = 3;

/**
 * An error's message, with an AggregateError's inner errors listed (one failed connection per address of a host;
 * its own message is often empty). Nesting deeper than MAX_NESTING is shown as "(…)".
 */
export function errorMessage(e: Error, depth = 0): string {
  if (!(e instanceof AggregateError)) return e.message;
  const errors: unknown[] = Array.isArray(e.errors) ? e.errors : [];
  const inner = depth >= MAX_NESTING ? "(…)" : `(${errors.slice(0, 3).map((x) => errorLine(toError(x), depth + 1)).join("; ")})`;
  return e.message ? `${e.message} ${inner}` : inner;
}

/** One line for an error: "Name [CODE]: message", where CODE is a Node error code such as ECONNREFUSED. */
export function errorLine(e: Error, depth = 0): string {
  const code = (e as { code?: unknown }).code;
  return `${e.name}${typeof code === "string" ? ` [${code}]` : ""}: ${errorMessage(e, depth)}`;
}

/** Runs an encoder that might throw (encodeURIComponent throws on a lone surrogate); null if it does. */
function tryForm(encode: () => string): string | null {
  try {
    return encode();
  } catch {
    return null;
  }
}

/**
 * Replaces every occurrence of every secret (such as the request's query text) in a message with "[text]".
 * Non-strings become strings. Each secret, and its trimmed version, is also looked for in the forms errors quote
 * it in: JSON-escaped (quotes, backslashes and newlines), percent-encoded (encodeURIComponent) and form-encoded
 * (URLSearchParams, with "+" for spaces). Other forms, such as a backend's lowercased or analyzed text, are not
 * recognized. This guards the "no query text in logs" rule, so it must never throw and has no exceptions: a short
 * query is replaced everywhere too, even if that makes a stack trace harder to read.
 */
export function scrub(message: unknown, secrets: string[]): string {
  const text = typeof message === "string" ? message : safeString(message ?? "");
  const forms = secrets
    .flatMap((s) => [s, s.trim()])
    .filter(Boolean)
    .flatMap((s) => [
      s,
      JSON.stringify(s).slice(1, -1),
      tryForm(() => encodeURIComponent(s)),
      tryForm(() => new URLSearchParams([["q", s]]).toString().slice(2)),
    ]);
  const unique = [...new Set(forms.filter((f): f is string => Boolean(f)))];
  if (unique.length === 0) return text;
  // One pass with one pattern: the forms as alternatives, longest first, so at each position the longest form wins
  // and an inserted "[text]" is never scanned again (replacing form by form could match letters inside an earlier
  // placeholder). Each form is escaped, so its characters match literally.
  const pattern = unique
    .sort((a, b) => b.length - a.length)
    .map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  return text.replace(new RegExp(pattern, "g"), "[text]");
}

/** Writes the one line that describes a finished request. */
export function logRequest(store: RequestStore, route: string, status: number): void {
  const record: Record<string, unknown> = {
    id: store.id,
    route,
    status,
    ms: round(performance.now() - store.start),
    stages: store.stages,
    ...store.fields,
  };
  if (store.error) {
    record.error = { name: store.error.name, message: scrub(errorMessage(store.error), store.secrets).slice(0, 200) };
  }
  logEvent("request", record);
}
