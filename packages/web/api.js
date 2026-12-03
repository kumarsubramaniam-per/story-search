// How the web page talks to the API: building the request and reading the reply, including the error contract
// (spec §6). Kept apart from index.html, with no DOM code, so it can be unit-tested in Node (api.test.ts).
// Served by the API at GET /api.js and imported by the page as an ES module.

/**
 * The request for an action: "ask" posts the question; "search" asks for snippets, since the page shows
 * snippets, not each story's full text.
 * @returns {{ url: string, init?: RequestInit }}
 */
export function requestFor(action, method, query, k) {
  if (action === "ask") {
    return {
      url: "/ask",
      init: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question: query, k, mode: method }) },
    };
  }
  return { url: `/search?q=${encodeURIComponent(query)}&k=${k}&mode=${method}&view=snippet` };
}

/**
 * The message to show for a failed reply. API errors have the body {error: {code, message}}; the one exception,
 * Fastify's own 503 while the server shuts down, has {message} at the top level.
 */
export function errorText(status, body) {
  let message;
  if (body && typeof body.error === "object" && body.error !== null) message = body.error.message;
  else if (body) message = body.message;
  return `Error ${status}: ${typeof message === "string" && message ? message : "request failed"}`;
}

/**
 * Calls the API and returns the parsed reply, or throws an Error whose message is ready to show.
 * `fetchFn` is the browser's fetch on the page, a fake one in tests.
 */
export async function callApi(fetchFn, action, method, query, k) {
  const { url, init } = requestFor(action, method, query, k);
  let res;
  try {
    res = await fetchFn(url, init);
  } catch {
    throw new Error("Could not reach the server. Is it running? (npm run api)");
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(errorText(res.status, body));
  return body;
}
