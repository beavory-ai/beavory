import { afterEach, expect, expectTypeOf, test, vi } from "vitest";
import { SignJWT } from "jose";
import { z } from "zod";
import { Agent } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { Beavory, BeavoryServerAdapter, type BeavoryRequestHandler } from "@beavory/server";
import { JwtAuth } from "../src/index.js";

const SECRET = "a-long-test-secret-at-least-32-bytes";
const SECRET_CLAIM = "claim-value-that-must-not-leak";
const UNAUTHORIZED = 401;
const FORBIDDEN = 403;
const OK = 200;

class Adapter extends BeavoryServerAdapter<{ handler?: BeavoryRequestHandler }> {
  protected registerHandler(handler: BeavoryRequestHandler) { this.app.handler = handler; }
}
async function token(claims: Record<string, unknown>) {
  return new SignJWT(claims).setProtectedHeader({ alg: "HS256" }).setSubject("alice").setExpirationTime("5m").sign(new TextEncoder().encode(SECRET));
}
afterEach(() => { vi.restoreAllMocks(); });

test("claims that fail claimsSchema answer a plain 401 and a transformed user reaches authorize and scope", async () => {
  const claimsSchema = z.object({ sub: z.string(), role: z.enum(["admin", "member"]) })
    .transform(claims => ({ id: claims.sub, admin: claims.role === "admin" }));
  const seen: unknown[] = [];
  const scoped: unknown[] = [];
  const beavory = new Beavory({
    agents: [new Agent({ id: "assistant", model: new MockModel([]) })],
    server: {
      auth: {
        provider: new JwtAuth({ secret: SECRET, claimsSchema }),
        authorize: ({ user }) => { expectTypeOf(user).toEqualTypeOf<{ id: string; admin: boolean }>(); seen.push(user); return user.admin; },
        scope: user => { scoped.push(user); return { userId: user.id }; },
      },
    },
  });
  const app: { handler?: BeavoryRequestHandler } = {};
  const host = new Adapter({ app, beavory });
  await host.init();
  const logged = [vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "log")];
  try {
    const call = async (claims: Record<string, unknown>) =>
      app.handler!(new Request("http://test/api/agents", { headers: { authorization: "Bearer " + await token(claims) } }));

    const rejected = await call({ role: SECRET_CLAIM, email: SECRET_CLAIM });
    expect(rejected.status).toBe(UNAUTHORIZED);
    const body = await rejected.text();
    expect(JSON.parse(body)).toMatchObject({ error: { code: "Unauthorized" } });
    expect(body).not.toContain(SECRET_CLAIM);
    expect(body).not.toContain("alice");
    expect(seen).toEqual([]);
    for (const spy of logged) expect(spy).not.toHaveBeenCalled();

    expect((await call({ role: "admin" })).status).toBe(OK);
    expect((await call({ role: "member" })).status).toBe(FORBIDDEN);
    expect(seen).toEqual([{ id: "alice", admin: true }, { id: "alice", admin: false }]);
    expect(scoped).toEqual([{ id: "alice", admin: true }]);
  } finally {
    await host.shutdown();
    await beavory.shutdown();
  }
});
