import { expect, test, vi } from "vitest";
import { BeavoryError, errorInfo } from "@beavory/core";
import { bad, required, describeHttpError } from "../src/http/protocol.js";
import { BeavoryServerError } from "../src/index.js";

function httpError(error: unknown): Response {
  const { status, payload } = describeHttpError(error, false);
  return Response.json(payload, { status });
}

test("server-owned errors use the public subclass and preserve cause and serialization", () => {
  const cause = new Error("original");
  const error = new BeavoryServerError("InvalidRequest", "bad request", { cause });
  expect(error).toBeInstanceOf(BeavoryError);
  expect(error.cause).toBe(cause);
  expect(error.toJSON()).toMatchObject({ name: "BeavoryServerError", code: "InvalidRequest", source: "beavory" });
  expect(() => bad("bad request")).toThrow(BeavoryServerError);
  expect(() => required(null)).toThrow(BeavoryServerError);
});

test("HTTP responses identify server-owned exceptions", async () => {
  for (const [status, code] of [[400, "InvalidRequest"], [404, "NotFound"], [404, "GraphNotFound"]] as const) {
    const response = httpError(new BeavoryServerError(code, "test"));
    expect(response.status).toBe(status);
    expect((await response.json()).error).toMatchObject({ name: "BeavoryServerError", code, source: "beavory" });
  }
});

test("HTTP errors preserve origin and safe upstream status without exposing secrets", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => { });
  try {
    const provider = Object.assign(new Error("secret api key"), { status: 401 });
    errorInfo(provider, { source: "provider", providerId: "test" });
    const cases = [[provider, 502], [new BeavoryError("SessionBusy", "busy"), 409], [new BeavoryError("InputQueueFull", "full"), 429],
    [new BeavoryError("CommitConflict", "stale"), 409], [new BeavoryError("ThreadNotFound", "missing"), 404],
    [new BeavoryError("InvalidCursor", "bad"), 400], [new Error("secret password"), 500]] as const;
    for (const [error, expected] of cases) {
      const response = httpError(error);
      expect(response.status).toBe(expected);
      const json = await response.json();
      expect(JSON.stringify(json)).not.toContain("secret");
      expect(JSON.stringify(json)).not.toContain("stack");
      if (error === provider) expect(json.error).toMatchObject({ source: "provider", details: { status: 401 } });
    }
  } finally { log.mockRestore(); }
});

test("a server-side error keeps its text unless it is hidden", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => { });
  try { expect(describeHttpError(new Error("disk full"))).toMatchObject({ status: 500, payload: { error: { message: "disk full" } } }); }
  finally { log.mockRestore(); }
});

test("provider and application codes cannot impersonate local SDK errors", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => { });
  try {
    for (const code of ["NotFoundError", "InvalidApiKey"]) {
      const error = Object.assign(new Error("sentinel secret"), { code, status: 401 });
      errorInfo(error, { source: "provider" });
      const response = httpError(error);
      expect(response.status).toBe(502); expect(await response.text()).not.toContain("sentinel secret");
    }
    const error = Object.assign(new Error("sentinel secret"), { code: "InvalidRequest" });
    errorInfo(error, { source: "application" });
    const response = httpError(error); expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("sentinel secret");
  } finally { log.mockRestore(); }
});

test.each(["ThreadNotDeleted", "ThreadReferenced", "RecoveryRequired", "InvalidTransition"])("maps %s to a state conflict", async code => {
  const response = httpError(new BeavoryError(code, "Resolve the current state first"));
  expect(response.status).toBe(409);
  expect((await response.json()).error.code).toBe(code);
});
