import fs from "node:fs";
import { Writable } from "node:stream";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { SearchHit } from "./searchMilvus.js";

const m = vi.hoisted(() => ({
  search: vi.fn(),
  askQuestion: vi.fn(),
  closeConnection: vi.fn(),
  closeEs: vi.fn(),
}));
vi.mock("./search.js", async () => {
  const real = await vi.importActual<typeof import("./search.js")>("./search.js");
  return { ...real, search: m.search };
});
vi.mock("./embed.js", () => ({ embedTexts: vi.fn() })); // keeps the real OpenAI client out of the import graph
vi.mock("./rag.js", () => ({ askQuestion: m.askQuestion }));
vi.mock("./milvus.js", () => ({ milvus: { closeConnection: m.closeConnection } }));
vi.mock("./searchEs.js", () => ({
  closeEs: m.closeEs,
  getEsUrl: () => process.env.ELASTICSEARCH_URL?.trim() || null,
}));

const { buildApp, classifyError, describeError, frameworkErrorReply, handleClientError, hostAllowed, originAllowed } = await import("./app.js");
const { RequestError } = await import("./search.js");

const hit = (id: string): SearchHit => ({
  chunk_id: `c-${id}`,
  story_id: id,
  title: `T ${id}`,
  snippet: `snippet ${id}`,
  text: `FULL TEXT ${id}`,
  score: 0.5,
});

const askResult = (over: object = {}) => ({
  answer: "Sample answer [a].",
  model: "sample-model",
  found: true,
  truncated: false,
  cited: ["a"],
  invalidCitations: [],
  sources: [{ chunk_id: "c-a", story_id: "a", title: "T a", score: 0.5 }],
  usage: { prompt_tokens: 120, completion_tokens: 30 },
  mode: "vector",
  noMatches: false,
  ...over,
});

const logRecords = () => {
  const file = process.env.LOG_FILE!;
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
};
const lastRequest = () => logRecords().filter((r) => r.event === "request").at(-1);

let app: ReturnType<typeof buildApp>;
beforeEach(async () => {
  for (const fn of Object.values(m)) fn.mockReset();
  m.closeConnection.mockResolvedValue(undefined);
  m.closeEs.mockResolvedValue(undefined);
  fs.rmSync(process.env.LOG_FILE!, { force: true });
  app = buildApp({ logger: false });
  await app.ready();
});
afterEach(() => app.close());

describe("buildApp startup checks", () => {
  it("refuses to start when SEARCH_MODE names a mode that needs Elasticsearch which is not configured", () => {
    process.env.SEARCH_MODE = "hybrid";
    expect(() => buildApp({ logger: false })).toThrow(/ELASTICSEARCH_URL/);
  });

  it("refuses to start on an unknown SEARCH_MODE", () => {
    process.env.SEARCH_MODE = "fuzzy";
    expect(() => buildApp({ logger: false })).toThrow(/SEARCH_MODE/);
  });
});

describe("GET /health", () => {
  it("reports which modes this setup can serve", async () => {
    const res = await app.inject("/health");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, apiVersion: 1, modes: { vector: true, keyword: false, hybrid: false }, defaultMode: "vector" });
  });
});

describe("GET /", () => {
  it("serves the web page as HTML", async () => {
    const res = await app.inject("/");
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
  });

  it("serves the page's API helpers as JavaScript, which the page imports", async () => {
    const res = await app.inject("/api.js");
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/javascript");
    expect(res.body).toContain("export async function callApi");
    expect((await app.inject("/")).body).toContain('await import("/api.js")');
  });
});

describe("GET /search", () => {
  it("returns hits with their full text and no snippet by default, using the default k and mode", async () => {
    m.search.mockResolvedValue([hit("a"), hit("b")]);
    const res = await app.inject("/search?q=sample%20query");
    expect(res.statusCode).toBe(200);
    expect(m.search).toHaveBeenCalledWith("sample query", 3, "vector");
    const body = res.json();
    expect(body).toEqual({
      query: "sample query",
      k: 3,
      mode: "vector",
      view: "full",
      minScore: null,
      results: [
        { chunk_id: "c-a", story_id: "a", title: "T a", text: "FULL TEXT a", score: 0.5 },
        { chunk_id: "c-b", story_id: "b", title: "T b", text: "FULL TEXT b", score: 0.5 },
      ],
    });
  });

  it("returns snippets and no full text with view=snippet", async () => {
    m.search.mockResolvedValue([hit("a")]);
    const body = (await app.inject("/search?q=x&view=snippet")).json();
    expect(body.view).toBe("snippet");
    expect(body.results).toEqual([{ chunk_id: "c-a", story_id: "a", title: "T a", snippet: "snippet a", score: 0.5 }]);
    expect(JSON.stringify(body)).not.toContain("FULL TEXT");
  });

  it("keeps hybrid ranks in both views", async () => {
    m.search.mockResolvedValue([{ ...hit("a"), score: 0.03, ranks: { vector: 2, keyword: 1 } }]);
    for (const view of ["full", "snippet"]) {
      const body = (await app.inject(`/search?q=x&view=${view}`)).json();
      expect(body.results[0].ranks, view).toEqual({ vector: 2, keyword: 1 });
    }
  });

  it("drops fields that are not in the response schema", async () => {
    m.search.mockResolvedValue([{ ...hit("a"), embedding: [0.1, 0.2], content_hash: "abc" }]);
    const body = (await app.inject("/search?q=x")).json();
    expect(Object.keys(body.results[0]).sort()).toEqual(["chunk_id", "score", "story_id", "text", "title"]);
  });

  it("passes k and mode through, and reports a null minScore for keyword mode", async () => {
    process.env.MIN_SCORE = "0.2";
    process.env.ELASTICSEARCH_URL = "http://localhost:9200";
    const es = buildApp({ logger: false });
    m.search.mockResolvedValue([]);
    const kw = (await es.inject("/search?q=x&k=5&mode=keyword")).json();
    expect(m.search).toHaveBeenCalledWith("x", 5, "keyword");
    expect(kw.minScore).toBeNull();
    const vec = (await es.inject("/search?q=x&mode=hybrid")).json();
    expect(vec.minScore).toBe(0.2);
    await es.close();
  });

  it("rejects a missing, blank, over-long or badly-typed request with 400, without searching", async () => {
    for (const url of ["/search", "/search?q=", "/search?q=%20%20", `/search?q=${"a".repeat(501)}`, "/search?q=x&k=0", "/search?q=x&k=11", "/search?q=x&k=abc", "/search?q=x&mode=fuzzy", "/search?q=x&view=short"]) {
      const res = await app.inject(url);
      expect(res.statusCode, url).toBe(400);
      expect(res.json().error.code, url).toBe("invalid_request");
      expect(typeof res.json().error.message, url).toBe("string");
    }
    expect(m.search).not.toHaveBeenCalled();
  });

  it("answers a RequestError with its own status and error code", async () => {
    m.search.mockRejectedValue(new RequestError("needs elasticsearch", 400, "mode_unavailable"));
    const res = await app.inject("/search?q=x");
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: "mode_unavailable", message: "needs elasticsearch" } });
  });

  it("answers keyword mode without Elasticsearch with mode_unavailable", async () => {
    // The real search(), not the mock: it checks ELASTICSEARCH_URL before searching.
    const real = await vi.importActual<typeof import("./search.js")>("./search.js");
    m.search.mockImplementation(real.search);
    const res = await app.inject("/search?q=x&mode=keyword");
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("mode_unavailable");
  });

  it("answers an unexpected failure with 500 and the internal error code", async () => {
    m.search.mockRejectedValue(new Error("milvus down"));
    const res = await app.inject("/search?q=x");
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: "internal", message: "milvus down" } });
  });
});

describe("classifyError", () => {
  it("trusts a RequestError's own status and code", () => {
    expect(classifyError(new RequestError("x", 400, "mode_unavailable"))).toEqual({ status: 400, code: "mode_unavailable" });
  });

  it("trusts a 4xx status on Fastify's own errors", () => {
    expect(classifyError(Object.assign(new Error("x"), { statusCode: 400, validation: [] }))).toEqual({ status: 400, code: "invalid_request" });
    expect(classifyError(Object.assign(new Error("x"), { statusCode: 415, code: "FST_ERR_CTP_INVALID_MEDIA_TYPE" }))).toEqual({ status: 415, code: "invalid_request" });
  });

  it("treats any other error as a 500, whatever statusCode it carries", () => {
    for (const statusCode of [undefined, 200, 302, 404, 429, 503]) {
      expect(classifyError(Object.assign(new Error("x"), { statusCode })), String(statusCode)).toEqual({ status: 500, code: "internal" });
    }
    // A Fastify error code with a non-4xx status is still a server failure.
    expect(classifyError(Object.assign(new Error("x"), { statusCode: 500, code: "FST_ERR_SOMETHING" }))).toEqual({ status: 500, code: "internal" });
  });

  it("treats a connection reset as a server failure, whatever status it carries", () => {
    // A backend dropping the connection must not be hidden as the client's fault.
    expect(classifyError(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }))).toEqual({ status: 500, code: "internal" });
    expect(classifyError(Object.assign(new Error("aborted"), { statusCode: 400 }))).toEqual({ status: 500, code: "internal" });
  });
});

describe("describeError", () => {
  it("keeps the error's name and up to three causes, all scrubbed", () => {
    const root = new TypeError("connect ECONNREFUSED 127.0.0.1:9200 for sample-query");
    const err = new Error("Connection error.", { cause: new Error("fetch failed", { cause: root }) });
    const d = describeError(err, ["sample-query"]);
    expect(d.name).toBe("Error");
    expect(d.message).toBe("Connection error.");
    expect(d.causes).toEqual(["Error: fetch failed", "TypeError: connect ECONNREFUSED 127.0.0.1:9200 for [text]"]);
    let deep: Error = new Error("level 0");
    for (let i = 1; i <= 5; i++) deep = new Error(`level ${i}`, { cause: deep });
    expect(describeError(deep, []).causes).toHaveLength(3);
    expect(describeError(new Error("x", { cause: "plain cause" }), []).causes).toEqual(["Error: plain cause"]);
    expect(describeError(new Error("x", { cause: null }), []).causes).toEqual([]);
  });

  it("shows Node error codes and expands an AggregateError with an empty message", () => {
    const refused = (addr: string) => Object.assign(new Error(`connect ECONNREFUSED ${addr}`), { code: "ECONNREFUSED" });
    const agg = Object.assign(new AggregateError([refused("::1:9200"), refused("127.0.0.1:9200")], ""), { code: "ECONNREFUSED" });
    const d = describeError(new Error("fetch failed", { cause: agg }), []);
    expect(d.causes).toEqual([
      "AggregateError [ECONNREFUSED]: (Error [ECONNREFUSED]: connect ECONNREFUSED ::1:9200; Error [ECONNREFUSED]: connect ECONNREFUSED 127.0.0.1:9200)",
    ]);
  });

  it("expands an AggregateError that is the error itself, not only a cause", () => {
    const agg = new AggregateError([new Error("connect ECONNREFUSED ::1:9200")], "");
    expect(describeError(agg, []).message).toBe("(Error: connect ECONNREFUSED ::1:9200)");
  });
});

describe("hostAllowed (DNS rebinding guard)", () => {
  it("accepts loopback hostnames on any port", () => {
    for (const host of ["127.0.0.1:3000", "localhost:3000", "LOCALHOST:3000", "[::1]:3000", "127.0.0.1", "localhost"]) {
      expect(hostAllowed(host), host).toBe(true);
    }
  });

  it("refuses any other hostname, a missing Host and an unparseable one", () => {
    for (const host of [undefined, "", "sample.example:3000", "127.0.0.1.sample.example:3000", "192.168.1.5:3000", "localhost.:3000", "local host", "[::1"]) {
      expect(hostAllowed(host), String(host)).toBe(false);
    }
  });

  it("refuses Host values a URL parser would read as loopback (userinfo, path, fragment, bad port)", () => {
    for (const host of ["sample.example@localhost", "localhost/x", "localhost#sample.example", "localhost?x", "localhost:", "localhost:123456", " localhost"]) {
      expect(hostAllowed(host), host).toBe(false);
    }
  });
});

describe("originAllowed (cross-site guard)", () => {
  const host = "127.0.0.1:3000";
  it("accepts the server's own page, a typed-in URL and clients that are not browsers", () => {
    expect(originAllowed({ host })).toBe(true); // curl, the eval, an MCP server: neither header
    expect(originAllowed({ host, "sec-fetch-site": "same-origin" })).toBe(true);
    expect(originAllowed({ host, "sec-fetch-site": "none" })).toBe(true);
    expect(originAllowed({ host, "sec-fetch-site": "same-origin", origin: "http://127.0.0.1:3000" })).toBe(true);
    expect(originAllowed({ host: "LOCALHOST:3000", origin: "http://localhost:3000" })).toBe(true);
  });

  it("refuses what a page on another site makes the browser send", () => {
    expect(originAllowed({ host, "sec-fetch-site": "cross-site" })).toBe(false); // e.g. an <img> on another site
    expect(originAllowed({ host, "sec-fetch-site": "same-site" })).toBe(false); // another local app on another port
    expect(originAllowed({ host, origin: "http://sample.example" })).toBe(false);
    expect(originAllowed({ host, origin: "http://127.0.0.1:8080" })).toBe(false);
    expect(originAllowed({ host, origin: "null" })).toBe(false); // sandboxed frames, file:// pages
  });
});

describe("handleClientError", () => {
  // A fake socket whose end() finishes writing at once and calls its callback, as a real one does when flushed.
  const fakeSocket = (writable = true, _httpMessage?: unknown) => ({
    writable,
    _httpMessage,
    end: vi.fn((_data: string, done: () => void) => done()),
    destroy: vi.fn(),
  });
  // Like Node's parser errors: the raw packet holds the request line, query included.
  const parserError = (code: string) =>
    Object.assign(new Error(`Parse Error: ${code}`), { code, rawPacket: Buffer.from("GET /search?q=a-very-private-sample-query HTTP/1.1") });

  it("answers with the error contract, the right status and an activity line, without the query", () => {
    for (const [code, status, message] of [
      ["HPE_HEADER_OVERFLOW", 431, "Request headers too large"],
      ["ERR_HTTP_REQUEST_TIMEOUT", 408, "Request timeout"],
      ["HPE_INVALID_METHOD", 400, "Malformed request"],
    ] as const) {
      const socket = fakeSocket();
      handleClientError(parserError(code), socket);
      const raw: string = socket.end.mock.calls[0][0];
      const [head, body] = raw.split("\r\n\r\n");
      expect(head, code).toMatch(new RegExp(`^HTTP/1\\.1 ${status} `));
      expect(head, code).toContain(`Content-Length: ${Buffer.byteLength(body)}`);
      expect(JSON.parse(body), code).toEqual({ error: { code: "invalid_request", message } });
      expect(lastRequest(), code).toMatchObject({ route: "(client error)", status, error: { name: "ClientError", message: code } });
    }
    expect(fs.readFileSync(process.env.LOG_FILE!, "utf8")).not.toContain("a-very-private-sample-query");
  });

  it("closes the connection fully once the reply is written", () => {
    const socket = fakeSocket();
    handleClientError(parserError("HPE_INVALID_METHOD"), socket);
    expect(socket.end).toHaveBeenCalledOnce();
    expect(socket.destroy).toHaveBeenCalledOnce();
    expect(socket.end.mock.invocationCallOrder[0]).toBeLessThan(socket.destroy.mock.invocationCallOrder[0]);
  });

  it("closes the connection without replying if the client reset it, it can't be written, or an earlier reply is pending", () => {
    for (const [label, err, socket] of [
      ["reset", parserError("ECONNRESET"), fakeSocket()],
      ["not writable", parserError("HPE_INVALID_METHOD"), fakeSocket(false)],
      // A keep-alive client sent a valid request, then garbage: the 400 would be read as the first request's reply.
      ["earlier reply pending", parserError("HPE_INVALID_METHOD"), fakeSocket(true, { headersSent: false })],
    ] as const) {
      handleClientError(err, socket);
      expect(socket.end, label).not.toHaveBeenCalled();
      expect(socket.destroy, label).toHaveBeenCalledOnce();
    }
  });
});

describe("frameworkErrorReply", () => {
  it("classifies Fastify's pre-routing errors and never uses their message, which quotes the URL", () => {
    const fst = (code: string, statusCode: number) => Object.assign(new Error(`'/x?q=sample-query' ${code}`), { code, statusCode });
    expect(frameworkErrorReply(fst("FST_ERR_BAD_URL", 400))).toEqual({ status: 400, body: { error: { code: "invalid_request", message: "Malformed URL" } } });
    expect(frameworkErrorReply(fst("FST_ERR_MAX_PARAM_LENGTH", 414))).toEqual({ status: 414, body: { error: { code: "invalid_request", message: "Invalid request" } } });
    expect(frameworkErrorReply(fst("FST_ERR_ASYNC_CONSTRAINT", 500))).toEqual({ status: 500, body: { error: { code: "internal", message: "Internal error" } } });
  });
});

describe("error body on other routes", () => {
  it("answers a search-backend error that carries its own 404 with 500 internal, not not_found", async () => {
    // Like the Elasticsearch client's error for a missing index: statusCode is Elasticsearch's, not ours.
    m.search.mockRejectedValue(Object.assign(new Error("index_not_found_exception"), { statusCode: 404 }));
    const res = await app.inject("/search?q=x&mode=vector");
    expect(res.statusCode).toBe(500);
    expect(res.json().error.code).toBe("internal");
  });

  it("answers an unsupported content type on /ask with 415 invalid_request", async () => {
    // Fastify parses JSON and text/plain bodies; it has no parser for XML.
    const res = await app.inject({ method: "POST", url: "/ask", headers: { "content-type": "application/xml" }, payload: "<q/>" });
    expect(res.statusCode).toBe(415);
    expect(res.json().error.code).toBe("invalid_request");
  });

  it("answers an oversized /ask prompt with 400 invalid_request", async () => {
    m.askQuestion.mockRejectedValue(new RequestError("Prompt is 13000 tokens (ceiling 12000); a lower k may help"));
    const res = await app.inject({ method: "POST", url: "/ask", payload: { question: "x", k: 10 } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toEqual({ code: "invalid_request", message: "Prompt is 13000 tokens (ceiling 12000); a lower k may help" });
  });

  it("logs a server failure with its stack to the terminal, scrubbed of the query, and does not log 4xx", async () => {
    const lines: string[] = [];
    const stream = new Writable({ write: (chunk, _enc, done) => (lines.push(String(chunk)), done()) });
    const logged = buildApp({ logger: { stream } });
    m.search.mockRejectedValue(new Error("lookup failed for a-very-private-sample-query"));
    await logged.inject("/search?q=a-very-private-sample-query");
    await logged.inject("/search?q=");
    await logged.close();
    const errors = lines.map((l) => JSON.parse(l)).filter((l) => l.level >= 50);
    expect(errors).toHaveLength(1);
    expect(errors[0].error).toMatchObject({ name: "Error", message: "lookup failed for [text]" });
    expect(errors[0].error.stack).toContain("app.test.ts");
    expect(lines.join("")).not.toContain("a-very-private-sample-query");
  });

  it("keeps the error body, the log line and the query's privacy when a backend rejects with a non-Error", async () => {
    for (const thrown of ["a-very-private-sample-query unavailable", { code: 14, details: "unavailable" }, undefined]) {
      const lines: string[] = [];
      const stream = new Writable({ write: (chunk, _enc, done) => (lines.push(String(chunk)), done()) });
      const logged = buildApp({ logger: { stream } });
      m.search.mockRejectedValue(thrown);
      const res = await logged.inject("/search?q=a-very-private-sample-query");
      await logged.close();
      const label = JSON.stringify(thrown) ?? "undefined";
      expect(res.statusCode, label).toBe(500);
      expect(res.json().error.code, label).toBe("internal");
      expect(lastRequest(), label).toMatchObject({ route: "/search", status: 500 });
      expect(lines.join(""), label).not.toContain("a-very-private-sample-query");
      expect(fs.readFileSync(process.env.LOG_FILE!, "utf8"), label).not.toContain("a-very-private-sample-query");
    }
  });

  it("answers an unknown route with 404 not_found", async () => {
    const res = await app.inject("/no/such/route");
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: "not_found", message: "Route not found" } });
  });

  it("refuses a request addressed to another hostname with 403 forbidden_host on every route, and logs it", async () => {
    m.search.mockResolvedValue([hit("a")]);
    m.askQuestion.mockResolvedValue(askResult());
    const headers = { host: "sample.example:3000" };
    for (const req of [
      { url: "/search?q=x", headers },
      { method: "POST" as const, url: "/ask", headers, payload: { question: "x" } },
      { url: "/", headers },
      { url: "/health", headers },
    ]) {
      const res = await app.inject(req);
      expect(res.statusCode, req.url).toBe(403);
      expect(res.json().error.code, req.url).toBe("forbidden_host");
      expect(lastRequest(), req.url).toMatchObject({ status: 403, error: { name: "RequestError" } });
    }
    expect(m.search).not.toHaveBeenCalled();
    expect(m.askQuestion).not.toHaveBeenCalled();
    // The same request on a loopback name is answered.
    expect((await app.inject({ url: "/search?q=x", headers: { host: "127.0.0.1:3000" } })).statusCode).toBe(200);
  });

  it("refuses a cross-site request with 403 forbidden_origin before any search or chat call, and logs it", async () => {
    m.search.mockResolvedValue([hit("a")]);
    m.askQuestion.mockResolvedValue(askResult());
    for (const req of [
      { url: "/search?q=x&mode=vector", headers: { "sec-fetch-site": "cross-site" } },
      { method: "POST" as const, url: "/ask", headers: { origin: "http://sample.example" }, payload: { question: "x" } },
    ]) {
      const res = await app.inject(req);
      expect(res.statusCode, req.url).toBe(403);
      expect(res.json().error.code, req.url).toBe("forbidden_origin");
      expect(lastRequest(), req.url).toMatchObject({ status: 403, error: { name: "RequestError" } });
    }
    expect(m.search).not.toHaveBeenCalled(); // no embedding call was spent
    expect(m.askQuestion).not.toHaveBeenCalled();
    // The server's own page is answered.
    expect((await app.inject({ url: "/search?q=x", headers: { "sec-fetch-site": "same-origin" } })).statusCode).toBe(200);
  });

  it("answers a malformed URL with the error contract and logs it, without echoing or logging the query", async () => {
    const res = await app.inject("/search%ZZ?q=a-very-private-sample-query");
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: "invalid_request", message: "Malformed URL" } });
    expect(lastRequest()).toMatchObject({ route: "(before routing)", status: 400, error: { name: "FrameworkError", message: "FST_ERR_BAD_URL" } });
    expect(fs.readFileSync(process.env.LOG_FILE!, "utf8")).not.toContain("a-very-private-sample-query");
    expect(m.search).not.toHaveBeenCalled();
  });

  it("answers malformed JSON on /ask with 400 invalid_request", async () => {
    const res = await app.inject({ method: "POST", url: "/ask", headers: { "content-type": "application/json" }, payload: "{not json" });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("invalid_request");
  });
});

describe("POST /ask", () => {
  it("returns the answer with minScore and passes question, k and mode to the RAG step", async () => {
    m.askQuestion.mockResolvedValue(askResult());
    const res = await app.inject({ method: "POST", url: "/ask", payload: { question: "What is sample?", k: 2 } });
    expect(res.statusCode).toBe(200);
    expect(m.askQuestion).toHaveBeenCalledWith("What is sample?", 2, undefined, "vector");
    expect(res.json()).toMatchObject({ answer: "Sample answer [a].", cited: ["a"], minScore: null });
  });

  it("rejects bad bodies with 400, without calling the chat step", async () => {
    for (const payload of [{}, { question: "" }, { question: "   " }, { question: "x", k: 99 }, { question: "x", mode: "fuzzy" }, { question: "a".repeat(501) }]) {
      const res = await app.inject({ method: "POST", url: "/ask", payload });
      const label = JSON.stringify(payload).slice(0, 40);
      expect(res.statusCode, label).toBe(400);
      expect(res.json().error.code, label).toBe("invalid_request");
    }
    expect(m.askQuestion).not.toHaveBeenCalled();
  });

  it("answers a failure in the RAG step with 500 and the internal error code", async () => {
    m.askQuestion.mockRejectedValue(new Error("chat down"));
    const res = await app.inject({ method: "POST", url: "/ask", payload: { question: "x" } });
    expect(res.statusCode).toBe(500);
    expect(res.json().error.code).toBe("internal");
  });
});

describe("activity log (spec §8): lengths, counts and timings only", () => {
  it("logs a /search request without the query text, using the route pattern", async () => {
    m.search.mockResolvedValue([hit("a")]);
    await app.inject("/search?q=a-very-private-sample-query&k=2");
    const rec = lastRequest();
    expect(rec).toMatchObject({ route: "/search", status: 200, mode: "vector", k: 2, view: "full", query_chars: 27, results: 1 });
    const raw = fs.readFileSync(process.env.LOG_FILE!, "utf8");
    expect(raw).not.toContain("a-very-private-sample-query");
    expect(raw).not.toContain("snippet a");
    expect(raw).not.toContain("FULL TEXT");
  });

  it("logs an /ask request with token counts and no question or answer text", async () => {
    m.askQuestion.mockResolvedValue(askResult({ invalidCitations: ["zz"], truncated: true }));
    await app.inject({ method: "POST", url: "/ask", payload: { question: "a-very-private-sample-question" } });
    expect(lastRequest()).toMatchObject({
      route: "/ask",
      status: 200,
      question_chars: 30,
      results: 1,
      no_matches: false,
      found: true,
      truncated: true,
      cited: 1,
      invalid_citations: 1,
      model: "sample-model",
      prompt_tokens: 120,
      completion_tokens: 30,
    });
    const raw = fs.readFileSync(process.env.LOG_FILE!, "utf8");
    expect(raw).not.toContain("a-very-private-sample-question");
    expect(raw).not.toContain("Sample answer");
  });

  it("logs model as null when the chat call was skipped", async () => {
    m.askQuestion.mockResolvedValue(askResult({ model: "", noMatches: true, found: false, sources: [] }));
    await app.inject({ method: "POST", url: "/ask", payload: { question: "x" } });
    expect(lastRequest()).toMatchObject({ model: null, no_matches: true, results: 0 });
  });

  it("scrubs the query out of the error message of a failed request", async () => {
    m.search.mockRejectedValue(new Error("no results for a-very-private-sample-query at all"));
    await app.inject("/search?q=a-very-private-sample-query");
    const rec = lastRequest();
    expect(rec.status).toBe(500);
    expect(rec.error.message).toBe("no results for [text] at all");
    expect(fs.readFileSync(process.env.LOG_FILE!, "utf8")).not.toContain("a-very-private-sample-query");
  });

  it("logs validation failures and unknown routes, without the URL", async () => {
    await app.inject("/search?q=");
    expect(lastRequest()).toMatchObject({ route: "/search", status: 400 });
    await app.inject("/no/such/secret-path");
    expect(lastRequest()).toMatchObject({ route: "(unmatched)", status: 404 });
    expect(fs.readFileSync(process.env.LOG_FILE!, "utf8")).not.toContain("secret-path");
  });
});

describe("shutdown", () => {
  it("logs the stop and closes the Milvus and Elasticsearch connections", async () => {
    await app.close();
    expect(logRecords().some((r) => r.event === "server_stop")).toBe(true);
    expect(m.closeConnection).toHaveBeenCalledOnce();
    expect(m.closeEs).toHaveBeenCalledOnce();
  });

  it("still closes Elasticsearch and stops cleanly when closing Milvus fails, and logs the failure", async () => {
    const lines: string[] = [];
    const stream = new Writable({ write: (chunk, _enc, done) => (lines.push(String(chunk)), done()) });
    const logged = buildApp({ logger: { stream } });
    await logged.ready();
    m.closeConnection.mockRejectedValue(new Error("channel pool already closed"));
    await expect(logged.close()).resolves.toBeUndefined();
    expect(m.closeEs).toHaveBeenCalled();
    const errors = lines.map((l) => JSON.parse(l)).filter((l) => l.level >= 50);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ msg: "closing Milvus failed", error: { message: "channel pool already closed" } });
  });
});
