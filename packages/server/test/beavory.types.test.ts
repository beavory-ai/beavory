import { expectTypeOf, test } from "vitest";
import { z } from "zod";
import { Agent, Controller, defineTool, type InterruptOf, type ModelRef } from "@beavory/core";
import { ApiKeyAuth } from "@beavory/auth-api-key";
import { ClerkAuth, type ClerkAuthOptions, type ClerkUser } from "@beavory/auth-clerk";
import { GoogleAuth, type GoogleAuthOptions, type GoogleUser } from "@beavory/auth-google";
import { JwtAuth, type JwtAuthOptions, type JwtUser } from "@beavory/auth-jwt";
import { END, Graph, MemoryGraphStore, defineNodeInterruption, last, type GraphInterruptView } from "@beavory/graph";
import { Beavory, type AuthProvider, type ServerGraph, type ServerGraphStore } from "../src/index.js";

// Nothing here runs: each check builds its values inside a function that is never called.
const model: ModelRef = { providerId: "p", modelId: "m" };
const lookup = defineTool({
  name: "lookup",
  description: "Look up",
  inputSchema: z.object({ q: z.string() }),
  progressSchema: z.object({ pct: z.number() }),
  outputSchema: z.object({ n: z.number() }),
  // The answer's input (ok optional) differs from its output (ok set).
  responseSchema: z.object({ ok: z.boolean().default(true) }),
  execute: () => ({ n: 1 }),
});
const contextSchema = z.object({ tenantId: z.string(), plan: z.enum(["free", "pro"]).default("free") });
const approve = defineNodeInterruption({
  id: "approve",
  version: 1,
  payloadSchema: z.object({ amount: z.number() }),
  responseSchema: z.object({ ok: z.boolean().default(true) }),
  resolve: answer => ({ approved: answer.ok }),
});
const triage = () => new Graph({ id: "triage", state: { q: last(z.string()), approved: last(z.boolean().optional()) }, contextSchema: z.object({ region: z.string() }) })
  .node("ask", (_s, ctx) => ctx.suspend(approve, { amount: 1 })).edge("ask", END).start("ask").interruption(approve);
const registered = () => {
  const support = new Agent({ id: "support", model, contextSchema, tools: { lookup } });
  const chat = new Controller({ id: "chat", agent: new Agent({ id: "assistant", model }) });
  const beavory = new Beavory({ agents: [support], controllers: [chat], graphs: [{ graph: triage(), store: new MemoryGraphStore() }] });
  return { support, chat, beavory };
};

test("getAgent and getGraph are typed by registered id", () => {
  if (false) {
    const { support, beavory } = registered();
    expectTypeOf(beavory.getAgent("support")).toEqualTypeOf<typeof support>();
    void beavory.getAgent("support").generate("hi", { context: { tenantId: "t" } });
    // @ts-expect-error support's contextSchema requires tenantId
    void beavory.getAgent("support").generate("hi");
    expectTypeOf(beavory.getAgent("assistant").id).toEqualTypeOf<"assistant">();
    // @ts-expect-error no Agent is registered as "nope"
    beavory.getAgent("nope");
    void beavory.getGraph("triage").graph.run({ q: "x" }, { context: { region: "eu" } });
    // @ts-expect-error q is a string
    void beavory.getGraph("triage").graph.run({ q: 1 }, { context: { region: "eu" } });
    // @ts-expect-error no graph is registered as "nope"
    beavory.getGraph("nope");
    expectTypeOf(beavory.listAgents()).toEqualTypeOf<readonly Agent[]>();
  }
});

test("a string id looks up any registered Agent or graph", () => {
  if (false) {
    const { support, chat, beavory } = registered();
    const id = String(Math.random());
    expectTypeOf(beavory.getAgent(id)).toEqualTypeOf<typeof support | typeof chat.agent>();
    expectTypeOf(beavory.getGraph(id).graph.id).toEqualTypeOf<"triage">();
    const generated = new Agent({ id: crypto.randomUUID(), model });
    const runtime = new Beavory({ agents: [generated] });
    expectTypeOf(runtime.getAgent(id)).toEqualTypeOf<typeof generated>();
    expectTypeOf(runtime.getAgent(generated.id)).toEqualTypeOf<typeof generated>();
    // @ts-expect-error a literal that is no registered id stays a compile error
    runtime.getAgent("missing");
  }
});

test("a bare Beavory annotation takes every instance", () => {
  if (false) {
    const { beavory } = registered();
    const agent = new Agent({ id: "a", model });
    const authed = new Beavory({ agents: [agent], server: { auth: { provider: new ApiKeyAuth({ key: "a-service-key-of-at-least-32-bytes", identity: { id: "a" } }) } } });
    const instances: Beavory[] = [beavory, authed, new Beavory({ agents: [agent] })];
    void instances;
  }
});

test("infers the user from the auth provider", () => {
  if (false) {
    const agent = new Agent({ id: "a", model });
    const authed = new Beavory({ agents: [agent], server: { auth: { provider: new ApiKeyAuth({ key: "a-service-key-of-at-least-32-bytes", identity: { id: "a" } }), scope: user => ({ tenantId: user.id }) } } });
    expectTypeOf(authed.server.auth!.provider).toEqualTypeOf<AuthProvider<{ id: string }>>();
    const open = new Beavory({ agents: [agent] });
    expectTypeOf<NonNullable<typeof open.server.auth>["provider"]>().toEqualTypeOf<AuthProvider<any>>();
    new Beavory({
      agents: [agent], server: {
        auth: {
          // @ts-expect-error the provider's user has no role
          provider: new ApiKeyAuth({ key: "a-service-key-of-at-least-32-bytes", identity: { id: "a" } }),
          scope: (user: { id: string; role: string }) => ({ role: user.role }),
        },
      },
    });
    new Beavory({
      agents: [agent], server: {
        auth: {
          // @ts-expect-error the provider's user has no role
          provider: new ApiKeyAuth({ key: "a-service-key-of-at-least-32-bytes", identity: { id: "a" } }),
          authorize: ({ user }: { user: { id: string; role: string }; request: Request }) => user.role === "admin",
        },
      },
    });
    // @ts-expect-error a user is an object
    const provider: AuthProvider<string> = { authenticate: () => "a" };
    void provider;
  }
});

test("infers the user from a token provider's claimsSchema, or its base claims without one", () => {
  if (false) {
    const agent = new Agent({ id: "a", model });
    const claimsSchema = z.object({ sub: z.string(), role: z.enum(["admin", "member"]) })
      .transform(claims => ({ id: claims.sub, admin: claims.role === "admin" }));
    type Claims = z.output<typeof claimsSchema>;
    for (const provider of [
      new JwtAuth({ secret: "s", claimsSchema }),
      new ClerkAuth({ issuer: "https://clerk.example.com", claimsSchema }),
      new GoogleAuth({ clientId: "c", claimsSchema }),
    ]) {
      const beavory = new Beavory({ agents: [agent], server: { auth: { provider, authorize: ({ user }) => user.admin, scope: user => ({ userId: user.id }) } } });
      expectTypeOf(beavory.server.auth!.provider).toEqualTypeOf<AuthProvider<Claims>>();
    }
    expectTypeOf(new Beavory({ agents: [agent], server: { auth: { provider: new JwtAuth({ secret: "s" }) } } }).server.auth!.provider).toEqualTypeOf<AuthProvider<JwtUser>>();
    expectTypeOf(new Beavory({ agents: [agent], server: { auth: { provider: new ClerkAuth({ issuer: "https://clerk.example.com" }) } } }).server.auth!.provider).toEqualTypeOf<AuthProvider<ClerkUser>>();
    expectTypeOf(new Beavory({ agents: [agent], server: { auth: { provider: new GoogleAuth({ clientId: "c" }) } } }).server.auth!.provider).toEqualTypeOf<AuthProvider<GoogleUser>>();
    // A schema that may be absent types the user as either shape.
    const maybe = Math.random() > 0.5 ? claimsSchema : undefined;
    expectTypeOf(new Beavory({ agents: [agent], server: { auth: { provider: new JwtAuth({ secret: "s", claimsSchema: maybe }) } } }).server.auth!.provider).toEqualTypeOf<AuthProvider<Claims | JwtUser>>();
    expectTypeOf(new Beavory({ agents: [agent], server: { auth: { provider: new ClerkAuth({ issuer: "https://clerk.example.com", claimsSchema: maybe }) } } }).server.auth!.provider).toEqualTypeOf<AuthProvider<Claims | ClerkUser>>();
    expectTypeOf(new Beavory({ agents: [agent], server: { auth: { provider: new GoogleAuth({ clientId: "c", claimsSchema: maybe }) } } }).server.auth!.provider).toEqualTypeOf<AuthProvider<Claims | GoogleUser>>();
    expectTypeOf(new JwtAuth({ secret: "s", claimsSchema: maybe }).authenticate).returns.resolves.toEqualTypeOf<Claims | JwtUser | null>();
    expectTypeOf(new ClerkAuth({ issuer: "https://clerk.example.com", claimsSchema: maybe }).authenticate).returns.resolves.toEqualTypeOf<Claims | ClerkUser | null>();
    expectTypeOf(new GoogleAuth({ clientId: "c", claimsSchema: maybe }).authenticate).returns.resolves.toEqualTypeOf<Claims | GoogleUser | null>();
    expectTypeOf(new JwtAuth({ secret: "s", claimsSchema: undefined }).authenticate).returns.resolves.toEqualTypeOf<JwtUser | null>();
    // A generic wrapper over the public options type passes its schema type through.
    type Schema = z.ZodType<object> | undefined;
    const jwt = <C extends Schema = undefined>(options: JwtAuthOptions<C>) => new JwtAuth(options);
    const clerk = <C extends Schema = undefined>(options: ClerkAuthOptions<C>) => new ClerkAuth(options);
    const google = <C extends Schema = undefined>(options: GoogleAuthOptions<C>) => new GoogleAuth(options);
    expectTypeOf(jwt({ secret: "s", claimsSchema })).toEqualTypeOf<JwtAuth<typeof claimsSchema>>();
    expectTypeOf(clerk({ issuer: "https://clerk.example.com", claimsSchema })).toEqualTypeOf<ClerkAuth<typeof claimsSchema>>();
    expectTypeOf(google({ clientId: "c", claimsSchema })).toEqualTypeOf<GoogleAuth<typeof claimsSchema>>();
    expectTypeOf(jwt({ secret: "s" })).toEqualTypeOf<JwtAuth>();
    new Beavory({
      agents: [agent], server: {
        auth: {
          // @ts-expect-error the schema's output has no role
          provider: new JwtAuth({ secret: "s", claimsSchema }),
          scope: (user: { id: string; role: string }) => ({ role: user.role }),
        },
      },
    });
    // @ts-expect-error claims are an object
    new JwtAuth({ secret: "s", claimsSchema: z.string() });
  }
});

test("\"~types\" holds plain resolved types per registered agent and graph", () => {
  if (false) {
    const { support, beavory } = registered();
    type Types = typeof beavory["~types"];
    expectTypeOf<keyof Types>().toEqualTypeOf<"agents" | "graphs">();
    type Support = Types["agents"]["support"];
    expectTypeOf<Support["context"]>().toEqualTypeOf<{ tenantId: string; plan?: "free" | "pro" | undefined }>();
    expectTypeOf<Support["contextOutput"]>().toEqualTypeOf<{ tenantId: string; plan: "free" | "pro" }>();
    expectTypeOf<Support["interrupt"]>().toEqualTypeOf<InterruptOf<typeof support>>();
    expectTypeOf<Extract<Support["interrupt"], { definitionId: "lookup" }>["response"]>().toEqualTypeOf<{ ok: boolean } | null>();
    // A resume answer takes the responseSchema's input, correlated by definitionId.
    expectTypeOf<Extract<Support["answer"], { interrupt: { definitionId: "lookup" } }>["value"]>().toEqualTypeOf<{ ok?: boolean | undefined }>();
    expectTypeOf<Extract<Support["answer"], { interrupt: { definitionId: "lookup" } }>["interrupt"]["kind"]>().toEqualTypeOf<"tool-result">();
    expectTypeOf<Support["tools"]["lookup"]>().toEqualTypeOf<{ input: { q: string }; output: { n: number }; progress: { pct: number } }>();
    expectTypeOf<keyof Types["agents"]>().toEqualTypeOf<"support" | "assistant">();
    type Triage = Types["graphs"]["triage"];
    expectTypeOf<Triage["input"]>().toEqualTypeOf<{ q: string; approved?: boolean | undefined }>();
    expectTypeOf<Triage["state"]>().toEqualTypeOf<{ q: string; approved: boolean | undefined }>();
    expectTypeOf<Triage["context"]>().toEqualTypeOf<{ region: string }>();
    expectTypeOf<Triage["interrupt"]>().toEqualTypeOf<GraphInterruptView<"approve", { amount: number }>>();
    expectTypeOf<Triage["answer"]>().toEqualTypeOf<{ interrupt: { id: string; definitionId: "approve" }; value: { ok?: boolean | undefined } }>();
  }
});

test("a graph without \"~types\" has JSON types, and its interrupts carry the id an answer passes back", () => {
  if (false) {
    const raw = {} as ServerGraph & { readonly id: "raw" };
    const beavory = new Beavory({ graphs: [{ graph: raw, store: {} as ServerGraphStore }] });
    type Raw = typeof beavory["~types"]["graphs"]["raw"];
    expectTypeOf<Raw["interrupt"]["id"]>().toEqualTypeOf<string>();
    expectTypeOf<Raw["interrupt"]>().toExtend<Raw["answer"]["interrupt"]>();
  }
});
