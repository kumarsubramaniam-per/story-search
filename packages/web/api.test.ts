import { describe, expect, it, vi } from "vitest";
import { callApi, errorText, requestFor } from "./api.js"; // types from api.d.ts

/** A fake fetch that answers every call with `status` and `body` (or a body that is not JSON). */
const fakeFetch = (status: number, body: unknown) =>
  vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      if (body === "not json") throw new SyntaxError("Unexpected token");
      return body;
    },
  }));

describe("requestFor", () => {
  it("asks /search for snippets, with the query encoded", () => {
    expect(requestFor("search", "hybrid", "a sample & query", 5)).toEqual({ url: "/search?q=a%20sample%20%26%20query&k=5&mode=hybrid&view=snippet" });
  });

  it("posts the question, k and mode to /ask as JSON", () => {
    const { url, init } = requestFor("ask", "vector", "What is sample?", 3);
    expect(url).toBe("/ask");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ "content-type": "application/json" });
    expect(JSON.parse(init.body)).toEqual({ question: "What is sample?", k: 3, mode: "vector" });
  });
});

describe("errorText", () => {
  it("shows the message from the error contract", () => {
    expect(errorText(400, { error: { code: "mode_unavailable", message: "needs a setting" } })).toBe("Error 400: needs a setting");
  });

  it("shows the top-level message of Fastify's own 503 during shutdown", () => {
    expect(errorText(503, { error: "Service Unavailable", message: "Server is closing", statusCode: 503 })).toBe("Error 503: Server is closing");
  });

  it("falls back to a generic message for any other body", () => {
    for (const body of [{}, null, undefined, "text", { error: "Bad Request" }, { error: { code: "internal" } }, { error: { message: 42 } }, { message: "" }]) {
      expect(errorText(500, body), JSON.stringify(body)).toBe("Error 500: request failed");
    }
  });
});

describe("callApi", () => {
  it("returns the parsed body of a successful reply", async () => {
    const fetchFn = fakeFetch(200, { results: [] });
    await expect(callApi(fetchFn, "search", "vector", "q", 3)).resolves.toEqual({ results: [] });
    expect(fetchFn).toHaveBeenCalledWith("/search?q=q&k=3&mode=vector&view=snippet", undefined);
  });

  it("throws the contract's message for an error reply", async () => {
    const fetchFn = fakeFetch(400, { error: { code: "invalid_request", message: "q must not be blank" } });
    await expect(callApi(fetchFn, "search", "vector", " ", 3)).rejects.toThrow("Error 400: q must not be blank");
  });

  it("throws a generic message when an error reply is not JSON", async () => {
    await expect(callApi(fakeFetch(502, "not json"), "ask", "vector", "q", 3)).rejects.toThrow("Error 502: request failed");
  });

  it("says the server is unreachable when fetch itself fails", async () => {
    const fetchFn = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    await expect(callApi(fetchFn, "search", "vector", "q", 3)).rejects.toThrow(/Could not reach the server/);
  });
});
