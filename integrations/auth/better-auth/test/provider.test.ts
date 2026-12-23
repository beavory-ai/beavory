import { expect, expectTypeOf, test } from "vitest";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { bearer } from "better-auth/plugins";
import { BetterAuth } from "../src/index.js";

const auth = betterAuth({
  secret: "a-better-auth-test-secret-of-32-chars",
  baseURL: "http://localhost",
  // The memory adapter looks tables up by name, so each core model starts empty.
  database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
  emailAndPassword: { enabled: true },
});
const request = (cookie?: string) => new Request("http://localhost/", { headers: cookie ? { cookie } : {} });
/** Flips the first character of a signed cookie's signature, the part after its last ".". */
const flipSignature = (cookie: string) => {
  const [name, value] = [cookie.slice(0, cookie.indexOf("=")), decodeURIComponent(cookie.slice(cookie.indexOf("=") + 1))];
  const at = value.lastIndexOf(".") + 1;
  return name + "=" + encodeURIComponent(value.slice(0, at) + (value[at] === "A" ? "B" : "A") + value.slice(at + 1));
};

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
  // One changed signature character fails the check, so the cookie is well formed but not trusted.
  const tampered = cookies.map(cookie => cookie.includes("session_token=") ? flipSignature(cookie) : cookie);
  expect(tampered).not.toEqual(cookies);
  expect(await provider.authenticate(request(tampered.join("; ")))).toBeNull();
});
test("Better Auth authenticates a bearer() token sent in the Authorization header and rejects a changed one", async () => {
  const withBearer = betterAuth({
    secret: "a-better-auth-test-secret-of-32-chars",
    baseURL: "http://localhost",
    database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
    emailAndPassword: { enabled: true },
    plugins: [bearer()],
  });
  const email = "bob@example.com";
  const response = await withBearer.api.signUpEmail({ body: { email, password: "correct-horse-battery", name: "Bob" }, asResponse: true });
  const token = response.headers.get("set-auth-token");
  expect(token).toBeTruthy();
  const provider = new BetterAuth({ auth: withBearer });
  const bearerRequest = (value: string) => new Request("http://localhost/", { headers: { authorization: "Bearer " + value } });
  expect((await provider.authenticate(bearerRequest(token!)))?.user.email).toBe(email);
  const at = token!.lastIndexOf(".") + 1;
  expect(await provider.authenticate(bearerRequest(token!.slice(0, at) + (token![at] === "A" ? "B" : "A") + token!.slice(at + 1)))).toBeNull();
});
test("Better Auth rejects an auth instance without api.getSession", () => {
  expect(() => new BetterAuth({ auth: {} as never })).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});
test("Better Auth rejects unknown option keys so a misspelled option fails at construction", () => {
  const auth = { api: { getSession: async () => null } };
  expect(() => new BetterAuth({ auth, basePath: "/api" } as never))
    .toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});
