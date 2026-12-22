import { expect, expectTypeOf, test } from "vitest";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { BetterAuth } from "../src/index.js";

const auth = betterAuth({
  secret: "a-better-auth-test-secret-of-32-chars",
  baseURL: "http://localhost",
  // The memory adapter looks tables up by name, so each core model starts empty.
  database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
  emailAndPassword: { enabled: true },
});
const request = (cookie?: string) => new Request("http://localhost/", { headers: cookie ? { cookie } : {} });

test("Better Auth authenticates a real better-auth session cookie and rejects a missing or tampered one", async () => {
  const email = "alice@example.com";
  const response = await auth.api.signUpEmail({ body: { email, password: "correct-horse-battery", name: "Alice" }, asResponse: true });
  expect(response.ok).toBe(true);
  const cookies = response.headers.getSetCookie().map(cookie => cookie.split(";")[0]!);
  expect(cookies.length).toBeGreaterThan(0);
  const provider = new BetterAuth({ auth });
  const session = await provider.authenticate(request(cookies.join("; ")));
  expectTypeOf(session).toEqualTypeOf<Awaited<ReturnType<typeof auth.api.getSession>>>();
  expectTypeOf(session!.user.email).toEqualTypeOf<string>();
  expect(session?.user.email).toBe(email);
  expect(await provider.authenticate(request())).toBeNull();
  // Changing each value breaks the cookie signature.
  expect(await provider.authenticate(request(cookies.map(cookie => cookie + "x").join("; ")))).toBeNull();
});
test("Better Auth rejects an auth instance without api.getSession", () => {
  expect(() => new BetterAuth({ auth: {} as never })).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});
test("Better Auth rejects unknown option keys so a misspelled option fails at construction", () => {
  const auth = { api: { getSession: async () => null } };
  expect(() => new BetterAuth({ auth, basePath: "/api" } as never))
    .toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});
