import { expect, expectTypeOf, test, vi } from "vitest";
import { jwtVerify, SignJWT } from "jose";
import { z } from "zod";
import { JwtAuth, type JwtUser } from "../src/index.js";

vi.mock("jose", async importOriginal => {
  const jose = await importOriginal<typeof import("jose")>();
  return { ...jose, jwtVerify: vi.fn(jose.jwtVerify) };
});

const SECRET = "a-long-test-secret-at-least-32-bytes";
const key = new TextEncoder().encode(SECRET);
const request = (token: string) => new Request("http://test", { headers: { authorization: "Bearer " + token } });
async function token(payload: Record<string, unknown> = {}, signingKey = key, algorithm = "HS256") {
  return new SignJWT(payload).setProtectedHeader({ alg: algorithm }).setSubject("alice").setIssuedAt().setExpirationTime("5m").setIssuer("test-issuer").setAudience("test-api").sign(signingKey);
}

test("JWT passes getter-based issuer and audience restrictions to the verifier", async () => {
  class Options {
    readonly secret = SECRET;
    get issuer() { return "test-issuer"; }
    get audience() { return "test-api"; }
  }
  const auth = new JwtAuth(new Options());
  const signed = await token();
  expect(await auth.authenticate(request(signed))).toMatchObject({ sub: "alice" });
  expect(jwtVerify).toHaveBeenLastCalledWith(signed, key, expect.objectContaining({
    issuer: "test-issuer", audience: "test-api",
  }));
});
test("JWT verifies signature, identity and configured issuer/audience", async () => {
  const auth = new JwtAuth({ secret: SECRET, issuer: "test-issuer", audience: "test-api" });
  expect(await auth.authenticate(request(await token({ role: "reader" })))).toMatchObject({ sub: "alice", role: "reader" });
  expect(await auth.authenticate(new Request("http://test"))).toBeNull();
  expect(await auth.authenticate(request(await token({}, new TextEncoder().encode("another-long-test-secret-32-bytes!!"))))).toBeNull();
  expect(await new JwtAuth({ secret: SECRET, issuer: "other" }).authenticate(request(await token()))).toBeNull();
  expect(await new JwtAuth({ secret: SECRET, audience: "other" }).authenticate(request(await token()))).toBeNull();
  expect(await auth.authenticate(request(await token({}, key, "HS384")))).toBeNull();
});
test("JWT accepts several issuers and audiences, passing copies to the verifier", async () => {
  const signed = (issuer: string, audience = "test-api") => new SignJWT({}).setProtectedHeader({ alg: "HS256" }).setSubject("alice").setExpirationTime("5m").setIssuer(issuer).setAudience(audience).sign(key);
  const issuers = ["a", "b"];
  const auth = new JwtAuth({ secret: SECRET, issuer: issuers, audience: ["test-api", "other-api"] });
  issuers.push("c");
  expect(await auth.authenticate(request(await signed("a")))).toMatchObject({ sub: "alice" });
  expect(await auth.authenticate(request(await signed("b", "other-api")))).toMatchObject({ sub: "alice" });
  expect(await auth.authenticate(request(await signed("c")))).toBeNull();
  expect(await auth.authenticate(request(await signed("a", "third-api")))).toBeNull();
});
test("JWT rejects an issuer or audience that is not a nonempty trimmed string or nonempty array of them", () => {
  // A padded value can never match a token's claim.
  for (const value of [[], [""], [" "], [1 as never], ["a", undefined as never], "", 1 as never, " a ", "a\n", ["a", " b"]])
    for (const option of ["issuer", "audience"])
      expect(() => new JwtAuth({ secret: SECRET, [option]: value })).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});
test("JWT rejects expired, future, missing claims and malformed tokens", async () => {
  const auth = new JwtAuth({ secret: SECRET });
  for (const payload of [{ sub: "alice", exp: 1 }, { sub: "alice", exp: 9999999999, nbf: 9999999998 }, { sub: "alice" }, { exp: 9999999999 }]) {
    const signed = await new SignJWT(payload).setProtectedHeader({ alg: "HS256" }).sign(key);
    expect(await auth.authenticate(request(signed))).toBeNull();
  }
  expect(await auth.authenticate(request("broken"))).toBeNull();
  expect(() => new JwtAuth({ secret: "short" })).toThrow();
});
test("JWT rejects unknown option keys so a misspelled restriction fails at construction", () => {
  expect(() => new JwtAuth({ secret: SECRET, audiance: "test-api" } as never))
    .toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});
test("JWT parses verified claims with claimsSchema, returns its output and authenticates a failure as null", async () => {
  const claimsSchema = z.object({ sub: z.string(), role: z.enum(["admin", "member"]) })
    .transform(claims => ({ id: claims.sub, admin: claims.role === "admin" }));
  const parse = vi.spyOn(claimsSchema, "safeParseAsync");
  const auth = new JwtAuth({ secret: SECRET, claimsSchema });
  expectTypeOf(auth.authenticate).returns.resolves.toEqualTypeOf<{ id: string; admin: boolean } | null>();
  expect(await auth.authenticate(request(await token({ role: "admin" })))).toEqual({ id: "alice", admin: true });
  expect(await auth.authenticate(request(await token({ role: "root" })))).toBeNull();
  expect(await auth.authenticate(request(await token()))).toBeNull();
  expect(parse).toHaveBeenCalledTimes(3);
  parse.mockClear();
  // Claims are parsed only after the signature and standard claims verify.
  expect(await auth.authenticate(request(await token({ role: "admin" }, new TextEncoder().encode("another-long-test-secret-32-bytes!!"))))).toBeNull();
  expect(parse).not.toHaveBeenCalled();
  const refined = new JwtAuth({ secret: SECRET, claimsSchema: z.looseObject({ sub: z.string() }).refine(async claims => claims.sub !== "alice") });
  expect(await refined.authenticate(request(await token()))).toBeNull();
});
test("JWT without claimsSchema returns the verified claims as JwtUser", async () => {
  const auth = new JwtAuth({ secret: SECRET });
  expectTypeOf(auth).toEqualTypeOf<JwtAuth>();
  expectTypeOf(auth.authenticate).returns.resolves.toEqualTypeOf<JwtUser | null>();
  expect(await auth.authenticate(request(await token({ role: "root" })))).toMatchObject({ sub: "alice", role: "root" });
});
test("JWT rejects a claimsSchema that is not a Zod schema at construction", () => {
  for (const claimsSchema of [{}, "schema", null])
    expect(() => new JwtAuth({ secret: SECRET, claimsSchema } as never)).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});
