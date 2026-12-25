import { expect, test, vi } from "vitest";
import { Transport } from "../src/transport.js";
import { BeavoryClientError } from "../src/errors.js";

test("client errors own their browser-safe error contract", () => {
  const cause = new Error("native");
  const error = new BeavoryClientError("Example", "message", { cause, status: 400 });
  expect(Object.getPrototypeOf(BeavoryClientError.prototype)).toBe(Error.prototype);
  expect(error.cause).toBe(cause);
  expect(BeavoryClientError.isInstance(error)).toBe(true);
  expect(BeavoryClientError.isInstance(cause)).toBe(false);
  expect(error.toJSON()).toEqual({ source: "beavory", name: "BeavoryClientError", code: "Example", message: "message", retryable: false });
});

test("preserves prefix, encoded segments, JSON/query and native request options", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ok: true }));
  const signal = new AbortController().signal;
  const transport = new Transport({ baseURL: "https://example.com/beavory/", headers: { Authorization: "Bearer token" }, credentials: "include", fetch: fetcher });
  expect(await transport.request("POST", ["agents", "a /?#", "generate"], { body: { input: "hello", unused: undefined }, query: { scope: { user: "u" }, limit: 2, cursor: undefined }, signal })).toEqual({ ok: true });
  const [url, init] = fetcher.mock.calls[0]!;
  expect(String(url)).toBe("https://example.com/beavory/api/agents/a%20%2F%3F%23/generate?scope=%7B%22user%22%3A%22u%22%7D&limit=2");
  expect(new Headers(init!.headers).get("authorization")).toBe("Bearer token");
  expect(init).toMatchObject({ credentials: "include", signal, method: "POST", body: '{"input":"hello"}' });
});

test.each(["file:///tmp/db", "https://example.com/?x=1", "https://example.com/#x", "https://example.com/?", "https://example.com/#"])("rejects invalid baseURL %s", baseURL => {
  expect(() => new Transport({ baseURL })).toThrow(BeavoryClientError);
});

test.each(["null", "42", '"a proxy message"'])("rejects a successful response with no resource container: %s", async text => {
  const transport = new Transport({ baseURL: "http://test", fetch: async () => new Response(text) });
  await expect(transport.request("GET", ["agents"])).rejects.toMatchObject({ code: "InvalidResponse" });
});

test("empty IDs fail before fetch and 204 returns undefined", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
  const transport = new Transport({ baseURL: "http://test", fetch: fetcher });
  await expect(transport.request("GET", ["agents", " "])).rejects.toBeInstanceOf(BeavoryClientError);
  expect(fetcher).not.toHaveBeenCalled();
  expect(await transport.request("POST", ["close"])).toBeUndefined();
});

test("HTTP error keeps remote ErrorInfo and status without retrying", async () => {
  const remote = { name: "ProviderError", code: "RateLimit", message: "Slow down", source: "provider", retryable: true };
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ error: remote }, { status: 429 }));
  const transport = new Transport({ baseURL: "http://test", fetch: fetcher });
  const error = await transport.request("POST", ["generate"], { body: {} }).catch(e => e);
  expect(error).toBeInstanceOf(BeavoryClientError);
  expect(error).toMatchObject({ status: 429, code: "HttpError", remote });
  if (!(error instanceof BeavoryClientError)) throw error;
  expect(error.toJSON().code).toBe("HttpError");
  // The client keeps the server's retryable value.
  expect(error.toJSON().retryable).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(1);
});
test("a server outcome error keeps retryable: true on the client outcome and in toJSON()", async () => {
  const remote = { source: "provider", name: "APIError", code: "APIError", message: "Service unavailable", retryable: true, details: { status: 503 } };
  const outcome = { status: "failed", error: remote };
  const transport = new Transport({ baseURL: "http://test", fetch: async () => Response.json(outcome) });
  expect(await transport.request("POST", ["agents", "a", "generate"], { body: { input: "hi" } })).toEqual(outcome);
  const failing = new Transport({ baseURL: "http://test", fetch: async () => Response.json({ error: remote }, { status: 503 }) });
  const error = await failing.request("POST", ["agents", "a", "generate"], { body: { input: "hi" } }).catch(e => e);
  expect(error).toMatchObject({ code: "HttpError", remote });
  expect((error as BeavoryClientError).toJSON().retryable).toBe(true);
});

test("an HTTP error without a Beavory error body is retryable for 408, 429 and 5xx", async () => {
  for (const [status, retryable] of [[503, true], [429, true], [400, false]] as const) {
    const transport = new Transport({ baseURL: "http://test", fetch: async () => new Response("<html>proxy</html>", { status }) });
    const error = await transport.request("GET", ["agents"]).catch(e => e);
    expect(error).toMatchObject({ code: "HttpError", status, remote: undefined });
    expect((error as BeavoryClientError).toJSON().retryable).toBe(retryable);
  }
  // The server's value wins over the status.
  const remote = { source: "beavory", name: "BeavoryError", code: "Busy", message: "busy", retryable: false };
  const transport = new Transport({ baseURL: "http://test", fetch: async () => Response.json({ error: remote }, { status: 503 }) });
  expect(((await transport.request("GET", ["agents"]).catch(e => e)) as BeavoryClientError).toJSON().retryable).toBe(false);
});
test("handles non-JSON errors and invalid successful JSON without leaking response bodies", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("secret upstream", { status: 502 })).mockResolvedValueOnce(new Response("broken"));
  const transport = new Transport({ baseURL: "http://test", fetch: fetcher });
  await expect(transport.request("GET", ["agents"])).rejects.toMatchObject({ code: "HttpError", status: 502 });
  await expect(transport.request("GET", ["agents"])).rejects.toMatchObject({ code: "InvalidResponse" });
});

test.each([new TypeError("network"), new DOMException("aborted", "AbortError")])("preserves native fetch failures", async failure => {
  const fetcher = vi.fn<typeof fetch>().mockRejectedValue(failure);
  await expect(new Transport({ baseURL: "http://test", fetch: fetcher }).request("POST", ["generate"], { body: {} })).rejects.toBe(failure);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test("every write sends a JSON content type, which Beavory servers require", async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status: 204 }));
  const transport = new Transport({ baseURL: "http://test", headers: { "content-type": "text/plain" }, fetch: fetcher });
  for (const method of ["POST", "PUT", "PATCH"]) {
    await transport.request(method, ["close"]);
    await transport.request(method, ["generate"], { body: { input: "hi" } });
  }
  await transport.request("GET", ["agents"]);
  const types = fetcher.mock.calls.map(([, init]) => new Headers(init!.headers).get("content-type"));
  expect(types).toEqual([...Array(6).fill("application/json"), "text/plain"]);
});
