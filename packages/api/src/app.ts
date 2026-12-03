import "./env.js";
import fs from "node:fs";
import { STATUS_CODES } from "node:http";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { getMinScore } from "./searchMilvus.js";
import { search, availableModes, defaultMode, RequestError, SEARCH_MODES, type ErrorCode, type SearchMode } from "./search.js";
import { closeEs } from "./searchEs.js";
import { askQuestion } from "./rag.js";
import { milvus } from "./milvus.js";
import {
  errorLine,
  errorMessage,
  logEvent,
  logRequest,
  newRequestStore,
  runInRequest,
  scrub,
  toError,
  type RequestStore,
} from "./activity.js";

const DEFAULT_K = 3;
const modeSchema = { type: "string", enum: SEARCH_MODES };

/**
 * Version of the API contract in spec §6, reported by /health so clients outside this repo can check it.
 * Adding a field keeps the version; removing, renaming or changing the meaning of one bumps it.
 */
export const API_VERSION = 1;

// /search returns each story's full text by default (what an agent needs to answer from it);
// view=snippet returns the first few hundred characters instead (what the web page shows).
const SEARCH_VIEWS = ["full", "snippet"] as const;
type SearchView = (typeof SEARCH_VIEWS)[number];

// Response schema for /search. Besides documenting the contract, Fastify serializes the reply with it and drops
// any field not listed here, so internal fields can't leak into the response by accident.
const searchResponseSchema = {
  200: {
    type: "object",
    properties: {
      query: { type: "string" },
      k: { type: "integer" },
      mode: { type: "string" },
      view: { type: "string" },
      minScore: { type: ["number", "null"] },
      results: {
        type: "array",
        items: {
          type: "object",
          properties: {
            chunk_id: { type: "string" },
            story_id: { type: "string" },
            title: { type: "string" },
            text: { type: "string" }, // view=full only
            snippet: { type: "string" }, // view=snippet only
            score: { type: "number" },
            ranks: { type: "object", properties: { vector: { type: "integer" }, keyword: { type: "integer" } } }, // hybrid only
          },
        },
      },
    },
  },
};

type HttpError = Error & { statusCode?: number; code?: string; validation?: unknown };

/**
 * Whether a request's Host header names this machine. Binding to 127.0.0.1 keeps other machines out, but not web
 * pages open in the user's own browser: with DNS rebinding, a page on another site points its hostname at
 * 127.0.0.1 and reads this API's replies (whole stories) as if they were its own. Its requests then carry that
 * site's hostname in Host, so only loopback names are accepted. The port is not checked: the hostname is what the
 * attack changes.
 */
// An exact match, not URL parsing: a URL parser would read "evil.example@localhost" or "localhost/x" as localhost.
const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/i;
export function hostAllowed(host: string | undefined): boolean {
  return typeof host === "string" && LOOPBACK_HOST.test(host);
}

/**
 * Whether a request may come from where it says it comes from. The Host check stops other sites from reading
 * replies, but not from sending requests: a page elsewhere can load <img src="http://127.0.0.1:3000/search?q=x">
 * in a loop, and each load costs an embedding call even though the browser hides the reply. Browsers mark such
 * requests themselves, so refuse:
 * - `Sec-Fetch-Site` other than `same-origin` (this server's own page) or `none` (typed in the address bar); every
 *   modern browser sends it, on image and script loads too. `same-site` is refused as well: any other local app on
 *   another port counts as the same site.
 * - an `Origin` other than this server's own (`http://` + the Host already checked); `null` included.
 * Clients that are not browsers (the eval, an MCP server, curl) send neither header and are not affected.
 */
export function originAllowed(headers: { host?: string; origin?: string; "sec-fetch-site"?: string | string[] }): boolean {
  const site = headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin" && site !== "none") return false;
  if (headers.origin !== undefined && headers.origin.toLowerCase() !== `http://${headers.host ?? ""}`.toLowerCase()) return false;
  return true;
}

/**
 * Status and error code for a thrown error. A RequestError names its own. Fastify's own errors (validation
 * failures, malformed JSON, unsupported content type, body too large) carry a 4xx statusCode that is trusted.
 * Anything else is a server failure (500 internal), even if it carries a statusCode: the Elasticsearch client's
 * errors report Elasticsearch's own status (404 for a missing index), which says nothing about the request.
 * When unsure, it is a 500: a false 500 is only noise in the log, while a real outage reported as a 4xx is hidden.
 */
export function classifyError(err: HttpError): { status: number; code: ErrorCode } {
  if (err instanceof RequestError) return { status: err.statusCode, code: err.code };
  const fromFastify = err.validation !== undefined || (typeof err.code === "string" && err.code.startsWith("FST_"));
  const status = err.statusCode;
  if (fromFastify && status !== undefined && status >= 400 && status < 500) return { status, code: "invalid_request" };
  return { status: 500, code: "internal" };
}

/**
 * The reply to an error Fastify raised before routing, classified like any other error. The message is fixed per
 * case and never Fastify's own, which quotes the URL (and so the query).
 */
export function frameworkErrorReply(err: HttpError): { status: number; body: { error: { code: ErrorCode; message: string } } } {
  const { status, code } = classifyError(err);
  const message = err.code === "FST_ERR_BAD_URL" ? "Malformed URL" : status >= 500 ? "Internal error" : "Invalid request";
  return { status, body: { error: { code, message } } };
}

// Errors Node's HTTP parser raises before Fastify sees a request: headers over the size limit, a client too slow
// to send its request, or bytes that are not HTTP. Each gets a 4xx in the error contract.
const CLIENT_ERRORS: Record<string, { status: number; message: string }> = {
  HPE_HEADER_OVERFLOW: { status: 431, message: "Request headers too large" },
  ERR_HTTP_REQUEST_TIMEOUT: { status: 408, message: "Request timeout" },
};
// `_httpMessage` is Node's response currently in progress on this connection, if any (an earlier request on a
// keep-alive connection that is still being answered).
type ClientSocket = { writable: boolean; _httpMessage?: unknown; end(data: string, done: () => void): void; destroy(): void };

/**
 * Fastify's clientErrorHandler: answers socket-level errors with the error contract and an activity line, written
 * straight to the socket because there is no request or reply object yet. Only the error code is logged, never
 * the error's message or raw packet, which hold the request line (and so the query).
 * No reply is written if the client already reset the connection, or if an earlier request on the same connection
 * is still being answered: the client would read this error as the reply to that request. The connection is just
 * closed then. After a reply it is closed fully, so a client that never closes its side can't keep it open.
 */
export function handleClientError(err: Error & { code?: string }, socket: ClientSocket): void {
  if (err.code === "ECONNRESET" || !socket.writable || socket._httpMessage) {
    socket.destroy();
    return;
  }
  const { status, message } = CLIENT_ERRORS[err.code ?? ""] ?? { status: 400, message: "Malformed request" };
  const store = newRequestStore("(none)");
  store.error = Object.assign(new Error(err.code ?? "unknown"), { name: "ClientError" });
  logRequest(store, "(client error)", status);
  const body = JSON.stringify({ error: { code: "invalid_request", message } });
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nContent-Type: application/json; charset=utf-8\r\n` +
      `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
    () => socket.destroy(), // once the reply is written
  );
}

/**
 * An error as logged on the terminal: name, message, stack and up to three levels of `cause` (where connection
 * errors keep the host and errno), each scrubbed of the request's query or question text.
 */
export function describeError(err: Error, secrets: string[]) {
  const causes: string[] = [];
  for (let c: unknown = err.cause; c != null && causes.length < 3; c = c instanceof Error ? c.cause : undefined) {
    causes.push(scrub(errorLine(toError(c)), secrets));
  }
  // errorMessage lists an AggregateError's inner errors, whether it is the error itself or one of its causes.
  return { name: err.name, message: scrub(errorMessage(err), secrets), stack: scrub(err.stack ?? "", secrets), causes };
}

/**
 * Builds the Fastify app (routes, hooks, activity logging) without listening, so tests can call it with
 * `app.inject()`. server.ts is what binds it to a port.
 */
export function buildApp({ logger = true }: { logger?: boolean | { stream: NodeJS.WritableStream } } = {}) {
  // Fail at startup, not on the first request, if SEARCH_MODE is invalid or names a mode this setup can't serve.
  const fallbackMode = defaultMode();
  if (!availableModes()[fallbackMode]) {
    throw new Error(`SEARCH_MODE=${fallbackMode} is not available: keyword and hybrid need ELASTICSEARCH_URL.`);
  }

  // Request logging is off: the URL would put the user's query text in the logs. Embedding usage is logged in embed.ts.
  const app = Fastify({
    logger,
    disableRequestLogging: true,
    clientErrorHandler: handleClientError, // socket-level errors (oversized headers, timeouts, non-HTTP bytes)
    // Errors Fastify raises before routing (a malformed percent-escape in the path, a parameter over maxParamLength,
    // a failing route constraint) skip the error handler, the not-found handler and every hook. This keeps them in
    // the error contract and the activity log, classified like any other error. Their messages quote the URL, which
    // holds the query, so neither the reply nor the logs use them: only Fastify's error code is recorded.
    frameworkErrors: (err, req, reply) => {
      const { status, body } = frameworkErrorReply(err);
      const store = newRequestStore(req.id);
      store.error = Object.assign(new Error(err.code), { name: "FrameworkError" });
      logRequest(store, "(before routing)", status);
      if (status >= 500) reply.log.error({ error: { name: "FrameworkError", code: err.code } }, "request failed");
      // (Fastify types this reply with route generics that reject a plain status; it is an ordinary reply.)
      return (reply as FastifyReply).code(status).send(body);
    },
  });

  // Activity log (spec §8): one line per request, written when the response is done. Route patterns are logged,
  // never the URL, so the query text stays out. Handlers add counts to the request's store; see activity.ts.
  const requests = new WeakMap<FastifyRequest, RequestStore>();
  app.addHook("onRequest", async (req) => {
    requests.set(req, newRequestStore(req.id));
    // Refuse requests addressed to any other hostname (DNS rebinding; see hostAllowed), on every route.
    if (!hostAllowed(req.headers.host)) throw new RequestError("Host not allowed: this API answers only on 127.0.0.1, localhost or [::1]", 403, "forbidden_host");
    // Refuse requests a web page on another site made the browser send (see originAllowed), on every route.
    if (!originAllowed(req.headers)) {
      throw new RequestError("Cross-site request refused: call this API from its own page or from a client that is not a browser", 403, "forbidden_origin");
    }
  });
  app.addHook("onError", async (req, _reply, err) => {
    const store = requests.get(req);
    if (store) store.error = toError(err);
  });
  app.addHook("onResponse", async (req, reply) => {
    const store = requests.get(req);
    if (store) logRequest(store, req.routeOptions?.url ?? "(unmatched)", reply.statusCode);
  });

  // Every error, on every route, has the same body: {error: {code, message}} (spec §6). Fastify calls this for
  // thrown errors and for its own errors (validation, malformed JSON...).
  app.setErrorHandler((thrown: unknown, req, reply) => {
    const err: HttpError = toError(thrown); // a backend may reject with a string or a plain object
    const { status, code } = classifyError(err);
    if (status >= 500) {
      // Replacing Fastify's default handler also replaced its error logging, so log server failures here, with
      // the stack. Only the error is logged, never the request (its URL holds the query), and the message and
      // stack are scrubbed of the query or question text, as in the activity log. The key is `error`, not `err`:
      // pino's serializer for `err` would overwrite the error's name.
      reply.log.error({ error: describeError(err, requests.get(req)?.secrets ?? []) }, "request failed");
    }
    return reply.code(status).send({ error: { code, message: err.message } });
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: { code: "not_found", message: "Route not found" } }));

  // The page reads `modes` to disable the search methods that aren't set up; clients outside the repo check apiVersion.
  app.get("/health", async () => ({ ok: true, apiVersion: API_VERSION, modes: availableModes(), defaultMode: fallbackMode }));

  // The web page (packages/web/index.html) is served from the same origin as the API, so no CORS is needed.
  // It is read on each request, so edits show up on refresh without restarting the server.
  const indexPath = fileURLToPath(new URL("../../web/index.html", import.meta.url));
  app.get("/", async (_req, reply) => reply.type("text/html; charset=utf-8").send(fs.readFileSync(indexPath, "utf8")));
  // The page's API helpers (packages/web/api.js), imported by the page as an ES module.
  const apiJsPath = fileURLToPath(new URL("../../web/api.js", import.meta.url));
  app.get("/api.js", async (_req, reply) => reply.type("text/javascript; charset=utf-8").send(fs.readFileSync(apiJsPath, "utf8")));

  // GET /search?q=...&k=3&mode=vector|keyword|hybrid&view=full|snippet  ->  ranked stories with scores
  app.get(
    "/search",
    {
      // Fastify validates (and converts k to a number) before the handler runs; failures become a 400.
      schema: {
        querystring: {
          type: "object",
          required: ["q"],
          properties: {
            q: { type: "string", minLength: 1, maxLength: 500 },
            k: { type: "integer", minimum: 1, maximum: 10, default: DEFAULT_K },
            mode: modeSchema,
            view: { type: "string", enum: SEARCH_VIEWS, default: "full" },
          },
        },
        response: searchResponseSchema,
      },
    },
    async (req) => {
      const { q, k, view, mode = fallbackMode } = req.query as { q: string; k: number; view: SearchView; mode?: SearchMode };
      if (!q.trim()) throw new RequestError("q must not be blank");
      const store = requests.get(req)!;
      Object.assign(store.fields, { mode, k, view, query_chars: q.length });
      store.secrets.push(q);
      // Each hit carries both; keep the one the caller asked for.
      const hits = await runInRequest(store, () => search(q, k, mode));
      const results = hits.map(({ text, snippet, ...hit }) => (view === "snippet" ? { ...hit, snippet } : { ...hit, text }));
      store.fields.results = results.length;
      // MIN_SCORE is a cosine threshold: it applies to vector results, including the vector side of hybrid.
      return { query: q, k, mode, view, minScore: mode === "keyword" ? null : getMinScore(), results };
    },
  );

  // POST /ask {question, k, mode}  ->  answer grounded in the top-k stories, with the stories it cited
  app.post(
    "/ask",
    {
      schema: {
        body: {
          type: "object",
          required: ["question"],
          properties: {
            question: { type: "string", minLength: 1, maxLength: 500 },
            k: { type: "integer", minimum: 1, maximum: 10, default: DEFAULT_K },
            mode: modeSchema,
          },
        },
      },
    },
    async (req) => {
      const { question, k, mode = fallbackMode } = req.body as { question: string; k: number; mode?: SearchMode };
      if (!question.trim()) throw new RequestError("question must not be blank");
      const store = requests.get(req)!;
      Object.assign(store.fields, { mode, k, question_chars: question.length });
      store.secrets.push(question);
      const result = await runInRequest(store, () => askQuestion(question, k, undefined, mode));
      Object.assign(store.fields, {
        results: result.sources.length,
        no_matches: result.noMatches,
        found: result.found,
        truncated: result.truncated,
        cited: result.cited.length,
        invalid_citations: result.invalidCitations.length,
        model: result.model || null,
        prompt_tokens: result.usage.prompt_tokens,
        completion_tokens: result.usage.completion_tokens,
      });
      return { ...result, minScore: mode === "keyword" ? null : getMinScore() };
    },
  );

  app.addHook("onClose", async () => {
    logEvent("server_stop");
    // Close both even if one fails (a Milvus that was down at startup can fail to close its connection pool), and
    // don't fail the shutdown over it: log the failure and let the server stop.
    const closed = await Promise.allSettled([milvus.closeConnection(), closeEs()]);
    for (const [i, result] of closed.entries()) {
      if (result.status === "rejected") {
        app.log.error({ error: describeError(toError(result.reason), []) }, `closing ${i === 0 ? "Milvus" : "Elasticsearch"} failed`);
      }
    }
  });

  return app;
}
