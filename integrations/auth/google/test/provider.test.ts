import { beforeAll, expect, expectTypeOf, test, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import { GoogleAuth, type GoogleUser } from "../src/index.js";

let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let jwks: { keys: unknown[] };
beforeAll(async () => { keys = await generateKeyPair("RS256"); jwks = { keys: [{ ...await exportJWK(keys.publicKey), kid: "google-test", alg: "RS256" }] }; });
async function token(issuer = "https://accounts.google.com", audience = "web-client") {
  return new SignJWT({ email: "alice@example.com" }).setProtectedHeader({ alg: "RS256", kid: "google-test" }).setSubject("google-alice").setIssuer(issuer).setAudience(audience).setIssuedAt().setExpirationTime("5m").sign(keys.privateKey);
}
test("Google verifies provider JWKS, audience and issuer without installing a Google SDK", async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(jwks));
  const auth = new GoogleAuth({ clientId: "web-client", fetch: fetcher });
  const request = (value: string) => new Request("http://test", { headers: { authorization: "Bearer " + value } });
  expect(await auth.authenticate(request(await token()))).toMatchObject({ sub: "google-alice" });
  expect(String(fetcher.mock.calls[0]![0])).toBe("https://www.googleapis.com/oauth2/v3/certs");
  expect(await auth.authenticate(request(await token("https://attacker.example")))).toBeNull();
  expect(await auth.authenticate(request(await token(undefined, "other-client")))).toBeNull();
  expect(await auth.authenticate(request("broken"))).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(1);
});
test("Google fails closed when its JWKS endpoint is unavailable instead of rejecting the user", async () => {
  const request = new Request("http://test", { headers: { authorization: "Bearer " + await token() } });
  for (const response of [new Response("down", { status: 503 }), new Response("not json"), Response.json({ keys: "broken" })]) {
    const auth = new GoogleAuth({ clientId: "web-client", fetch: async () => response });
    await expect(auth.authenticate(request)).rejects.toThrow();
  }
});
test("Google accepts tokens for any of several client ids", async () => {
  const auth = new GoogleAuth({ clientId: ["web", "ios"], fetch: async () => Response.json(jwks) });
  const request = (value: string) => new Request("http://test", { headers: { authorization: "Bearer " + value } });
  expect(await auth.authenticate(request(await token(undefined, "ios")))).toMatchObject({ sub: "google-alice" });
  expect(await auth.authenticate(request(await token(undefined, "android")))).toBeNull();
});
test("Google rejects a clientId that is not a nonempty trimmed string or nonempty array of them", () => {
  // A padded client ID can never match a token's audience.
  for (const clientId of [[], [""], [1 as never], "", " ", " client ", ["client", "other "]])
    expect(() => new GoogleAuth({ clientId })).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});
test("Google rejects unknown option keys so a misspelled option fails at construction", () => {
  expect(() => new GoogleAuth({ clientId: "client", fecth: fetch } as never))
    .toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});
test("Google parses verified claims with claimsSchema, returns its output and authenticates a failure as null", async () => {
  const claimsSchema = z.object({ sub: z.string(), email: z.email().endsWith("@example.com") })
    .transform(claims => ({ id: claims.sub, email: claims.email }));
  const parse = vi.spyOn(claimsSchema, "safeParseAsync");
  const auth = new GoogleAuth({ clientId: "web-client", fetch: async () => Response.json(jwks), claimsSchema });
  const request = (value: string) => new Request("http://test", { headers: { authorization: "Bearer " + value } });
  expectTypeOf(auth.authenticate).returns.resolves.toEqualTypeOf<{ id: string; email: string } | null>();
  expect(await auth.authenticate(request(await token()))).toEqual({ id: "google-alice", email: "alice@example.com" });
  const other = new GoogleAuth({ clientId: "web-client", fetch: async () => Response.json(jwks), claimsSchema: z.object({ email: z.email().endsWith("@company.example") }) });
  expect(await other.authenticate(request(await token()))).toBeNull();
  expect(parse).toHaveBeenCalledTimes(1);
  parse.mockClear();
  // Claims are parsed only after the audience verifies.
  expect(await auth.authenticate(request(await token(undefined, "other-client")))).toBeNull();
  expect(parse).not.toHaveBeenCalled();
});
test("Google without claimsSchema returns the verified claims as GoogleUser", () => {
  expectTypeOf(new GoogleAuth({ clientId: "web-client" })).toEqualTypeOf<GoogleAuth>();
  expectTypeOf(new GoogleAuth({ clientId: "web-client" }).authenticate).returns.resolves.toEqualTypeOf<GoogleUser | null>();
});
test("Google rejects a claimsSchema that is not a Zod schema at construction", () => {
  for (const claimsSchema of [{}, "schema", null])
    expect(() => new GoogleAuth({ clientId: "web-client", claimsSchema } as never)).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});
