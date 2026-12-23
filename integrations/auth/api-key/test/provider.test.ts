import { timingSafeEqual } from "node:crypto";
import { expect, test, vi } from "vitest";
import { ApiKeyAuth } from "../src/index.js";

const KEY = "private-service-key-of-32-bytes!";

vi.mock("node:crypto", async importOriginal => {
  const crypto = await importOriginal<typeof import("node:crypto")>();
  return { ...crypto, timingSafeEqual: vi.fn(crypto.timingSafeEqual) };
});

test("API key verifies Bearer credentials and returns the configured identity", async () => {
  const auth = new ApiKeyAuth({ key: KEY, identity: { id: "service", roles: ["read"] } });
  expect(await auth.authenticate(new Request("http://test", { headers: { authorization: "Bearer " + KEY } }))).toEqual({ id: "service", roles: ["read"] });
  for (const header of [undefined, "Basic " + KEY, "Bearer wrong", "Bearer " + KEY + " extra"])
    expect(await auth.authenticate(new Request("http://test", { headers: header ? { authorization: header } : {} }))).toBeNull();
});
test("API key rejects an empty or padded key without revealing it", () => {
  // A padded key can never match the single token of a Bearer header.
  for (const key of ["", " " + "k".repeat(32) + " ", "k".repeat(32) + "\n"])
    expect(() => new ApiKeyAuth({ key, identity: { id: "service" } }))
      .toThrow(expect.objectContaining({ code: "InvalidConfiguration", message: expect.not.stringContaining("kkkk") }));
});

test("API key requires at least 32 UTF-8 bytes without echoing the key", async () => {
  // Each "\u00e9" is one header-safe character but two UTF-8 bytes.
  for (const key of ["k".repeat(31), "\u00e9".repeat(15) + "k"]) {
    const error = (() => { try { new ApiKeyAuth({ key, identity: { id: "service" } }); } catch (caught) { return caught; } })();
    expect(error).toMatchObject({ code: "InvalidConfiguration", message: "API key must be at least 32 bytes, header-safe, with an identity object" });
  }
  for (const key of ["k".repeat(32), "\u00e9".repeat(16)]) {
    const auth = new ApiKeyAuth({ key, identity: { id: "service" } });
    expect(await auth.authenticate(new Request("http://test", { headers: { authorization: "Bearer " + key } }))).toEqual({ id: "service" });
  }
});
test("API key rejects characters outside the Fetch header byte range", () => {
  expect(() => new ApiKeyAuth({ key: KEY + "\u{1f511}", identity: { id: "service" } }))
    .toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});
test("API key rejects unknown option keys so a misspelled option fails at construction", () => {
  expect(() => new ApiKeyAuth({ key: KEY, identity: { id: "service" }, identty: {} } as never))
    .toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});
test("API key compares keys of any length in constant time", async () => {
  const auth = new ApiKeyAuth({ key: KEY, identity: { id: "service" } });
  vi.mocked(timingSafeEqual).mockClear();
  expect(await auth.authenticate(new Request("http://test", { headers: { authorization: "Bearer short" } }))).toBeNull();
  expect(timingSafeEqual).toHaveBeenCalledTimes(1);
});
test("API key returns the configured identity as given", async () => {
  class Service { readonly id = "service"; can(role: string) { return role === "read"; } }
  const identity = new Service();
  const user = await new ApiKeyAuth({ key: KEY, identity })
    .authenticate(new Request("http://test", { headers: { authorization: "Bearer " + KEY } }));
  expect(user).toBe(identity);
  expect(user?.can("read")).toBe(true);
});
