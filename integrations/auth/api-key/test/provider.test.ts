import { timingSafeEqual } from "node:crypto";
import { expect, test, vi } from "vitest";
import { ApiKeyAuth } from "../src/index.js";

vi.mock("node:crypto", async importOriginal => {
  const crypto = await importOriginal<typeof import("node:crypto")>();
  return { ...crypto, timingSafeEqual: vi.fn(crypto.timingSafeEqual) };
});

test("API key verifies Bearer credentials and returns the configured identity", async () => {
  const auth = new ApiKeyAuth({ key: "private-service-key", identity: { id: "service", roles: ["read"] } });
  expect(await auth.authenticate(new Request("http://test", { headers: { authorization: "Bearer private-service-key" } }))).toEqual({ id: "service", roles: ["read"] });
  for (const header of [undefined, "Basic private-service-key", "Bearer wrong", "Bearer private-service-key extra"])
    expect(await auth.authenticate(new Request("http://test", { headers: header ? { authorization: header } : {} }))).toBeNull();
});
test("API key rejects empty configuration without revealing credentials", () => {
  expect(() => new ApiKeyAuth({ key: "", identity: { id: "service" } })).toThrow();
});

test("API key rejects characters outside the Fetch header byte range", () => {
  expect(() => new ApiKeyAuth({ key: "key-\u{1f511}", identity: { id: "service" } }))
    .toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});
test("API key rejects unknown option keys so a misspelled option fails at construction", () => {
  expect(() => new ApiKeyAuth({ key: "private-service-key", identity: { id: "service" }, identty: {} } as never))
    .toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});
test("API key compares keys of any length in constant time", async () => {
  const auth = new ApiKeyAuth({ key: "private-service-key", identity: { id: "service" } });
  vi.mocked(timingSafeEqual).mockClear();
  expect(await auth.authenticate(new Request("http://test", { headers: { authorization: "Bearer short" } }))).toBeNull();
  expect(timingSafeEqual).toHaveBeenCalledTimes(1);
});
test("API key returns the configured identity as given", async () => {
  class Service { readonly id = "service"; can(role: string) { return role === "read"; } }
  const identity = new Service();
  const user = await new ApiKeyAuth({ key: "private-service-key", identity })
    .authenticate(new Request("http://test", { headers: { authorization: "Bearer private-service-key" } }));
  expect(user).toBe(identity);
  expect(user?.can("read")).toBe(true);
});
