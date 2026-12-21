import { expectTypeOf, test } from "vitest";
import { z } from "zod";
import { Agent, Controller, defineTool, type Agent as AnyAgent, type InterruptOf, type ModelRef } from "@tessar/core";
import { ApiKeyAuth } from "@tessar/auth-api-key";
import { END, Graph, MemoryGraphStore, defineNodeInterruption, last, type GraphInterruptView } from "@tessar/graph";
import { Tessar, type AuthProvider, type TessarTypes } from "../src/index.js";

// Nothing here runs: each check builds its values inside a function that is never called.
const model: ModelRef = { providerId: "p", modelId: "m" };
const lookup = defineTool({
  name: "lookup",
  description: "Look up",
  inputSchema: z.object({ q: z.string() }),
  progressSchema: z.object({ pct: z.number() }),
  outputSchema: z.object({ n: z.number() }),
  responseSchema: z.object({ ok: z.boolean() }),
  execute: () => ({ n: 1 }),
});
const contextSchema = z.object({ tenantId: z.string(), plan: z.enum(["free", "pro"]).default("free") });
const approve = defineNodeInterruption({
  id: "approve",
  version: 1,
  payloadSchema: z.object({ amount: z.number() }),
  responseSchema: z.object({ ok: z.boolean() }),
  resolve: answer => ({ approved: answer.ok }),
});
const triage = () => new Graph({ id: "triage", state: { q: last(z.string()), approved: last(z.boolean().optional()) }, contextSchema: z.object({ region: z.string() }) })
  .node("ask", (_s, ctx) => ctx.suspend(approve, { amount: 1 })).edge("ask", END).start("ask").interruption(approve);
const registered = () => {
  const support = new Agent({ id: "support", model, contextSchema, tools: { lookup } });
  const chat = new Controller({ id: "chat", agent: new Agent({ id: "assistant", model }) });
  const tessar = new Tessar({ agents: [support], controllers: [chat], graphs: [{ graph: triage(), store: new MemoryGraphStore() }] });
  return { support, tessar };
};

test("getAgent and getGraph are typed by registered id", () => {
  if (false) {
    const { support, tessar } = registered();
    expectTypeOf(tessar.getAgent("support")).toEqualTypeOf<typeof support>();
    void tessar.getAgent("support").generate("hi", { context: { tenantId: "t" } });
    // @ts-expect-error support's contextSchema requires tenantId
    void tessar.getAgent("support").generate("hi");
    expectTypeOf(tessar.getAgent("assistant").id).toEqualTypeOf<"assistant">();
    // @ts-expect-error no Agent is registered as "nope"
    tessar.getAgent("nope");
    void tessar.getGraph("triage").graph.run({ q: "x" }, { context: { region: "eu" } });
    // @ts-expect-error q is a string
    void tessar.getGraph("triage").graph.run({ q: 1 }, { context: { region: "eu" } });
    // @ts-expect-error no graph is registered as "nope"
    tessar.getGraph("nope");
    expectTypeOf(tessar.listAgents()).toEqualTypeOf<readonly AnyAgent[]>();
  }
});

test("infers the user from the auth provider", () => {
  if (false) {
    const agent = new Agent({ id: "a", model });
    const authed = new Tessar({ agents: [agent], server: { auth: { provider: new ApiKeyAuth({ key: "k", identity: { id: "a" } }), scope: user => ({ tenantId: user.id }) } } });
    expectTypeOf(authed.server.auth!.provider).toEqualTypeOf<AuthProvider<{ id: string }>>();
    const open = new Tessar({ agents: [agent] });
    expectTypeOf<NonNullable<typeof open.server.auth>["provider"]>().toEqualTypeOf<AuthProvider<never>>();
    // @ts-expect-error a user is an object
    const provider: AuthProvider<string> = { authenticate: () => "a" };
    void provider;
  }
});

test("\"~types\" holds plain resolved types per registered agent and graph", () => {
  if (false) {
    const { support, tessar } = registered();
    type Types = typeof tessar["~types"];
    expectTypeOf<Types>().toExtend<TessarTypes<any, any, any>>();
    type Support = Types["agents"]["support"];
    expectTypeOf<Support["context"]>().toEqualTypeOf<{ tenantId: string; plan?: "free" | "pro" | undefined }>();
    expectTypeOf<Support["contextOutput"]>().toEqualTypeOf<{ tenantId: string; plan: "free" | "pro" }>();
    expectTypeOf<Support["interrupt"]>().toEqualTypeOf<InterruptOf<typeof support>>();
    expectTypeOf<Extract<Support["interrupt"], { definitionId: "lookup" }>["response"]>().toEqualTypeOf<{ ok: boolean } | null>();
    expectTypeOf<Support["tools"]["lookup"]>().toEqualTypeOf<{ input: { q: string }; output: { n: number }; progress: { pct: number } }>();
    expectTypeOf<keyof Types["agents"]>().toEqualTypeOf<"support" | "assistant">();
    type Triage = Types["graphs"]["triage"];
    expectTypeOf<Triage["input"]>().toEqualTypeOf<{ q: string; approved?: boolean | undefined }>();
    expectTypeOf<Triage["state"]>().toEqualTypeOf<{ q: string; approved: boolean | undefined }>();
    expectTypeOf<Triage["context"]>().toEqualTypeOf<{ region: string }>();
    expectTypeOf<Triage["interrupt"]>().toEqualTypeOf<GraphInterruptView<"approve", { amount: number }>>();
  }
});
